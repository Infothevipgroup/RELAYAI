import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { dataDirectory } from "./store.js";
import { asUsageLimit, UsageLimitError } from "./limits.js";

export const antigravityDefault = "Antigravity model";

const workdir = join(dataDirectory, "antigravity-workspace");
const environmentNames = new Set([
  "PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "SYSTEMDRIVE",
  "USERPROFILE", "USERNAME", "HOME", "USER", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA",
  "APPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "TEMP", "TMP", "TMPDIR",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR", "DISPLAY",
  "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "LANG",
]);

function describe(error) {
  const message = String(error?.message ?? "");
  if (error?.code === "ENOENT") return new Error("Antigravity CLI was not found. Install Google’s CLI, then restart RelayDesk.");
  const limit = asUsageLimit(error?.data?.status, error?.data?.error ?? { code: error?.data?.code, message });
  if (limit) return limit;
  if (/\b(quota|rate limit|usage limit|credits? exhausted)\b/i.test(message) && !/\b(context|token count|maximum output)\b/i.test(message)) {
    return new UsageLimitError();
  }
  if (error?.code === -32000 || /authenticat|not.logged.in|sign.in/i.test(message)) {
    return new Error("Sign in with Google in Connections, or sign in by running agy in your terminal.");
  }
  return new Error("Antigravity could not complete the request. Check the CLI and your Google sign-in.");
}

async function withAcp(run) {
  mkdirSync(workdir, { recursive: true, mode: 0o700 });
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => environmentNames.has(name.toUpperCase())));
  const proc = spawn(process.env.RELAY_AGY_PATH || "agy", ["acp", "--sandbox", "--disable-telemetry"], {
    cwd: workdir, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let nextId = 0;
  let stopped;
  let onUpdate = () => {};

  function stop(error) {
    stopped = error;
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  }

  proc.on("error", error => stop(describe(error)));
  proc.on("exit", () => stop(new Error("Antigravity closed the connection. Check your CLI and try again.")));
  proc.stdin.on("error", () => stop(new Error("Antigravity no longer accepts requests.")));

  function send(message) {
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  lines.on("line", line => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;
    const { id, method, params, result, error } = message;
    if (method) {
      if (id !== undefined) {
        if (method === "session/request_permission") {
          send({ id, result: { outcome: { outcome: "cancelled" } } });
        } else {
          send({ id, error: { code: -32601, message: "Client tools are unavailable." } });
        }
      } else if (method === "session/update") {
        onUpdate(params?.update, params?.sessionId);
      }
      return;
    }
    const waiter = pending.get(id);
    if (!waiter) return;
    pending.delete(id);
    if (error) waiter.reject(describe(error));
    else waiter.resolve(result);
  });

  function request(method, params, milliseconds = 25_000) {
    if (stopped) return Promise.reject(stopped);
    const id = ++nextId;
    let timer;
    return new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("Antigravity did not finish in time. You can try again."));
      }, milliseconds);
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    }).finally(() => clearTimeout(timer));
  }

  try {
    const info = await request("initialize", {
      protocolVersion: 1, clientInfo: { name: "RelayDesk", version: "0.1.0" },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    if (info?.protocolVersion !== 1) throw new Error("Update Antigravity CLI to a version that supports ACP v1.");
    return await run({
      request, info,
      subscribe: listener => { onUpdate = listener; },
      cancel: sessionId => send({ method: "session/cancel", params: { sessionId } }),
    });
  } finally {
    lines.close();
    proc.stdin.end();
    proc.kill();
  }
}

export function signInAntigravity() {
  return withAcp(async ({ request, info }) => {
    if (!info.authMethods?.some(method => method.id === "oauth-personal")) {
      throw new Error("This CLI does not offer Google sign-in over ACP. Run agy to sign in, then add the connection.");
    }
    await request("authenticate", { methodId: "oauth-personal" }, 240_000);
  });
}

function configOption(session, category) {
  return session?.configOptions?.find(option => option.category === category && option.type === "select");
}

function choices(config) {
  return (config?.options ?? []).flatMap(item => Array.isArray(item.options) ? item.options : [item])
    .filter(item => typeof item.value === "string" && item.value && item.value !== antigravityDefault);
}

function newAcpSession(request) {
  return request("session/new", { cwd: workdir, mcpServers: [] });
}

export function listAntigravityModels() {
  return withAcp(async ({ request }) => {
    const session = await newAcpSession(request);
    const models = choices(configOption(session, "model"))
      .map(item => ({ id: item.value, label: item.name || item.value }));
    return [{ id: antigravityDefault, label: "Antigravity default" }, ...models];
  });
}

export function promptAntigravity(text, model, onDelta) {
  return withAcp(async ({ request, subscribe, cancel }) => {
    const session = await newAcpSession(request);
    const sessionId = session?.sessionId;
    if (!sessionId) throw new Error("Antigravity did not start a chat session.");
    const selector = configOption(session, "model");
    if (model !== antigravityDefault && model !== selector?.currentValue) {
      if (!choices(selector).some(item => item.value === model)) {
        throw new Error("This Antigravity account does not list the selected model. Reload Models and choose an available one.");
      }
      await request("session/set_config_option", { sessionId, configId: selector.id, value: model });
    }
    const mode = configOption(session, "mode");
    const safeMode = ["plan", "default"].find(value => choices(mode).some(item => item.value === value));
    if (safeMode && mode.currentValue !== safeMode) {
      await request("session/set_config_option", { sessionId, configId: mode.id, value: safeMode });
    } else if (!mode && session.modes?.availableModes?.some(item => item.id === "plan") && session.modes.currentModeId !== "plan") {
      await request("session/set_mode", { sessionId, modeId: "plan" });
    }
    let textOutput = "";
    let attemptedTool = false;
    subscribe((update, updatedSession) => {
      if (updatedSession !== sessionId || !update) return;
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
        if (!attemptedTool) cancel(sessionId);
        attemptedTool = true;
      }
      if (!attemptedTool && update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
        textOutput += update.content.text;
        onDelta(update.content.text);
      }
    });
    const result = await request("session/prompt", {
      sessionId, prompt: [{ type: "text", text: "Respond in text only. Use the context below. Do not use tools, open files, or run commands.\n\n" + text }],
    }, 240_000);
    if (attemptedTool) throw new Error("Antigravity attempted a tool action and this text-only turn was canceled.");
    if (result?.stopReason !== "end_turn" || !textOutput.trim()) {
      throw new Error("Antigravity did not finish a text reply. Your prompt is saved for retry.");
    }
    return textOutput;
  });
}

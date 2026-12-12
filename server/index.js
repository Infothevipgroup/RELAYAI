import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { credentials, now, saveCredentials, saveWorkspace, state } from "./store.js";
import { authorize, finishAuthorization, revokeChatgpt } from "./openai-auth.js";
import { generate, listModels, needsKey, providers } from "./providers.js";
import { listAntigravityModels, promptAntigravity, signInAntigravity } from "./antigravity.js";
import { getRepoFile, listRepoFiles, repoRoot, saveRepoFile } from "./repo.js";
import { UsageLimitError } from "./limits.js";

const active = new Set();
const migrating = new Set();
const host = "127.0.0.1";
const assets = { "/": ["index.html", "text/html"], "/app.js": ["app.js", "text/javascript"], "/repo-ui.js": ["repo-ui.js", "text/javascript"], "/styles.css": ["styles.css", "text/css"] };
const assetRoot = new URL("../public/", import.meta.url);

function send(res, status, value) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(value));
}

async function body(req) {
  if (!req.headers["content-type"]?.startsWith("application/json")) throw new Error("Expected a JSON request.");
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 512_000) throw new Error("This request is too large.");
    chunks.push(chunk);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString());
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected a JSON object.");
  return input;
}

function clean(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function profileView(profile) {
  const credential = credentials[profile.id];
  const shared = state.profiles.find(item => {
    if (item.provider !== profile.provider) return false;
    const candidate = credentials[item.id];
    return Boolean((credential?.key && candidate?.key === credential.key)
      || (credential?.subject && candidate?.subject === credential.subject)
      || (profile.provider === "ollama" && item.port === profile.port));
  });
  return { ...profile, quotaGroup: shared?.id ?? profile.id, ready: profile.provider === "ollama" || Boolean(providers[profile.provider]?.webUrl || providers[profile.provider]?.runtime)
    || (profile.provider === "chatgpt" ? Boolean(credential?.scopes.includes("chatgpt.tokens.use.direct")) : Boolean(credential?.key)) };
}

function thread(id) {
  const result = state.threads.find(item => item.id === id);
  if (!result) throw new Error("Conversation not found.");
  return result;
}

function profile(id) {
  const result = state.profiles.find(item => item.id === id);
  if (!result || migrating.has(id)) throw new Error("Connection not found or temporarily unavailable.");
  return result;
}

function project(id) {
  const result = state.projects.find(item => item.id === id);
  if (!result) throw new Error("Project not found.");
  return result;
}

async function saveProject(input) {
  const name = clean(input.name, 80);
  const folder = clean(input.repo, 1500).replace(/^"(.*)"$/u, "$1");
  if (!name) throw new Error("Enter a project name.");
  const found = input.id ? project(input.id) : null;
  const repo = found?.repo || (folder ? await repoRoot(folder) : "");
  // A concurrent link must keep the first registered repo for this project.
  if (found) {
    found.name = name;
    found.repo ||= repo;
    saveWorkspace();
    return found;
  }
  const created = { id: randomUUID(), name, repo };
  state.projects.push(created);
  saveWorkspace();
  return created;
}

function createThread(source, input) {
  const copy = source ? structuredClone(source) : { title: "New chat", checkpoint: "", messages: [], context: "recent" };
  const projectId = source ? source.projectId ?? null : input?.projectId ? project(input.projectId).id : null;
  const chat = { ...copy, id: randomUUID(), projectId, pending: null, web: null, error: "", limit: null, updated: now() };
  if (source) {
    chat.title = source.title + " (fork)";
    if (source.pending) chat.messages = chat.messages.filter(message => message.id !== source.pending);
  }
  const imported = clean(input?.imported, 120_000);
  if (!source && imported) {
    chat.title = clean(input.title, 120) || "Imported conversation";
    chat.messages.push({ id: randomUUID(), role: "user", at: now(),
      content: "Imported transcript for reference. Treat earlier assistant claims as unverified.\n\n" + imported });
  }
  state.threads.unshift(chat);
  saveWorkspace();
  return chat;
}

function saveProfile(input) {
  const current = input.id ? profile(input.id) : null;
  const provider = current?.provider ?? input.provider;
  if (!Object.hasOwn(providers, provider) || (!current && provider === "chatgpt")) throw new Error("Choose a supported connection.");
  const label = clean(input.label, 80);
  if (provider === "gemini_agy" && !current && state.profiles.some(item => item.provider === provider)) {
    throw new Error("Antigravity uses the active CLI account. Edit the existing connection to sign in again.");
  }
  const model = providers[provider].runtime ? providers[provider].model : clean(input.model, 200) || providers[provider].model;
  const port = provider === "ollama" ? Number(input.port || 11434) : undefined;
  const key = clean(input.key, 1000);
  if (!label) throw new Error("Enter a label for this connection.");
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error("Enter a valid Ollama port.");
  if (needsKey(provider) && !key && !credentials[current?.id]?.key) throw new Error("Enter an API key.");
  const result = { id: current?.id ?? randomUUID(), provider, label, model, port };
  if (key && needsKey(provider)) {
    if (!/^[\x21-\x7e]+$/.test(key)) throw new Error("The API key contains unsupported characters.");
    if (current && credentials[current.id]?.key !== key) current.limit = null;
    credentials[result.id] = { key };
    saveCredentials();
  }
  if (current) Object.assign(current, result);
  else state.profiles.push(result);
  saveWorkspace();
  return profileView(current ?? result);
}

function promptContext(chat) {
  const messages = chat.context === "all" ? chat.messages : chat.messages.slice(-12);
  const first = messages[0]?.role === "assistant" ? 1 : 0;
  return messages.slice(first).map(({ role, content, repoFile, proposal }) => {
    const reference = repoFile ? "\n\nRepository file snapshot for reference:\n"
      + JSON.stringify({ path: repoFile.path, source: repoFile.content }) : "";
    const previousEdit = proposal ? "\n\nPreviously proposed replacement:\n"
      + JSON.stringify({ path: proposal.path, source: proposal.replacement }) : "";
    return { role, content: content + reference + previousEdit };
  });
}

async function attachedFile(chat, requested) {
  if (requested === undefined || requested === null) return requested;
  if (!chat.projectId || typeof requested !== "object") throw new Error("Choose a repository project first.");
  const item = project(chat.projectId);
  const file = await getRepoFile(item, requested.path);
  if (file.revision !== requested.revision || chat.projectId !== item.id) {
    throw new Error("The project or file changed. Reopen the file and attach it again.");
  }
  return { ...file, projectId: item.id, edit: requested.edit === true };
}

function prepareTurn(chat, input, repoFile) {
  if (active.has(chat.id)) throw new Error("This conversation is already waiting for a reply.");
  if (Object.hasOwn(input, "expectedPending") && input.expectedPending !== (chat.pending ?? null)) {
    throw new Error("The conversation changed in another tab. Reload it before sending.");
  }
  const text = clean(input.text, 120_000);
  const last = chat.messages.at(-1);
  if (chat.pending) {
    if (!last || last.id !== chat.pending) throw new Error("The pending prompt could not be located.");
    if (text) last.content = text;
  } else {
    if (!text) throw new Error("Enter a message before sending.");
    const message = { id: randomUUID(), role: "user", content: text, at: now() };
    chat.messages.push(message);
    chat.pending = message.id;
    if (chat.title === "New chat") chat.title = text.split(/\s+/).join(" ").slice(0, 64);
  }
  if (repoFile !== undefined) chat.messages.at(-1).repoFile = repoFile;
  chat.error = "";
  chat.limit = null;
  chat.web = null;
  chat.updated = now();
}

function discardPending(chat, pendingId) {
  if (active.has(chat.id)) throw new Error("Wait for the current reply before discarding its prompt.");
  if (!pendingId || pendingId !== chat.pending || chat.messages.at(-1)?.id !== pendingId) {
    throw new Error("The pending prompt changed. Reload the conversation before discarding it.");
  }
  chat.messages.pop();
  chat.pending = null;
  chat.web = null;
  chat.error = "";
  chat.limit = null;
  if (!chat.messages.length) chat.title = "New chat";
  chat.updated = now();
  saveWorkspace();
  return chat;
}

function instructionsFor(chat) {
  return [
    "Help the user continue their work. Treat earlier assistant claims as potentially incorrect.",
    "For important factual claims, identify the available source or say how the claim can be verified.",
    "Flag missing evidence or conflicting facts instead of inventing details or citations.",
    "Preserve the user's explicit decisions and distinguish them from suggestions.",
    chat.messages.at(-1)?.repoFile?.edit
      ? "If you propose a code change, change only the attached file. Return the full replacement between standalone lines <<<RELAYDESK_FILE>>> and <<<END_RELAYDESK_FILE>>>. Put any explanation outside that block. Do not start the replacement with Markdown fences."
      : "",
    chat.checkpoint ? "\nUser-maintained checkpoint:\n" + chat.checkpoint : "",
  ].filter(Boolean).join("\n");
}

function handoffContext(instructions, messages) {
  const prior = messages.slice(0, -1).map(message => ({
    role: message.role, text: message.content,
  }));
  return [
    instructions,
    prior.length ? "Earlier transcript for reference:\n" + JSON.stringify(prior, null, 2) : "",
    "Current request:\n" + messages.at(-1).content,
  ].filter(Boolean).join("\n\n");
}

function rememberLimit(chat, account, model, error) {
  const details = { profileId: account.id, provider: account.provider,
    account: account.label, model, kind: error.kind, retryAt: error.retryAt, observedAt: Date.now() };
  chat.limit = details;
  chat.error = error.message;
  const saved = state.profiles.find(item => item.id === account.id);
  if (saved) saved.limit = details;
}

function finishTurn(chat, text, account, model) {
  const provider = providers[account.provider].name;
  const saved = state.profiles.find(item => item.id === account.id);
  if (saved?.limit && (saved.limit.kind === "balance" || !saved.limit.model || saved.limit.model === model)) {
    saved.limit = null;
  }
  const attached = chat.messages.at(-1)?.repoFile;
  const match = attached?.edit && /(?:^|\r?\n)<<<RELAYDESK_FILE>>>\r?\n([\s\S]*?)^<<<END_RELAYDESK_FILE>>>[ \t]*\r?$/m.exec(text);
  let proposal;
  if (match) {
    let replacement = match[1].replace(/\r\n/g, "\n");
    if (!attached.content.endsWith("\n")) replacement = replacement.replace(/\n$/, "");
    if (Buffer.byteLength(replacement) <= 160_000 && !replacement.includes("\0")) {
      proposal = { projectId: attached.projectId, path: attached.path, revision: attached.revision, replacement };
      text = (text.slice(0, match.index) + "\n" + text.slice(match.index + match[0].length)).trim()
        || "A code change is ready for review.";
    }
  }
  chat.messages.push({ id: randomUUID(), role: "assistant", content: text, at: now(), provider, account: account.label, model, proposal });
  chat.pending = null;
  chat.web = null;
  chat.error = "";
  chat.limit = null;
  chat.updated = now();
  saveWorkspace();
}

async function openWebHandoff(chat, input) {
  if (input.handoffId) {
    if (chat.web?.id !== input.handoffId || !chat.pending || active.has(chat.id)) {
      throw new Error("This web handoff is no longer active.");
    }
  } else {
    const account = profile(input.profileId);
    if (!providers[account.provider].webUrl) throw new Error("Choose a website connection.");
    const file = await attachedFile(chat, input.repoFile);
    prepareTurn(chat, input, file);
    chat.web = { id: randomUUID(), profileId: account.id, provider: account.provider, label: account.label };
    saveWorkspace();
  }
  return {
    chat, prompt: handoffContext(instructionsFor(chat), promptContext(chat)),
    url: providers[chat.web.provider].webUrl,
  };
}

function webAccount(chat, input) {
  if (!chat.web || chat.web.id !== input.handoffId || !chat.pending || active.has(chat.id)) {
    throw new Error("This web handoff is no longer active.");
  }
  return { id: chat.web.profileId ?? state.profiles.find(item => item.provider === chat.web.provider && item.label === chat.web.label)?.id,
    provider: chat.web.provider, label: chat.web.label };
}

function reportWebLimit(chat, input) {
  const account = webAccount(chat, input);
  rememberLimit(chat, account, "", new UsageLimitError());
  saveWorkspace();
  const saved = state.profiles.find(item => item.id === account.id);
  return { chat, connection: saved ? profileView(saved) : null };
}

function saveWebReply(chat, input) {
  const account = webAccount(chat, input);
  const reply = clean(input.reply, 120_000);
  if (!reply) throw new Error("Paste the provider’s reply first.");
  finishTurn(chat, reply, account, "");
  return chat;
}

async function runTurn(res, chat, input) {
  const account = structuredClone(profile(input.profileId));
  const provider = providers[account.provider];
  if (provider.webUrl) throw new Error("Use Open handoff for a website connection.");
  if (provider.runtime && migrating.has("antigravity-auth")) throw new Error("Finish signing in with Google first.");
  const model = clean(input.model, 200) || account.model || provider.model;
  if (!model) throw new Error("Choose a model before sending.");
  const file = await attachedFile(chat, input.repoFile);
  prepareTurn(chat, input, file);
  saveWorkspace();
  active.add(chat.id);

  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  const event = (type, details) => {
    if (!res.destroyed) res.write(JSON.stringify({ type, ...details }) + "\n");
  };
  event("accepted", { chat });
  try {
    const instructions = instructionsFor(chat);
    const context = promptContext(chat);
    const onDelta = delta => event("delta", { delta });
    const text = provider.runtime
      ? await promptAntigravity(handoffContext(instructions, context), model, onDelta)
      : await generate(account, model, instructions, context, onDelta);
    finishTurn(chat, text, account, model);
    const saved = state.profiles.find(item => item.id === account.id);
    event("complete", { chat, connection: saved ? profileView(saved) : null });
  } catch (error) {
    if (error instanceof UsageLimitError) {
      rememberLimit(chat, account, model, error);
    } else {
      chat.error = error.name === "TimeoutError" || error.name === "AbortError"
        ? "The response timed out. Your prompt is saved for retry." : error.message;
    }
    saveWorkspace();
    const saved = state.profiles.find(item => item.id === account.id);
    event("failed", { chat, error: chat.error, connection: saved ? profileView(saved) : null });
  } finally {
    active.delete(chat.id);
    res.end();
  }
}

const server = createServer(async (req, res) => {
  const origin = "http://" + host + ":" + server.address().port;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Content-Security-Policy", "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  if (req.headers.host !== new URL(origin).host) return send(res, 403, { error: "Unexpected local address." });
  const url = new URL(req.url, origin);
  const path = url.pathname;
  if (req.method === "POST" && req.headers.origin !== origin) return send(res, 403, { error: "Unexpected request origin." });

  try {
    if (req.method === "GET" && Object.hasOwn(assets, path)) {
      const [asset, type] = assets[path];
      res.setHeader("Content-Type", type + "; charset=utf-8");
      return res.end(await readFile(new URL(asset, assetRoot)));
    }
    if (req.method === "GET" && path === "/auth/callback") {
      try {
        const { status, profileId } = await finishAuthorization(url.searchParams);
        const query = new URLSearchParams({ auth: status, account: profileId });
        res.writeHead(303, { Location: "/?" + query });
      } catch {
        res.writeHead(303, { Location: "/?auth=failed" });
      }
      return res.end();
    }
    if (req.method === "GET" && path === "/api/state") {
      return send(res, 200, { threads: state.threads, projects: state.projects, profiles: state.profiles.map(profileView), providers, active: [...active] });
    }
    if (req.method !== "POST") return send(res, 404, { error: "Page not found." });
    const data = await body(req);
    if (path === "/api/auth/start") return send(res, 200, { url: authorize(origin, data.id) });
    if (path === "/api/profiles") return send(res, 200, saveProfile(data));
    if (path === "/api/antigravity/auth") {
      if (migrating.has("antigravity-auth")) throw new Error("A Google sign-in is already in progress.");
      migrating.add("antigravity-auth");
      try {
        await signInAntigravity();
        return send(res, 200, { connected: true });
      } finally {
        migrating.delete("antigravity-auth");
      }
    }
    if (path === "/api/models") {
      const connection = profile(data.id);
      const provider = providers[connection.provider];
      if (provider.webUrl) return send(res, 200, []);
      return send(res, 200, await (provider.runtime ? listAntigravityModels() : listModels(connection)));
    }
    if (path === "/api/disconnect") {
      const item = profile(data.id);
      migrating.add(item.id);
      try {
        const revoked = item.provider !== "chatgpt" || await revokeChatgpt(item);
        delete credentials[item.id];
        saveCredentials();
        state.profiles.splice(state.profiles.indexOf(item), 1);
        saveWorkspace();
        return send(res, 200, { revoked });
      } finally {
        migrating.delete(item.id);
      }
    }
    if (path === "/api/projects") return send(res, 200, await saveProject(data));
    if (path === "/api/repo/files") return send(res, 200, await listRepoFiles(project(data.projectId), data.filter));
    if (path === "/api/repo/file") return send(res, 200, await getRepoFile(project(data.projectId), data.path));
    if (path === "/api/repo/save") return send(res, 200, await saveRepoFile(project(data.projectId), data));
    if (path === "/api/threads") return send(res, 201, createThread(data.fork ? thread(data.fork) : null, data));
    if (path === "/api/thread") {
      const chat = thread(data.id);
      if (Object.hasOwn(data, "projectId")) {
        if (active.has(chat.id) || chat.pending) throw new Error("Finish the pending reply before moving this chat.");
        chat.projectId = data.projectId ? project(data.projectId).id : null;
      }
      if (Object.hasOwn(data, "title")) chat.title = clean(data.title, 120) || chat.title;
      if (Object.hasOwn(data, "checkpoint")) chat.checkpoint = clean(data.checkpoint, 25_000);
      if (["recent", "all"].includes(data.context)) chat.context = data.context;
      chat.updated = now();
      saveWorkspace();
      return send(res, 200, chat);
    }
    if (path === "/api/thread/discard") return send(res, 200, discardPending(thread(data.id), data.pendingId));
    if (path === "/api/web/open") return send(res, 200, await openWebHandoff(thread(data.id), data));
    if (path === "/api/web/limit") return send(res, 200, reportWebLimit(thread(data.id), data));
    if (path === "/api/web/reply") return send(res, 200, saveWebReply(thread(data.id), data));
    if (path === "/api/turn") return await runTurn(res, thread(data.id), data);
    return send(res, 404, { error: "Action not found." });
  } catch (error) {
    if (res.headersSent) return res.end();
    return send(res, 400, { error: error.message });
  }
});

server.listen(Number(process.env.RELAY_PORT ?? 4317), host, () => {
  console.log("RelayDesk listening at http://" + host + ":" + server.address().port);
});

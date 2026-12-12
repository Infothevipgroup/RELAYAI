import { credentials } from "./store.js";
import { chatgptToken } from "./openai-auth.js";
import { asUsageLimit } from "./limits.js";
import { antigravityDefault } from "./antigravity.js";

export const providers = {
  chatgpt: { name: "ChatGPT plan", model: "", route: "ChatGPT plan" },
  openai: { name: "OpenAI API", model: "", route: "OpenAI API billing" },
  claude: { name: "Claude API", model: "", route: "Claude Console credits or billing" },
  gemini: { name: "Gemini API", model: "", route: "Gemini API quota or billing" },
  claude_web: { name: "Claude website", model: "", route: "Claude website account", webUrl: "https://claude.ai/new" },
  gemini_agy: { name: "Gemini via Antigravity", model: antigravityDefault, route: "Google Antigravity allowance", runtime: "agy" },
  gemini_web: { name: "Gemini website", model: "", route: "Gemini website account", webUrl: "https://gemini.google.com/app" },
  kimi: { name: "Kimi API", model: "kimi-k3", route: "Moonshot API billing" },
  kimi_code: { name: "Kimi Code membership", model: "k3-256k", route: "Kimi Code subscription quota" },
  ollama: { name: "Ollama", model: "", route: "Local Ollama" },
};

const openai = "https://api.openai.com/v1";
const anthropic = "https://api.anthropic.com/v1";
const gemini = "https://generativelanguage.googleapis.com/v1beta";
const moonshot = "https://api.moonshot.ai/v1";
const kimiCode = "https://api.kimi.ai/coding/v1";
const kimiCodeModels = [
  { id: "k3-256k", label: "K3 256K" },
  { id: "k3", label: "K3" },
  { id: "k3.1-pro", label: "K3.1 Pro" },
  { id: "k3.1-pro-highspeed", label: "K3.1 Pro Highspeed" },
  { id: "kimi-for-coding", label: "K2.8 Preview" },
  { id: "kimi-for-coding-highspeed", label: "K2.7 Code Highspeed" },
];

export const needsKey = provider => ["openai", "claude", "gemini", "kimi", "kimi_code"].includes(provider);

function failure(status) {
  if (status === 401 || status === 403) return "This connection could not authorize the request. Check the key, account permissions, or model access.";
  if (status === 404) return "The model or endpoint was unavailable. Load the connection’s model list and select an available model.";
  if (status === 400) return "The model rejected this request. Check the model ID or use Recent turns for a shorter prompt.";
  return "The provider returned an error (HTTP " + status + "). You can retry from this conversation.";
}

async function request(url, headers = {}, body, signal) {
  try {
    const response = await fetch(url, {
      method: body ? "POST" : "GET",
      headers: body ? { ...headers, "Content-Type": "application/json" } : headers,
      body: body && JSON.stringify(body),
      redirect: "error",
      signal: signal ?? AbortSignal.timeout(25_000),
    });
    if (!response.ok) {
      const retryAfter = response.headers.get("Retry-After");
      const details = await response.json().catch(() => null);
      throw asUsageLimit(response.status, details, retryAfter) ?? new Error(failure(response.status));
    }
    return response;
  } catch (error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      throw new Error("The request timed out. Your prompt is saved for retry.");
    }
    if (error instanceof TypeError) {
      const isOllama = url.startsWith("http://127.0.0.1:");
      throw new Error(isOllama
        ? "Ollama is unreachable. Start Ollama and check the connection’s port."
        : "The provider is unreachable. Check your connection and retry.");
    }
    throw error;
  }
}

async function target(profile) {
  const credential = credentials[profile.id];
  if (profile.provider === "chatgpt") {
    return { base: openai, headers: { Authorization: "Bearer " + await chatgptToken(profile) } };
  }
  if (profile.provider === "ollama") return { base: "http://127.0.0.1:" + profile.port + "/api", headers: {} };
  if (!credential?.key) throw new Error("This connection needs an API key.");
  if (profile.provider === "claude") {
    return { base: anthropic, headers: { "x-api-key": credential.key, "anthropic-version": "2023-06-01" } };
  }
  if (profile.provider === "gemini") return { base: gemini, headers: { "x-goog-api-key": credential.key } };
  return {
    base: profile.provider === "kimi_code" ? kimiCode : profile.provider === "kimi" ? moonshot : openai,
    headers: { Authorization: "Bearer " + credential.key },
  };
}

export async function listModels(profile) {
  const { base, headers } = await target(profile);
  if (profile.provider === "kimi_code") return kimiCodeModels;
  const paths = { ollama: "/tags", claude: "/models?limit=1000", gemini: "/models?pageSize=1000" };
  const path = paths[profile.provider] ?? "/models";
  const result = await (await request(base + path, headers)).json();
  let items;
  if (profile.provider === "chatgpt") {
    items = (result.models ?? []).filter(item => item.visibility === "list")
      .map(item => ({ id: item.slug, label: item.display_name || item.slug }));
  } else if (profile.provider === "gemini") {
    items = (result.models ?? []).filter(item => item.supportedGenerationMethods?.includes("generateContent"))
      .map(item => ({ id: item.name.replace(/^models\//, ""), label: item.displayName }));
  } else if (profile.provider === "ollama") {
    items = (result.models ?? []).map(item => ({ id: item.name, label: item.name }));
  } else {
    items = (result.data ?? []).map(item => ({ id: item.id, label: item.display_name || item.id }));
  }
  return items.filter(item => item.id);
}

function output(response) {
  return (response?.output ?? []).flatMap(item => item.content ?? [])
    .filter(part => part.type === "output_text" || part.type === "refusal")
    .map(part => part.text || part.refusal).join("\n");
}

async function readOpenAIStream(response, onDelta) {
  let buffer = "";
  let text = "";
  let complete = false;
  const consume = block => {
    const data = block.split(/\r?\n/).filter(line => line.startsWith("data:"))
      .map(line => line.slice(5).trimStart()).join("\n");
    if (!data || data === "[DONE]") return;
    const event = JSON.parse(data);
    if (event.type === "response.output_text.delta" || event.type === "response.refusal.delta") {
      text += event.delta;
      onDelta(event.delta);
    }
    if (event.type === "response.completed") {
      complete = true;
      text = output(event.response) || text;
    }
    if (["response.failed", "response.incomplete", "error"].includes(event.type)) {
      const limit = asUsageLimit(undefined, event.response?.error ?? event.error ?? event, response.headers.get("Retry-After"));
      if (limit) throw limit;
      throw new Error("The provider did not finish its response. Your prompt is saved for retry.");
    }
  };
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    let separator;
    while ((separator = /\r?\n\r?\n/.exec(buffer))) {
      consume(buffer.slice(0, separator.index));
      buffer = buffer.slice(separator.index + separator[0].length);
    }
  }
  if (buffer.trim()) consume(buffer);
  if (!complete) throw new Error("The response stream ended early. Your prompt is saved for retry.");
  return text;
}

export async function generate(profile, model, instructions, messages, onDelta) {
  const { base, headers } = await target(profile);
  const signal = AbortSignal.timeout(240_000);
  const send = async (path, body) => request(base + path, headers, body, signal);
  let text;
  if (profile.provider === "chatgpt" || profile.provider === "openai") {
    const response = await send("/responses", {
      model, instructions, input: messages, store: false, stream: true,
    });
    text = await readOpenAIStream(response, onDelta);
  } else if (profile.provider === "claude") {
    const result = await (await send("/messages", { model, system: instructions, messages, max_tokens: 8192 })).json();
    if (result.stop_reason === "max_tokens") throw new Error("Claude reached the output limit. Ask for a shorter answer and retry.");
    text = (result.content ?? []).filter(item => item.type === "text").map(item => item.text).join("\n");
  } else if (profile.provider === "gemini") {
    const result = await (await send("/models/" + encodeURIComponent(model) + ":generateContent", {
      systemInstruction: { parts: [{ text: instructions }] },
      contents: messages.map(message => ({
        role: message.role === "assistant" ? "model" : "user", parts: [{ text: message.content }],
      })),
    })).json();
    const candidate = result.candidates?.[0];
    if (candidate?.finishReason === "MAX_TOKENS") throw new Error("Gemini reached the output limit. Ask for a shorter answer and retry.");
    text = candidate?.content?.parts?.filter(part => !part.thought).map(part => part.text ?? "").join("\n");
  } else {
    const conversation = [{ role: "system", content: instructions }, ...messages];
    if (profile.provider === "kimi" || profile.provider === "kimi_code") {
      if (profile.provider === "kimi_code" && !kimiCodeModels.some(item => item.id === model)) {
        throw new Error("Choose a supported Kimi Code model from the model list.");
      }
      const result = await (await send("/chat/completions", { model, messages: conversation })).json();
      if (result.choices?.[0]?.finish_reason === "length") throw new Error("Kimi reached the output limit. Ask for a shorter answer and retry.");
      text = result.choices?.[0]?.message?.content;
    } else {
      const result = await (await send("/chat", { model, messages: conversation, stream: false })).json();
      if (result.done_reason === "length") throw new Error("Ollama reached the output limit. Ask for a shorter answer and retry.");
      text = result.message?.content;
    }
  }
  if (typeof text !== "string" || !text.trim()) throw new Error("The model returned no text. Your prompt is saved for retry.");
  return text;
}

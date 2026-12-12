import { createRepoEditor } from "/repo-ui.js";

const get = id => document.getElementById(id);
const ui = Object.fromEntries([...document.querySelectorAll("[id]")].map(node => [node.id, node]));
const workspace = { threads: [], projects: [], profiles: [], providers: {}, active: [] };
const drafts = new Map();
const repoDrafts = new Map();
const catalogs = new Map();
const modelLoads = new Map();
const pending = new Map();
let selected = localStorage.getItem("relay.thread") || "";
let connection = localStorage.getItem("relay.connection") || "";
let editing = null;
let webSession = null;
let projectFilter = localStorage.getItem("relay.project") || "all";
let editingProjectId = null;

async function api(path, data) {
  const response = await fetch(path, data === undefined ? undefined : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "The request failed.");
  return result;
}

function node(tag, name, text) {
  const item = document.createElement(tag);
  if (name) item.className = name;
  if (text) item.textContent = text;
  return item;
}

function button(text, run, name = "button") {
  const item = node("button", name, text);
  item.type = "button";
  item.onclick = run;
  return item;
}

function notice(id, message = "", error = false) {
  const item = get(id);
  item.textContent = message;
  item.classList.toggle("error", error);
  item.hidden = !message;
}

function current() {
  return workspace.threads.find(item => item.id === selected);
}

function currentProfile() {
  return workspace.profiles.find(item => item.id === connection);
}

function rememberAccount(id) {
  connection = id;
  localStorage.setItem("relay.connection", id);
  if (selected) localStorage.setItem("relay.account." + selected, id);
}

function modelKey(id, chatId = "") {
  return "relay.model." + id + (chatId ? "." + chatId : "");
}

function chosenModel(account, chatId = selected) {
  return account ? localStorage.getItem(modelKey(account.id, chatId))
    ?? localStorage.getItem(modelKey(account.id)) ?? (account.model || workspace.providers[account.provider]?.model) : "";
}

function rememberModel(id, model, chatId = selected) {
  localStorage.setItem(modelKey(id), model);
  if (chatId) localStorage.setItem(modelKey(id, chatId), model);
}

function updateProfile(account) {
  if (!account) return;
  const index = workspace.profiles.findIndex(item => item.id === account.id);
  if (index >= 0) workspace.profiles[index] = account;
}

function upsert(chat) {
  const index = workspace.threads.findIndex(item => item.id === chat.id);
  if (index < 0) workspace.threads.unshift(chat);
  else workspace.threads[index] = chat;
  return chat;
}

function busy() {
  return pending.has(draftKey()) || workspace.active.includes(selected);
}

function draftKey() {
  return selected || "new:" + projectFilter;
}

function storeDraft() {
  drafts.set(draftKey(), { prompt: ui.prompt.value, checkpoint: ui.checkpoint.value,
    context: document.querySelector("[name=context]:checked").value });
}

function selectThread(id, keepDraft = true) {
  if (keepDraft) storeDraft();
  selected = id;
  const savedAccount = selected && localStorage.getItem("relay.account." + selected);
  connection = savedAccount || localStorage.getItem("relay.connection") || connection;
  localStorage.setItem("relay.thread", selected);
  const chat = current();
  const draft = drafts.get(draftKey());
  ui.prompt.value = draft?.prompt ?? (chat?.pending ? chat.messages.at(-1)?.content : "") ?? "";
  ui.checkpoint.value = draft?.checkpoint ?? chat?.checkpoint ?? "";
  get("checkpoint-status").textContent = "";
  document.querySelectorAll("[name=context]").forEach(input => { input.checked = input.value === (draft?.context ?? chat?.context ?? "recent"); });
  ui.sidebar.classList.remove("open");
  get("show-sidebar").setAttribute("aria-expanded", "false");
  notice("status");
  render(true);
}

function projectById(id) {
  return workspace.projects.find(item => item.id === id);
}

function currentProject() {
  const chat = current();
  return projectById(chat ? chat.projectId : projectFilter);
}

function newChatProject() {
  return projectById(projectFilter)?.id ?? (projectFilter === "all" ? current()?.projectId : null) ?? null;
}

function filteredThreads() {
  return workspace.threads.filter(chat => projectFilter === "all"
    || (projectFilter === "unassigned" ? !chat.projectId : chat.projectId === projectFilter))
    .sort((a, b) => b.updated.localeCompare(a.updated));
}

function renderProjects() {
  if (!["all", "unassigned"].includes(projectFilter) && !projectById(projectFilter)) projectFilter = "all";
  const choices = [
    new Option("All chats", "all"), new Option("Unassigned", "unassigned"),
    ...workspace.projects.map(item => new Option(item.name, item.id)),
  ];
  get("project-filter").replaceChildren(...choices);
  get("project-filter").value = projectFilter;
  const item = currentProject();
  get("project-open").textContent = item?.repo ? "Repo" : "Project";
  get("project-open").title = item?.repo ? "Open repository files" : "Manage chat project";
  localStorage.setItem("relay.project", projectFilter);
}

function renderThreads() {
  const items = filteredThreads();
  ui.threads.replaceChildren(...items.map(chat => {
    const item = button(chat.title, () => selectThread(chat.id), "thread");
    item.title = chat.title;
    if (chat.id === selected) item.setAttribute("aria-current", "true");
    return item;
  }));
  if (!items.length) ui.threads.append(node("p", "empty-sidebar", "No conversations yet"));
  get("connection-count").textContent = workspace.profiles.length
    ? workspace.profiles.length + (workspace.profiles.length === 1 ? " connection" : " connections")
    : "No connections";
}

function options(select, choices, value, placeholder) {
  const empty = new Option(placeholder, "");
  select.replaceChildren(empty, ...choices.map(item => new Option(item.label, item.id)));
  select.value = choices.some(item => item.id === value) ? value : "";
}

function renderConnections() {
  if (!currentProfile()) connection = workspace.profiles.find(item => item.ready)?.id ?? workspace.profiles[0]?.id ?? "";
  localStorage.setItem("relay.connection", connection);
  options(ui.account, workspace.profiles.map(item => ({
    ...item, label: item.label === workspace.providers[item.provider]?.name ? item.label
      : item.label + " · " + workspace.providers[item.provider]?.name,
  })), connection, "Choose account");
  const account = currentProfile();
  const chosen = chosenModel(account);
  const models = [...(catalogs.get(connection) ?? [])];
  if (chosen && !models.some(model => model.id === chosen)) {
    models.unshift({ id: chosen, label: account?.provider === "gemini_agy" && chosen === account.model ? "Antigravity default" : chosen });
  }
  options(ui.model, models, chosen, "Choose model");
  const provider = workspace.providers[account?.provider];
  const webOnly = Boolean(provider?.webUrl);
  const loading = account && modelLoads.has(account.id);
  ui.model.hidden = webOnly;
  get("load-models").hidden = webOnly;
  get("load-models").disabled = !account?.ready || loading;
  get("load-models").textContent = loading ? "Loading…" : "Models";
}

function syncControls() {
  const chat = current();
  const account = currentProfile();
  const provider = workspace.providers[account?.provider];
  const web = Boolean(provider?.webUrl);
  ui.send.disabled = busy() || !account?.ready || (!web && !ui.model.value) || !ui.prompt.value.trim();
  ui.send.textContent = busy() ? "Waiting…" : web ? "Prepare handoff" : chat?.pending ? "Retry ↑" : "Send ↑";
  get("pending-actions").hidden = !chat?.pending || busy();
  get("resume-web").hidden = !chat?.web;
  ui.prompt.disabled = busy();
  renderAttachment();
  ui.fork.disabled = !chat;
  ui.export.disabled = !chat;
  get("route-note").textContent = web ? "Use the provider’s website"
    : account?.provider === "ollama" ? "Reply via your Ollama server"
    : account ? provider.route + (ui.model.value ? " · " + (ui.model.selectedOptions[0]?.label || ui.model.value) : "")
    : "Select an account to send";
}

function messageElement(message) {
  const item = node("article", "message " + message.role);
  const meta = node("div", "message-meta");
  meta.append(node("strong", "", message.role === "user" ? "You" : message.provider || "Assistant"));
  if (message.role === "assistant") {
    meta.append(node("span", "", [message.account, message.model].filter(Boolean).join(" · ")));
    if (message.content) meta.append(button("Copy", guard(async () => {
      await navigator.clipboard.writeText(message.content);
      notice("status", "Message copied.");
    }), "button copy-message"));
  }
  item.append(meta, node("p", "message-body", message.content));
  if (message.repoFile) item.append(node("small", "message-file", "File context · " + message.repoFile.path));
  if (message.proposal) {
    const linked = projectById(message.proposal.projectId);
    if (linked?.repo) item.append(button("Review edit · " + message.proposal.path,
      guard(() => openRepo(linked, message.proposal), "repo-status"), "button message-file"));
  }
  return item;
}

function render(scroll = false) {
  renderProjects();
  renderThreads();
  renderConnections();
  const chat = current();
  const run = pending.get(selected);
  ui.title.textContent = chat?.title || "New chat";
  ui.transcript.replaceChildren(...(chat?.messages ?? []).map(messageElement));
  ui.welcome.hidden = Boolean(chat?.messages.length) || busy();
  get("quick-start").hidden = workspace.profiles.length > 0;
  if (busy() && chat) {
    const item = messageElement({ role: "assistant", provider: run?.provider, content: run?.output || "Waiting for a response…" });
    item.classList.toggle("pending", !run?.output);
    item.id = "streamed-answer";
    ui.transcript.append(item);
  }
  if (chat?.error && !chat.limit && !busy()) notice("status", chat.error, true);
  renderLimitOptions();
  syncControls();
  if (scroll) ui.conversation.scrollTop = ui.conversation.scrollHeight;
}

async function newChat(fork = "") {
  const chat = upsert(await api("/api/threads", { fork, projectId: newChatProject() }));
  selectThread(chat.id);
  ui.prompt.focus();
  return chat;
}

async function saveNotes(id = selected, text = ui.checkpoint.value, context = document.querySelector("[name=context]:checked").value) {
  if (!id) {
    if (!text.trim()) return;
    const chat = await newChat();
    id = chat.id;
    ui.checkpoint.value = text;
    document.querySelector('[name=context][value="' + context + '"]').checked = true;
  }
  upsert(await api("/api/thread", { id, checkpoint: text, context }));
  if (id === selected) get("checkpoint-status").textContent = "Saved";
}

async function loadModels(account = currentProfile(), preferred = "", quiet = false) {
  if (!account?.ready || workspace.providers[account.provider]?.webUrl) return;
  const chatId = selected;
  const existing = modelLoads.get(account.id);
  const request = existing ?? api("/api/models", { id: account.id });
  if (!existing) modelLoads.set(account.id, request);
  renderConnections();
  try {
    const items = await request;
    if (!workspace.profiles.some(item => item.id === account.id)) return;
    catalogs.set(account.id, items);
    if (connection !== account.id || selected !== chatId) return;
    const available = items.find(item => item.id === preferred);
    if (available) rememberModel(account.id, available.id, chatId);
    else if (!chosenModel(account, chatId) && items.length) rememberModel(account.id, items[0].id, chatId);
    if (!quiet && !items.length) notice("status", "The account returned no models.");
  } catch (error) {
    if (!quiet && connection === account.id && selected === chatId) notice("status", error.message, true);
  } finally {
    if (modelLoads.get(account.id) === request) modelLoads.delete(account.id);
    renderConnections();
    renderLimitOptions();
    syncControls();
  }
}

async function chooseAccount(id, preferred = "", quiet = false) {
  rememberAccount(id);
  notice("status");
  renderConnections();
  renderLimitOptions();
  syncControls();
  await loadModels(currentProfile(), preferred, quiet);
}

function visibleLimit(account, model) {
  const limit = account.limit;
  return limit && (!limit.retryAt || limit.retryAt > Date.now())
    && (limit.kind === "balance" || !limit.model || !model || limit.model === model);
}

function renderLimitOptions() {
  const chat = current();
  const limit = chat?.pending && !busy() && chat.limit;
  get("limit-options").hidden = !limit;
  if (!limit) return;
  const failed = workspace.profiles.find(account => account.id === limit.profileId);
  get("limit-title").textContent = limit.account + (limit.kind === "balance" ? " reported a balance limit" : " reached a usage limit");
  get("limit-usage-link").hidden = limit.provider !== "chatgpt";
  const retryTime = limit.retryAt && new Date(limit.retryAt).toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
  const alternatives = workspace.profiles.filter(account => account.ready && account.id !== limit.profileId
    && (!failed?.quotaGroup || account.quotaGroup !== failed.quotaGroup)).map(account => {
    const sameProvider = account.provider === limit.provider;
    const model = sameProvider && catalogs.get(account.id)?.some(item => item.id === limit.model)
      ? limit.model : chosenModel(account);
    const limited = visibleLimit(account, model);
    const modelLabel = catalogs.get(account.id)?.find(item => item.id === model)?.label || model;
    return { account, limited, modelLabel, score: (limited ? -10 : 0) + (sameProvider ? 3 : 0) + (model ? 1 : 0) };
  }).sort((a, b) => b.score - a.score).slice(0, 3);
  const next = alternatives.length ? "Choose another account, then retry the saved prompt." : "Add another account to continue with the saved prompt.";
  get("limit-detail").textContent = retryTime ? next + " Provider retry time: " + retryTime + "." : next;
  const options = alternatives.map(({ account, limited, modelLabel }) => {
    const sameProvider = account.provider === limit.provider;
    const item = button(account.label, guard(() => chooseAccount(account.id, sameProvider ? limit.model : "")), "button limit-choice");
    item.disabled = selected === chat.id && connection === account.id;
    item.append(node("small", "", [workspace.providers[account.provider].route, modelLabel,
      limited ? "previously reported a limit" : item.disabled ? "selected" : ""].filter(Boolean).join(" · ")));
    return item;
  });
  options.push(button(alternatives.length ? "Manage connections" : "Add an account", () => openConnections()));
  get("limit-choices").replaceChildren(...options);
}

async function readEvents(response, consume) {
  if (!response.ok) throw new Error((await response.json()).error || "The send failed.");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let remainder = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      remainder += value;
      const lines = remainder.split("\n");
      remainder = lines.pop();
      lines.filter(Boolean).forEach(line => consume(JSON.parse(line)));
    }
    if (remainder.trim()) consume(JSON.parse(remainder));
  } finally {
    reader.releaseLock();
  }
}

async function submitTurn() {
  const sourceDraftKey = draftKey();
  const repoFile = repoDrafts.get(sourceDraftKey);
  const text = ui.prompt.value.trim();
  const notes = ui.checkpoint.value;
  const context = document.querySelector("[name=context]:checked").value;
  const account = currentProfile();
  const model = ui.model.value;
  const provider = workspace.providers[account?.provider];
  if (!text || !account?.ready || (!provider?.webUrl && !model) || busy()) return;
  const run = { output: "", provider: provider.name };
  pending.set(sourceDraftKey, run);
  syncControls();
  let id;
  let finished = false;
  try {
    const chat = current() ?? await newChat();
    id = chat.id;
    if (sourceDraftKey !== id) {
      pending.delete(sourceDraftKey);
      pending.set(id, run);
      drafts.delete(sourceDraftKey);
    }
    if (selected === id) {
      rememberAccount(account.id);
      if (model) rememberModel(account.id, model, id);
    }
    if (sourceDraftKey !== id && repoDrafts.has(sourceDraftKey)) {
      repoDrafts.set(id, repoFile);
      repoDrafts.delete(sourceDraftKey);
    }
    if (selected === id) {
      ui.checkpoint.value = notes;
      document.querySelector('[name=context][value="' + context + '"]').checked = true;
      ui.prompt.value = text;
    }
    const turn = { id, text, profileId: account.id, repoFile, expectedPending: chat.pending ?? null };
    if (notes.trim() !== chat.checkpoint || context !== chat.context) await saveNotes(id, notes, context);
    if (provider.webUrl) {
      const handoff = await api("/api/web/open", turn);
      repoDrafts.delete(id);
      upsert(handoff.chat);
      if (selected === id) showWebHandoff(handoff);
      return;
    }
    notice("status");
    render(true);
    const response = await fetch("/api/turn", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...turn, model }),
    });
    await readEvents(response, event => {
      if (event.chat) upsert(event.chat);
      if (event.connection) updateProfile(event.connection);
      if (event.type === "accepted") repoDrafts.delete(id);
      if (event.type === "delta") run.output += event.delta;
      if (event.type === "complete") {
        finished = true;
        const draft = drafts.get(id);
        if (draft) draft.prompt = "";
        if (selected === id) ui.prompt.value = "";
      }
      if (event.type === "failed") finished = true;
      if (selected === id && event.type === "delta" && get("streamed-answer")) {
        get("streamed-answer").querySelector(".message-body").textContent = run.output;
        get("streamed-answer").classList.remove("pending");
        ui.conversation.scrollTop = ui.conversation.scrollHeight;
      } else if (selected === id) render(true);
    });
    if (!finished) throw new Error("The connection to the workspace was interrupted. Reload to check the saved prompt.");
  } catch (error) {
    if (!id || selected === id) notice("status", error.message, true);
  } finally {
    pending.delete(id ?? sourceDraftKey);
    render(true);
  }
}

function showWebHandoff({ chat, prompt, url }) {
  const name = workspace.providers[chat.web.provider].name;
  webSession = { id: chat.id, handoffId: chat.web.id };
  get("website-limit").disabled = Boolean(chat.limit);
  get("web-title").textContent = "Continue on " + name;
  get("web-prompt").value = prompt;
  get("web-reply").value = "";
  get("open-web").href = url;
  notice("web-status");
  get("web-dialog").showModal();
}

get("resume-web").onclick = guard(async () => {
  const chat = current();
  if (!chat?.web) return;
  const handoff = await api("/api/web/open", { id: chat.id, handoffId: chat.web.id });
  if (selected === chat.id) showWebHandoff(handoff);
});
get("discard-prompt").onclick = guard(async () => {
  const chat = current();
  if (!chat?.pending || busy() || !confirm("Discard the pending prompt and its draft attachment?")) return;
  const discard = get("discard-prompt");
  discard.disabled = true;
  try {
    upsert(await api("/api/thread/discard", { id: chat.id, pendingId: chat.pending }));
    repoDrafts.delete(chat.id);
    const draft = drafts.get(chat.id);
    if (draft) draft.prompt = "";
    if (selected === chat.id) {
      ui.prompt.value = "";
      notice("status", "Pending prompt discarded.");
    }
    render(true);
  } finally {
    discard.disabled = false;
  }
});
get("close-web").onclick = () => get("web-dialog").close();
get("copy-web").onclick = guard(async () => {
  const prompt = get("web-prompt");
  try {
    await navigator.clipboard.writeText(prompt.value);
    notice("web-status", "Prompt copied.");
  } catch {
    prompt.select();
    notice("web-status", "Prompt selected. Press Ctrl+C to copy it.");
  }
}, "web-status");
get("website-limit").onclick = guard(async () => {
  const session = webSession;
  if (!session) return;
  const report = get("website-limit");
  report.disabled = true;
  try {
    const result = await api("/api/web/limit", session);
    upsert(result.chat);
    updateProfile(result.connection);
    get("web-dialog").close();
    render(true);
  } catch (error) {
    report.disabled = false;
    throw error;
  }
}, "web-status");
get("web-form").onsubmit = guard(async event => {
  event.preventDefault();
  const session = webSession;
  if (!session) return;
  const save = get("save-web");
  save.disabled = true;
  try {
    const connectionId = current()?.web?.profileId;
    const chat = upsert(await api("/api/web/reply", { ...session, reply: get("web-reply").value }));
    const connection = workspace.profiles.find(item => item.id === connectionId);
    if (connection) connection.limit = null;
    const draft = drafts.get(chat.id);
    if (draft) draft.prompt = "";
    if (selected === chat.id) ui.prompt.value = "";
    if (webSession === session) get("web-dialog").close();
    render(true);
    notice("status", "Website reply saved to this conversation.");
  } finally {
    save.disabled = false;
  }
}, "web-status");

const guides = {
  claude_web: "Use your Claude plan on claude.ai. Copy a prepared prompt there and paste the reply back into this chat.",
  gemini_web: "Use your Google AI plan on gemini.google.com. Copy a prepared prompt there and paste the reply back into this chat.",
  gemini_agy: "Use Google’s installed Antigravity CLI and its active Google account. Load models from the composer to see which choices the CLI provides.",
  chatgpt: "Use eligible ChatGPT plan usage. Sign in on OpenAI’s website, then choose a model.",
  openai: "Use an OpenAI Platform API key. Requests use the key’s API billing.",
  claude: "Use an Anthropic Console API key, including any eligible plan credits claimed in Console.",
  gemini: "Use a Gemini API key from Google AI Studio. Google AI web subscriptions use separate billing.",
  kimi: "Use a Moonshot API key for separately billed Kimi API usage.",
  kimi_code: "Use a Kimi Code Console key for your membership’s coding quota. Model access depends on your plan.",
  ollama: "Run Ollama on this device. Use Models to select an installed GLM or another local model.",
};

function connectionFields() {
  const provider = ui.provider.value;
  const isChatGPT = provider === "chatgpt";
  const webUrl = workspace.providers[provider]?.webUrl;
  const consoleUrl = provider === "kimi_code" ? "https://www.kimi.ai/code/console" : "";
  const isAgy = provider === "gemini_agy";
  get("provider-help").textContent = guides[provider];
  get("antigravity-setup").hidden = !isAgy;
  get("provider-website").hidden = !webUrl && !consoleUrl;
  get("provider-website").href = webUrl || consoleUrl || "#";
  get("provider-website").textContent = consoleUrl ? "Open Kimi Code Console ↗" : "Open sign-in website ↗";
  get("connection-fields").hidden = isChatGPT && !editing;
  get("key-field").hidden = Boolean(webUrl) || isAgy || isChatGPT || provider === "ollama";
  get("default-model-field").hidden = Boolean(webUrl) || isAgy;
  get("port-field").hidden = provider !== "ollama";
  get("save-connection").textContent = isChatGPT && !editing ? "Continue with ChatGPT" : "Save connection";
  get("cancel-edit").hidden = !editing;
  get("connection-form-title").textContent = editing ? "Edit connection" : "Add a connection";
}

function configureForm(provider = "chatgpt", profile = null) {
  editing = profile;
  ui["connection-form"].reset();
  ui.provider.value = provider;
  ui.provider.disabled = Boolean(profile);
  const info = workspace.providers[provider];
  get("account-label").value = profile?.label ?? (info?.webUrl || info?.runtime ? info.name : provider === "ollama" ? "Local Ollama" : "");
  get("default-model").value = profile?.model ?? workspace.providers[provider]?.model ?? "";
  ui.port.value = profile?.port ?? 11434;
  notice("connection-status");
  connectionFields();
}

function connectionRows() {
  get("connection-list").replaceChildren(...workspace.profiles.map(profile => {
    const row = node("div", "connection-row");
    const info = node("div");
    info.append(node("strong", "", profile.label), node("small", "",
      workspace.providers[profile.provider].route
      + (profile.ready ? (visibleLimit(profile, chosenModel(profile)) ? " · Limit reported" : "") : " · Needs authorization")));
    const actions = node("div", "send-actions");
    actions.append(button("Edit", () => configureForm(profile.provider, profile)));
    if (profile.provider === "chatgpt") actions.append(button("Reconnect", guard(() => authenticate(profile.id), "connection-status")));
    actions.append(button("Remove", guard(async () => {
      if (!confirm("Remove the connection “" + profile.label + "”?")) return;
      const { revoked } = await api("/api/disconnect", { id: profile.id });
      workspace.profiles = workspace.profiles.filter(item => item.id !== profile.id);
      catalogs.delete(profile.id);
      localStorage.removeItem(modelKey(profile.id));
      if (editing?.id === profile.id) configureForm();
      connectionRows();
      render();
      notice("connection-status", revoked ? "Connection removed."
        : "Connection removed locally. You can revoke its access in ChatGPT settings.");
    }, "connection-status")));
    row.append(info, actions);
    return row;
  }));
}

function openConnections(provider) {
  configureForm(provider);
  connectionRows();
  get("connection-dialog").showModal();
}

async function authenticate(id) {
  notice("connection-status", "Opening OpenAI sign-in…");
  const result = await api("/api/auth/start", id ? { id } : {});
  window.location.assign(result.url);
}

function guard(run, status = "status") {
  return async (...args) => {
    try {
      await run(...args);
    } catch (error) {
      notice(status, error.message, true);
    }
  };
}

function downloadChat() {
  const chat = current();
  if (!chat) return;
  const parts = ["# " + chat.title];
  if (chat.checkpoint) parts.push("## Checkpoint\n\n" + chat.checkpoint);
  if (chat.messages.length) parts.push("## Conversation");
  for (const message of chat.messages) {
    const author = message.role === "user" ? "You" : [message.provider || "Assistant", message.model].filter(Boolean).join(" · ");
    parts.push("### " + author + "\n\n" + message.content);
    if (message.repoFile) parts.push("File context · " + message.repoFile.path);
    if (message.proposal) parts.push("Proposed replacement · " + message.proposal.path + "\n\n"
      + message.proposal.replacement.split("\n").map(line => "    " + line).join("\n"));
  }
  const link = node("a");
  link.download = (chat.title.replace(/[^\p{L}\p{N}-]+/gu, "-").slice(0, 60) || "chat") + ".md";
  link.href = URL.createObjectURL(new Blob([parts.join("\n\n") + "\n"], { type: "text/markdown" }));
  link.click();
  const url = link.href;
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  notice("status", "Conversation exported.");
}

async function syncRemoteTurns() {
  if (!workspace.active.length) return;
  const next = await api("/api/state");
  const previouslyActive = workspace.active;
  workspace.active = next.active;
  workspace.profiles = next.profiles;
  for (const id of previouslyActive) {
    const source = next.threads.find(chat => chat.id === id);
    if (source && !pending.has(id)) {
      upsert(source);
      if (id === selected && !source.pending) ui.prompt.value = "";
    }
  }
  render();
}

function renderAttachment() {
  const chat = current();
  const key = draftKey();
  const file = repoDrafts.has(key) ? repoDrafts.get(key)
    : chat?.pending ? chat.messages.at(-1)?.repoFile : null;
  get("repo-attachment").hidden = !file;
  get("repo-attachment-name").textContent = file ? (file.edit ? "Request edit · " : "File context · ") + file.path : "";
  ui.prompt.placeholder = file ? (file.edit ? "Describe the change you want…" : "Ask about the attached file…") : "Write a message…";
  get("drop-attachment").disabled = busy();
}

const openRepo = createRepoEditor({
  get, button, guard, notice, api,
  onAttach: file => {
    if (busy() || file.projectId !== currentProject()?.id) throw new Error("Open a chat in this project before attaching a file.");
    repoDrafts.set(draftKey(), { path: file.path, revision: file.revision, edit: file.edit });
    renderAttachment();
  },
});

function openProjectEditor(item, mode = "settings") {
  editingProjectId = item?.id ?? null;
  get("project-title").textContent = mode === "new" ? "New project" : "Project settings";
  get("project-name").value = item?.name ?? "";
  get("project-path").value = item?.repo ?? "";
  get("project-path").readOnly = Boolean(item?.repo);
  get("assign-project-field").hidden = mode === "new" || !current();
  options(get("assign-project"), workspace.projects.map(item => ({ label: item.name, id: item.id })),
    current()?.projectId, "No project");
  notice("project-status");
  if (!get("project-dialog").open) get("project-dialog").showModal();
}

get("project-filter").onchange = event => {
  storeDraft();
  projectFilter = event.target.value;
  selectThread(filteredThreads().some(chat => chat.id === selected) ? selected : filteredThreads()[0]?.id ?? "", false);
};
get("project-new").onclick = () => openProjectEditor(null, "new");
get("project-settings").onclick = () => openProjectEditor(currentProject());
get("close-project").onclick = () => get("project-dialog").close();
get("project-open").onclick = guard(async () => {
  const item = currentProject();
  if (item?.repo) await openRepo(item);
  else openProjectEditor(item);
}, "repo-status");
get("drop-attachment").onclick = () => {
  repoDrafts.set(draftKey(), null);
  renderAttachment();
};
get("project-form").onsubmit = guard(async event => {
  event.preventDefault();
  const save = get("save-project");
  save.disabled = true;
  try {
    const item = await api("/api/projects", {
      id: editingProjectId, name: get("project-name").value, repo: get("project-path").value,
    });
    const index = workspace.projects.findIndex(project => project.id === item.id);
    if (index >= 0) workspace.projects[index] = item;
    else {
      workspace.projects.push(item);
      if (get("project-title").textContent === "New project" || !current()) {
        storeDraft();
        projectFilter = item.id;
        selectThread("", false);
      }
    }
    openProjectEditor(item);
    render();
    notice("project-status", item.repo ? "Project saved and repository linked." : "Project saved.");
  } finally {
    save.disabled = false;
  }
}, "project-status");
get("assign-project").onchange = guard(async event => {
  const chat = current();
  if (!chat) return;
  const projectId = event.target.value || null;
  try {
    upsert(await api("/api/thread", { id: chat.id, projectId }));
  } catch (error) {
    event.target.value = chat.projectId ?? "";
    throw error;
  }
  repoDrafts.delete(chat.id);
  if (projectFilter !== "all") projectFilter = projectId ?? "unassigned";
  openProjectEditor(projectById(projectId));
  render();
  notice("project-status", "Chat moved.");
}, "project-status");

get("new-chat").onclick = guard(() => newChat());
ui.fork.onclick = guard(async () => {
  const from = current();
  if (!from) return;
  await saveNotes();
  await newChat(from.id);
});
ui.export.onclick = downloadChat;
get("save-checkpoint").onclick = guard(() => saveNotes());
ui.checkpoint.oninput = () => { get("checkpoint-status").textContent = "Unsaved"; };
ui.prompt.oninput = syncControls;
ui.composer.onsubmit = guard(async event => {
  event.preventDefault();
  await submitTurn();
});
ui.prompt.onkeydown = event => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing && !ui.send.disabled) {
    event.preventDefault();
    ui.composer.requestSubmit();
  }
};
ui.account.onchange = guard(() => chooseAccount(ui.account.value));
ui.model.onchange = () => {
  if (connection) rememberModel(connection, ui.model.value);
  renderLimitOptions();
  syncControls();
};
get("load-models").onclick = guard(() => loadModels());
ui.manage.onclick = () => openConnections();
get("quick-chatgpt").onclick = () => openConnections("chatgpt");
get("quick-ollama").onclick = () => openConnections("ollama");
get("close-connections").onclick = () => get("connection-dialog").close();
get("cancel-edit").onclick = () => configureForm();
ui.provider.onchange = () => configureForm(ui.provider.value);

get("agy-signin").onclick = guard(async () => {
  const button = get("agy-signin");
  button.disabled = true;
  notice("connection-status", "Complete sign-in in Google’s browser window.");
  try {
    await api("/api/antigravity/auth", {});
    notice("connection-status", "Google sign-in completed. Save your connection.");
  } finally {
    button.disabled = false;
  }
}, "connection-status");

get("connection-form").onsubmit = guard(async event => {
  event.preventDefault();
  const savedButton = get("save-connection");
  savedButton.disabled = true;
  try {
    if (ui.provider.value === "chatgpt" && !editing) return await authenticate();
    const profile = await api("/api/profiles", {
      id: editing?.id, provider: ui.provider.value, label: get("account-label").value,
      key: ui.key.value, port: ui.port.value, model: get("default-model").value,
    });
    const index = workspace.profiles.findIndex(item => item.id === profile.id);
    if (index < 0) workspace.profiles.push(profile);
    else workspace.profiles[index] = profile;
    rememberAccount(profile.id);
    localStorage.removeItem(modelKey(profile.id));
    if (selected) localStorage.removeItem(modelKey(profile.id, selected));
    catalogs.delete(profile.id);
    configureForm();
    connectionRows();
    render();
    const provider = workspace.providers[profile.provider];
    notice("connection-status", provider.webUrl
      ? "Saved. Choose this connection in the composer to prepare a handoff."
      : provider.runtime ? "Saved. The composer uses the Google account active in Antigravity."
      : "Saved. Select Models to load available choices.");
  } finally {
    savedButton.disabled = false;
  }
}, "connection-status");

get("import-chat").onclick = () => get("import-file").click();
get("import-file").onchange = guard(async event => {
  const input = event.target;
  const file = input.files[0];
  input.value = "";
  if (!file) return;
  if (file.size > 120_000) throw new Error("Choose a text or Markdown transcript under 120 KB.");
  const content = (await file.text()).trim();
  if (!content) throw new Error("The transcript is empty.");
  const chat = upsert(await api("/api/threads", { title: file.name.replace(/\.[^.]+$/, ""), imported: content, projectId: newChatProject() }));
  selectThread(chat.id);
  notice("status", "Transcript imported. Use the checkpoint to highlight details the next model should verify.");
});

for (const [id, panel] of [["show-sidebar", ui.sidebar], ["show-checkpoint", get("checkpoint-panel")]]) {
  get(id).onclick = () => get(id).setAttribute("aria-expanded", String(panel.classList.toggle("open")));
}

await guard(async () => {
  Object.assign(workspace, await api("/api/state"));
  if (!filteredThreads().some(chat => chat.id === selected)) selected = filteredThreads()[0]?.id ?? "";
  const params = new URLSearchParams(location.search);
  const auth = params.get("auth");
  selectThread(selected, false);
  if (auth) {
    const account = workspace.profiles.find(profile => profile.id === params.get("account"));
    if (auth !== "failed" && account) {
      await chooseAccount(account.id, "", true);
    }
    history.replaceState(null, "", "/");
    const status = {
      connected: "ChatGPT connected. Use the model picker for this account.",
      permission: "Account added. Reconnect it to grant eligible ChatGPT plan usage.",
      failed: "ChatGPT sign-in did not finish. Open Connections to try again.",
    };
    notice("status", status[auth], auth !== "connected");
  }
  setInterval(guard(syncRemoteTurns), 1800);
})();

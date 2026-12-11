import {
  HUB_METHODS,
  type ChatMessage,
  type ChatSessionInfo,
  type HubMethodName,
  type HubMethodParams,
  type HubMethodResult,
  type ServerEvent,
} from "@chromanche/shared";
import { HUB_CALL_MESSAGE, PANEL_PORT_NAME, type HubCallResponse, type PanelPush } from "./messages.js";
import { renderRichText } from "./richtext.js";
import { initSettings } from "./settings.js";
import {
  bannerFor,
  canSend,
  connectionLabel,
  initialPanelState,
  reduce,
  selectedSession,
  sessionOptionLabel,
  toConnStatus,
  type Banner,
  type PanelAction,
  type PanelState,
} from "./state.js";

const SELECTED_KEY = "sidepanelSession";

const byId = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`side panel markup is missing #${id}`);
  return el as T;
};

const els = {
  conn: byId<HTMLSpanElement>("conn"),
  session: byId<HTMLSelectElement>("session"),
  newChat: byId<HTMLButtonElement>("new-chat"),
  toggleSettings: byId<HTMLButtonElement>("toggle-settings"),
  settings: byId<HTMLElement>("settings"),
  banner: byId<HTMLElement>("banner"),
  messages: byId<HTMLElement>("messages"),
  toast: byId<HTMLElement>("toast"),
  composer: byId<HTMLFormElement>("composer"),
  input: byId<HTMLTextAreaElement>("input"),
  send: byId<HTMLButtonElement>("send"),
};

let state: PanelState = initialPanelState;

function dispatch(action: PanelAction): void {
  const before = state.selectedId;
  state = reduce(state, action);
  render();
  if (state.selectedId !== before) onSelectionChanged();
}

/* ---------------- hub calls (through the service worker) ---------------- */

async function hubCall<M extends HubMethodName>(method: M, params: HubMethodParams<M>): Promise<HubMethodResult<M>> {
  const resp = (await chrome.runtime.sendMessage({ type: HUB_CALL_MESSAGE, method, params })) as HubCallResponse | undefined;
  if (!resp) throw new Error("The Chromanche background worker didn't answer — try reopening the side panel.");
  if (!resp.ok) throw new Error(resp.error);
  return HUB_METHODS[method].result.parse(resp.result) as HubMethodResult<M>;
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;
function showError(err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  // The banner already explains a missing connection.
  if (state.connection !== "authed" && /not connected|connection .* (closed|reset)/i.test(msg)) return;
  els.toast.textContent = msg;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (els.toast.hidden = true), 6_000);
}

async function hydrate(): Promise<void> {
  if (state.connection !== "authed") return;
  try {
    const stored = await chrome.storage.local.get(SELECTED_KEY);
    const preferred = typeof stored[SELECTED_KEY] === "string" ? (stored[SELECTED_KEY] as string) : null;
    const { sessions } = await hubCall("chat.listSessions", { includeDisconnected: true });
    const before = state.selectedId;
    dispatch({ type: "sessions", sessions, preferredId: preferred });
    // A changed selection already loaded its messages.
    if (state.selectedId && state.selectedId === before) await loadMessages(state.selectedId);
  } catch (err) {
    showError(err);
  }
}

async function loadMessages(sessionId: string): Promise<void> {
  try {
    const { messages } = await hubCall("chat.getMessages", { sessionId });
    dispatch({ type: "messages", sessionId, messages });
  } catch (err) {
    showError(err);
  }
}

function onSelectionChanged(): void {
  const id = state.selectedId;
  if (id) {
    void chrome.storage.local.set({ [SELECTED_KEY]: id });
    void loadMessages(id);
  }
  stickToBottom = true;
}

/* ---------------- pushed events ---------------- */

function handleEvent(ev: ServerEvent): void {
  if (ev.event === "chat.sessions") dispatch({ type: "sessions", sessions: ev.data.sessions });
  else dispatch({ type: "message", session: ev.data.session, message: ev.data.message });
}

function connectPort(): void {
  const port = chrome.runtime.connect({ name: PANEL_PORT_NAME });
  port.onMessage.addListener((msg: PanelPush) => {
    if (msg?.type === "event") handleEvent(msg.event);
  });
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    // The service worker restarted: reconnect, then catch up on what we missed.
    setTimeout(() => {
      connectPort();
      void hydrate();
    }, 1_000);
  });
}

/* ---------------- rendering ---------------- */

function render(): void {
  renderConnection();
  renderSessions();
  renderBanner();
  renderMessages();
  renderComposer();
}

function renderConnection(): void {
  const label = connectionLabel(state.connection);
  els.conn.dataset.status = state.connection;
  els.conn.title = label;
  els.conn.setAttribute("aria-label", label);
  els.newChat.disabled = state.connection !== "authed";
}

let sessionsSignature = "";
function renderSessions(): void {
  const groups: Array<[string, ChatSessionInfo[]]> = [
    ["Agent sessions", state.sessions.filter((s) => s.kind === "mcp" && s.state !== "disconnected")],
    ["Chats", state.sessions.filter((s) => s.kind === "browser")],
    ["Ended", state.sessions.filter((s) => s.state === "disconnected")],
  ];
  const signature = JSON.stringify([
    state.selectedId,
    groups.map(([g, list]) => [g, list.map((s) => [s.sessionId, sessionOptionLabel(s, state.unseen[s.sessionId])])]),
  ]);
  if (signature === sessionsSignature) return;
  sessionsSignature = signature;

  els.session.replaceChildren();
  if (state.sessions.length === 0) {
    const opt = new Option(state.connection === "authed" ? "No sessions yet" : "—", "");
    els.session.append(opt);
    els.session.disabled = true;
    return;
  }
  els.session.disabled = false;
  for (const [label, list] of groups) {
    if (list.length === 0) continue;
    const group = document.createElement("optgroup");
    group.label = label;
    for (const s of list) {
      const opt = new Option(sessionOptionLabel(s, state.unseen[s.sessionId]), s.sessionId);
      opt.selected = s.sessionId === state.selectedId;
      group.append(opt);
    }
    els.session.append(group);
  }
}

function copyButton(text: string): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "copy";
  btn.textContent = "Copy";
  btn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = "Copied";
      setTimeout(() => (btn.textContent = "Copy"), 1_500);
    } catch (err) {
      showError(err);
    }
  });
  return btn;
}

let bannerSignature = "";
function renderBanner(): void {
  const banner = bannerFor(state);
  const signature = JSON.stringify(banner);
  if (signature === bannerSignature) return;
  bannerSignature = signature;
  if (!banner) {
    els.banner.hidden = true;
    els.banner.replaceChildren();
    return;
  }
  els.banner.hidden = false;
  els.banner.dataset.tone = banner.tone;
  const p = document.createElement("p");
  p.textContent = banner.text;
  const children: HTMLElement[] = [p];
  if (banner.commands?.length || banner.ask) {
    const cmds = document.createElement("div");
    cmds.className = "cmds";
    for (const c of banner.commands ?? []) cmds.append(commandRow(c.client, c.command));
    if (banner.ask) cmds.append(commandRow("Or ask", banner.ask));
    children.push(cmds);
  }
  if (banner.action) children.push(actionButton(banner.action));
  els.banner.replaceChildren(...children);
}

function commandRow(label: string, command: string): HTMLElement {
  const row = document.createElement("div");
  row.className = "cmd";
  const client = document.createElement("span");
  client.className = "client";
  client.textContent = label;
  const code = document.createElement("code");
  code.textContent = command;
  row.append(client, code, copyButton(command));
  return row;
}

function actionButton(action: NonNullable<Banner["action"]>): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "action secondary";
  btn.dataset.action = action.id;
  btn.textContent = action.label;
  btn.addEventListener("click", () => void runAction(action.id));
  return btn;
}

async function runAction(id: NonNullable<Banner["action"]>["id"]): Promise<void> {
  if (id === "open-settings") {
    setSettingsOpen(true);
    return;
  }
  const sessionId = state.selectedId;
  if (!sessionId) return;
  try {
    await hubCall("chat.deleteSession", { sessionId });
    dispatch({ type: "removed", sessionId });
  } catch (err) {
    showError(err);
  }
}

const timeFmt = new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit" });

function messageElement(m: ChatMessage): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = `msg msg-${m.role}${m.interim ? " interim" : ""}`;
  wrap.dataset.messageId = m.messageId;
  wrap.dataset.role = m.role;
  if (m.role === "system") {
    wrap.textContent = m.text;
    return wrap;
  }
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  if (m.role === "assistant") bubble.append(renderRichText(document, m.text));
  else {
    const text = document.createElement("div");
    text.className = "text";
    text.textContent = m.text;
    bubble.append(text);
  }
  const meta = document.createElement("div");
  meta.className = "meta";
  const parts = [timeFmt.format(m.createdAt)];
  if (m.role === "user") parts.push(m.status === "delivered" ? "delivered" : "queued — waiting for the agent");
  if (m.interim) parts.push("progress");
  meta.textContent = parts.join(" · ");
  wrap.append(bubble, meta);
  return wrap;
}

let messagesSignature = "";
let stickToBottom = true;
function renderMessages(): void {
  const id = state.selectedId;
  const list = id ? state.messages[id] ?? [] : [];
  const signature = JSON.stringify([id, list.map((m) => [m.messageId, m.status ?? ""])]);
  if (signature === messagesSignature) return;
  messagesSignature = signature;

  const box = els.messages;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  if (list.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = id ? "No messages yet." : "";
    box.replaceChildren(empty);
    return;
  }
  box.replaceChildren(...list.map(messageElement));
  if (stickToBottom || nearBottom) box.scrollTop = box.scrollHeight;
  stickToBottom = false;
}

function renderComposer(): void {
  const s = selectedSession(state);
  const enabled = canSend(state);
  els.input.disabled = !enabled;
  els.send.disabled = !enabled || els.input.value.trim().length === 0;
  els.input.placeholder = !s
    ? "Pick or start a chat to send messages"
    : s.state === "disconnected"
      ? "This session has ended"
      : s.state === "listening" || s.state === "busy"
        ? "Message the agent…"
        : "Message (queued until the agent listens)…";
}

/* ---------------- interactions ---------------- */

async function send(): Promise<void> {
  const text = els.input.value.trim();
  const sessionId = state.selectedId;
  if (!text || !sessionId || !canSend(state)) return;
  els.send.disabled = true;
  try {
    const r = await hubCall("chat.sendMessage", { sessionId, text });
    els.input.value = "";
    stickToBottom = true;
    dispatch({ type: "message", session: r.session, message: r.message });
  } catch (err) {
    showError(err);
  } finally {
    renderComposer();
  }
}

els.composer.addEventListener("submit", (e) => {
  e.preventDefault();
  void send();
});

els.input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    void send();
  }
});

els.input.addEventListener("input", () => renderComposer());

els.session.addEventListener("change", () => {
  dispatch({ type: "select", sessionId: els.session.value || null });
});

els.newChat.addEventListener("click", async () => {
  try {
    const { session } = await hubCall("chat.createSession", {});
    dispatch({
      type: "sessions",
      sessions: [...state.sessions.filter((s) => s.sessionId !== session.sessionId), session],
    });
    dispatch({ type: "select", sessionId: session.sessionId });
    els.input.focus();
  } catch (err) {
    showError(err);
  }
});

function setSettingsOpen(open: boolean): void {
  els.settings.hidden = !open;
  els.toggleSettings.setAttribute("aria-expanded", String(open));
  if (open) void settings.refresh();
}

els.toggleSettings.addEventListener("click", () => setSettingsOpen(els.settings.hidden));

const settings = initSettings(
  {
    status: byId("status-line"),
    pairing: byId("pairing"),
    profileLabel: byId<HTMLInputElement>("profileLabel"),
    saveLabel: byId<HTMLButtonElement>("saveLabel"),
    port: byId<HTMLInputElement>("port"),
    token: byId<HTMLInputElement>("token"),
    save: byId<HTMLButtonElement>("save"),
    clear: byId<HTMLButtonElement>("clear"),
    message: byId("settings-msg"),
  },
  () => connectionLabel(state.connection),
);

/* ---------------- boot ---------------- */

function applyStatus(raw: unknown): void {
  const prev = state.connection;
  dispatch({ type: "connection", status: toConnStatus(raw) });
  if (state.connection === "badToken" && prev !== "badToken") setSettingsOpen(true);
  if (state.connection === "authed" && prev !== "authed") void hydrate();
  if (!els.settings.hidden) void settings.refresh();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.status) applyStatus(changes.status.newValue);
  else if (!els.settings.hidden && (changes.token || changes.port || changes.profileLabel)) void settings.refresh();
});

connectPort();
render();
void chrome.storage.local.get("status").then(({ status }) => applyStatus(status));

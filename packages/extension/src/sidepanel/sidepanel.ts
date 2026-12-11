import {
  folderName,
  HUB_METHODS,
  type ChatMessage,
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
  groupSessions,
  initialPanelState,
  mergeTranscript,
  reduce,
  selectedSession,
  sessionOptionLabel,
  toConnStatus,
  visibleMessages,
  type Banner,
  type PanelAction,
  type PanelState,
} from "./state.js";

const SELECTED_KEY = "sidepanelSession";

/** Messages a live update re-fetches; the whole window (chat.getMessages' default) is loaded on selection. */
const LIVE_UPDATE_LIMIT = 12;

type LoadMode = "full" | "newest";

const byId = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`side panel markup is missing #${id}`);
  return el as T;
};

const els = {
  conn: byId<HTMLSpanElement>("conn"),
  session: byId<HTMLSelectElement>("session"),
  newChat: byId<HTMLButtonElement>("new-chat"),
  newMenu: byId<HTMLElement>("new-menu"),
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
    const { sessions, opencode } = await hubCall("chat.listSessions", {});
    const before = state.selectedId;
    dispatch({ type: "sessions", sessions, opencode, preferredId: preferred });
    // A changed selection already loaded its messages.
    if (state.selectedId && state.selectedId === before) void loadMessages(state.selectedId);
  } catch (err) {
    showError(err);
  }
}

const loading = new Map<string, Promise<void>>();
const reloadAgain = new Map<string, LoadMode>();

/**
 * Fetch a transcript; overlapping requests collapse into one follow-up fetch.
 * "newest" (live updates) fetches only the latest few messages and merges
 * them into what's shown — a busy session's whole window can be a megabyte
 * of OpenCode JSON — falling back to the whole window when they don't line up.
 */
async function loadMessages(sessionId: string, mode: LoadMode = "full"): Promise<void> {
  const known = state.sessions.find((s) => s.sessionId === sessionId);
  if (known && known.kind !== "opencode") return;
  if (loading.has(sessionId)) {
    if (reloadAgain.get(sessionId) !== "full") reloadAgain.set(sessionId, mode);
    return loading.get(sessionId);
  }
  const run = (async () => {
    try {
      const newest = mode === "newest" && (state.messages[sessionId]?.length ?? 0) > 0;
      const { messages } = await hubCall("chat.getMessages", newest ? { sessionId, limit: LIVE_UPDATE_LIMIT } : { sessionId });
      if (!newest) {
        dispatch({ type: "messages", sessionId, messages });
        return;
      }
      const shown = state.messages[sessionId];
      if (!shown) return; // the session left the list meanwhile
      const merged = mergeTranscript(shown, messages);
      if (merged) dispatch({ type: "messages", sessionId, messages: merged });
      else reloadAgain.set(sessionId, "full");
    } catch (err) {
      showError(err);
    } finally {
      loading.delete(sessionId);
      const again = reloadAgain.get(sessionId);
      reloadAgain.delete(sessionId);
      if (again) void loadMessages(sessionId, again);
    }
  })();
  loading.set(sessionId, run);
  return run;
}

function onSelectionChanged(): void {
  const s = selectedSession(state);
  if (s) void chrome.storage.local.set({ [SELECTED_KEY]: s.sessionId });
  if (s?.kind === "opencode") void loadMessages(s.sessionId);
  stickToBottom = true;
}

/* ---------------- pushed events ---------------- */

function handleEvent(ev: ServerEvent): void {
  switch (ev.event) {
    case "chat.sessions":
      dispatch({ type: "sessions", sessions: ev.data.sessions, opencode: ev.data.opencode });
      break;
    case "chat.delta":
      dispatch({ type: "delta", ...ev.data, at: Date.now() });
      break;
    case "chat.updated":
      if (ev.data.sessionId === state.selectedId || state.messages[ev.data.sessionId]) void loadMessages(ev.data.sessionId, "newest");
      break;
  }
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
  const dirs = state.opencode?.state === "ok" ? state.opencode.directories : [];
  els.newChat.disabled = state.connection !== "authed" || dirs.length === 0;
  els.newChat.title = dirs.length ? "New OpenCode session" : "Start OpenCode with Chromanche to create sessions here";
  if (els.newChat.disabled) els.newMenu.hidden = true;
}

let sessionsSignature = "";
function renderSessions(): void {
  const groups = groupSessions(state.sessions);
  const signature = JSON.stringify([
    state.selectedId,
    groups.map((g) => [g.label, g.sessions.map((s) => [s.sessionId, sessionOptionLabel(s, state.unseen[s.sessionId])])]),
  ]);
  if (signature === sessionsSignature) return;
  sessionsSignature = signature;

  els.session.replaceChildren();
  if (state.sessions.length === 0) {
    els.session.append(new Option(state.connection === "authed" ? "No sessions yet" : "—", ""));
    els.session.disabled = true;
    return;
  }
  els.session.disabled = false;
  for (const g of groups) {
    const group = document.createElement("optgroup");
    group.label = g.label;
    for (const s of g.sessions) {
      const opt = new Option(sessionOptionLabel(s, state.unseen[s.sessionId]), s.sessionId);
      opt.selected = s.sessionId === state.selectedId;
      group.append(opt);
    }
    els.session.append(group);
  }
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
  if (banner.action) children.push(actionButton(banner.action));
  els.banner.replaceChildren(...children);
}

function actionButton(action: NonNullable<Banner["action"]>): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "action secondary";
  btn.dataset.action = action.id;
  btn.textContent = action.label;
  btn.addEventListener("click", () => void runAction(action.id, btn));
  return btn;
}

async function runAction(id: NonNullable<Banner["action"]>["id"], btn: HTMLButtonElement): Promise<void> {
  if (id === "open-settings") {
    setSettingsOpen(true);
    return;
  }
  const sessionId = state.selectedId;
  if (!sessionId) return;
  btn.disabled = true;
  try {
    await hubCall("chat.stop", { sessionId });
  } catch (err) {
    showError(err);
  } finally {
    btn.disabled = false;
  }
}

const timeFmt = new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit" });

function messageElement(m: ChatMessage): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = `msg msg-${m.role}${m.activity ? " activity" : ""}${m.streaming ? " streaming" : ""}`;
  wrap.dataset.messageId = m.messageId;
  wrap.dataset.role = m.role;
  if (m.activity) {
    wrap.textContent = `⚙ ${m.text}`;
    return wrap;
  }
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  if (m.role === "assistant") {
    if (m.text) bubble.append(renderRichText(document, m.text));
    else {
      const thinking = document.createElement("span");
      thinking.className = "thinking";
      thinking.textContent = "Thinking…";
      bubble.append(thinking);
    }
  } else {
    const text = document.createElement("div");
    text.className = "text";
    text.textContent = m.text;
    bubble.append(text);
  }
  const meta = document.createElement("div");
  meta.className = "meta";
  meta.textContent = m.streaming ? `${timeFmt.format(m.createdAt)} · writing…` : timeFmt.format(m.createdAt);
  wrap.append(bubble, meta);
  return wrap;
}

let messagesSignature = "";
let stickToBottom = true;
function renderMessages(): void {
  const s = selectedSession(state);
  const list = s?.kind === "opencode" ? visibleMessages(state, s.sessionId) : [];
  const signature = JSON.stringify([s?.sessionId, list.map((m) => [m.messageId, m.text.length, m.streaming ?? false, m.activity ?? false])]);
  if (signature === messagesSignature) return;
  messagesSignature = signature;

  const box = els.messages;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  if (list.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent =
      s?.kind === "opencode"
        ? `No messages yet. Type below to talk to this OpenCode session in ${folderName(s.directory) ?? "its folder"}.`
        : "";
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
    ? "Pick an OpenCode session to chat"
    : s.kind !== "opencode"
      ? "Chat works with OpenCode sessions only"
      : s.state === "busy" || s.state === "retrying"
        ? "Add to the running task…"
        : "Message OpenCode…";
}

/* ---------------- interactions ---------------- */

async function send(): Promise<void> {
  const text = els.input.value.trim();
  const sessionId = state.selectedId;
  if (!text || !sessionId || !canSend(state)) return;
  els.send.disabled = true;
  try {
    const { messageId } = await hubCall("chat.sendMessage", { sessionId, text });
    els.input.value = "";
    stickToBottom = true;
    dispatch({ type: "sent", message: { messageId, sessionId, role: "user", text, createdAt: Date.now() } });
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

async function createIn(directory: string): Promise<void> {
  els.newMenu.hidden = true;
  try {
    const { session } = await hubCall("chat.createSession", { directory });
    if (state.opencode) {
      dispatch({
        type: "sessions",
        sessions: [session, ...state.sessions.filter((s) => s.sessionId !== session.sessionId)],
        opencode: state.opencode,
      });
    }
    dispatch({ type: "select", sessionId: session.sessionId });
    els.input.focus();
  } catch (err) {
    showError(err);
  }
}

els.newChat.addEventListener("click", () => {
  const dirs = state.opencode?.directories ?? [];
  if (dirs.length === 1) {
    void createIn(dirs[0]!);
    return;
  }
  if (!els.newMenu.hidden) {
    els.newMenu.hidden = true;
    return;
  }
  const title = document.createElement("p");
  title.className = "menu-title";
  title.textContent = "New OpenCode session in…";
  const items = dirs.map((dir) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "menu-item";
    b.textContent = folderName(dir) ?? dir;
    b.title = dir;
    b.addEventListener("click", () => void createIn(dir));
    return b;
  });
  els.newMenu.replaceChildren(title, ...items);
  els.newMenu.hidden = false;
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") els.newMenu.hidden = true;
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

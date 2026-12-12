import {
  folderName,
  HUB_METHODS,
  type ChatForm,
  type ChatFormField,
  type ChatMessage,
  type ChatModel,
  type ChatPart,
  type ChatPermission,
  type ChatPermissionDecision,
  type ChatProvider,
  type HubMethodName,
  type HubMethodParams,
  type HubMethodResult,
  type ServerEvent,
} from "@chromanche/shared";
import { buildAnswer, initialDraft, isVisible, OTHER, type FormDraft } from "./forms.js";
import { HUB_CALL_MESSAGE, PANEL_PORT_NAME, type HubCallResponse, type PanelPush } from "./messages.js";
import { renderRichText } from "./richtext.js";
import { initSettings } from "./settings.js";
import {
  bannerFor,
  canSend,
  connectionLabel,
  filterModels,
  groupSessions,
  hasFeature,
  initialPanelState,
  mergeTranscript,
  modelLabel,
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
  interaction: byId<HTMLElement>("interaction"),
  modelMenu: byId<HTMLElement>("model-menu"),
  modelSearch: byId<HTMLInputElement>("model-search"),
  modelList: byId<HTMLElement>("model-list"),
  toast: byId<HTMLElement>("toast"),
  composer: byId<HTMLFormElement>("composer"),
  model: byId<HTMLButtonElement>("model"),
  variant: byId<HTMLSelectElement>("variant"),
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

/* ---------------- small DOM helpers ---------------- */

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(label: string, className = ""): HTMLButtonElement {
  const b = el("button", className, label);
  b.type = "button";
  return b;
}

/* ---------------- hub calls (through the service worker) ---------------- */

async function hubCall<M extends HubMethodName>(method: M, params: HubMethodParams<M>): Promise<HubMethodResult<M>> {
  const resp = (await chrome.runtime.sendMessage({ type: HUB_CALL_MESSAGE, method, params })) as HubCallResponse | undefined;
  if (!resp) throw new Error("The Chromanche background worker didn't answer — try reopening the side panel.");
  if (!resp.ok) throw Object.assign(new Error(resp.error), { code: resp.code });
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

/** What this hub can do. A hub older than chat.hubInfo only does plain chat. */
async function loadFeatures(): Promise<void> {
  try {
    const { features } = await hubCall("chat.hubInfo", {});
    dispatch({ type: "features", features });
  } catch {
    dispatch({ type: "features", features: [] });
  }
}

async function hydrate(): Promise<void> {
  if (state.connection !== "authed") return;
  try {
    await loadFeatures();
    const stored = await chrome.storage.local.get(SELECTED_KEY);
    const preferred = typeof stored[SELECTED_KEY] === "string" ? (stored[SELECTED_KEY] as string) : null;
    const { sessions, opencode } = await hubCall("chat.listSessions", {});
    const before = state.selectedId;
    dispatch({ type: "sessions", sessions, opencode, preferredId: preferred });
    // A changed selection already loaded its messages.
    if (state.selectedId && state.selectedId === before) {
      void loadMessages(state.selectedId);
      void loadDetails(state.selectedId);
    }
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
      const detail = hasFeature(state, "details");
      const { messages } = await hubCall(
        "chat.getMessages",
        newest ? { sessionId, limit: LIVE_UPDATE_LIMIT, ...(detail ? { detail } : {}) } : { sessionId, ...(detail ? { detail } : {}) },
      );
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

const detailsLoading = new Set<string>();
const detailsAgain = new Set<string>();

/** The session's model and what it's waiting for the user on. */
async function loadDetails(sessionId: string): Promise<void> {
  const known = state.sessions.find((s) => s.sessionId === sessionId);
  if (!known || known.kind !== "opencode" || !hasFeature(state, "questions")) return;
  if (detailsLoading.has(sessionId)) {
    detailsAgain.add(sessionId);
    return;
  }
  detailsLoading.add(sessionId);
  try {
    const details = await hubCall("chat.getSession", { sessionId });
    dispatch({ type: "details", sessionId, details });
    if (hasFeature(state, "models")) void loadCatalog(sessionId);
  } catch (err) {
    showError(err);
  } finally {
    detailsLoading.delete(sessionId);
    if (detailsAgain.delete(sessionId)) void loadDetails(sessionId);
  }
}

function onSelectionChanged(): void {
  const s = selectedSession(state);
  if (s) void chrome.storage.local.set({ [SELECTED_KEY]: s.sessionId });
  if (s?.kind === "opencode") {
    void loadMessages(s.sessionId);
    void loadDetails(s.sessionId);
  }
  closeModelMenu();
  followBottom = true;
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
    case "chat.reasoning":
      dispatch({ type: "reasoning", ...ev.data, at: Date.now() });
      break;
    case "chat.updated":
      if (ev.data.sessionId === state.selectedId || state.messages[ev.data.sessionId]) void loadMessages(ev.data.sessionId, "newest");
      break;
    case "chat.session":
      if (ev.data.sessionId === state.selectedId || state.details[ev.data.sessionId]) void loadDetails(ev.data.sessionId);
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
  renderInteraction();
  renderModel();
  renderComposer();
  // After everything above changed sizes (a banner or a question card shrinks the transcript).
  if (followBottom) els.messages.scrollTop = els.messages.scrollHeight;
}

/**
 * Keep the newest messages in view unless the user scrolled up to read.
 * Tracked from scrolling, not measured while drawing: a banner appearing
 * shrinks the transcript without the user moving.
 */
let followBottom = true;
els.messages.addEventListener("scroll", () => {
  const box = els.messages;
  followBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
});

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
  const children: HTMLElement[] = [el("p", undefined, banner.text)];
  if (banner.action) children.push(actionButton(banner.action));
  els.banner.replaceChildren(...children);
}

function actionButton(action: NonNullable<Banner["action"]>): HTMLButtonElement {
  const btn = button(action.label, "action secondary");
  btn.dataset.action = action.id;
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

/** Expanded reasoning / tool rows, so redrawing the transcript keeps them open. */
const openParts = new Set<string>();

function collapsible(key: string, className: string, summary: Node[], body: Node[]): HTMLDetailsElement {
  const d = el("details", className);
  d.open = openParts.has(key);
  const s = el("summary");
  s.append(...summary);
  const b = el("div", "part-body");
  b.append(...body);
  d.append(s, b);
  d.addEventListener("toggle", () => {
    if (d.open) openParts.add(key);
    else openParts.delete(key);
  });
  return d;
}

const TOOL_GLYPH: Record<Extract<ChatPart, { type: "tool" }>["status"], string> = {
  pending: "…",
  running: "◌",
  completed: "✓",
  error: "✗",
};

function partElement(m: ChatMessage, p: ChatPart, i: number): HTMLElement | null {
  const key = `${m.messageId}:${i}`;
  switch (p.type) {
    case "text": {
      if (!p.text.trim()) return null;
      const bubble = el("div", "bubble");
      bubble.append(renderRichText(document, p.text));
      return bubble;
    }
    case "reasoning": {
      const preview = p.text.replace(/\s+/g, " ").trim();
      if (!preview && !p.streaming) return null;
      const body: Node[] = [el("div", "reasoning-text", p.text)];
      if (p.truncated) body.push(el("p", "hint", "Cut short here — the rest is in OpenCode."));
      return collapsible(key, `part reasoning${p.streaming ? " live" : ""}`, [el("span", "part-label", p.streaming ? "Thinking…" : "Thought"), el("span", "preview", preview)], body);
    }
    case "tool": {
      const summary: Node[] = [el("span", "tool-status", TOOL_GLYPH[p.status]), el("span", "tool-name", p.name)];
      if (p.title) summary.push(el("span", "tool-title", p.title));
      const body: Node[] = [];
      if (p.input) body.push(el("p", "part-section", "Input"), el("pre", "part-pre", p.input));
      if (p.output) body.push(el("p", "part-section", "Output"), el("pre", "part-pre", p.output));
      if (p.error) body.push(el("p", "part-error", p.error));
      if (p.truncated) body.push(el("p", "hint", "Cut short here — the whole call is in OpenCode."));
      if (!body.length) body.push(el("p", "hint", p.status === "running" || p.status === "pending" ? "Running…" : "Nothing to show."));
      const row = collapsible(key, `part tool`, summary, body);
      row.dataset.status = p.status;
      return row;
    }
    case "error":
      return el("div", "part part-error", `⚠ ${p.message}`);
  }
}

function messageElement(m: ChatMessage): HTMLElement {
  if (m.role === "notice") {
    const n = el("div", "notice", m.text);
    n.dataset.tone = m.tone ?? "info";
    n.dataset.messageId = m.messageId;
    return n;
  }
  const wrap = el("div", `msg msg-${m.role}${m.activity ? " activity" : ""}${m.streaming ? " streaming" : ""}`);
  wrap.dataset.messageId = m.messageId;
  wrap.dataset.role = m.role;
  if (m.role === "assistant" && m.parts) {
    wrap.classList.add("steps");
    wrap.classList.remove("activity");
    const items = m.parts.map((p, i) => partElement(m, p, i)).filter((x): x is HTMLElement => x !== null);
    if (items.length === 0) {
      const bubble = el("div", "bubble");
      bubble.append(el("span", "thinking", "Thinking…"));
      items.push(bubble);
    }
    wrap.append(...items);
    if (m.streaming) Array.from(wrap.querySelectorAll(".bubble")).at(-1)?.classList.add("live");
    // Tool-only steps stay compact, as in the TUI: no timestamp under each.
    if (m.streaming || items.some((x) => x.classList.contains("bubble"))) {
      wrap.append(el("div", "meta", m.streaming ? `${timeFmt.format(m.createdAt)} · writing…` : timeFmt.format(m.createdAt)));
    }
    return wrap;
  }
  if (m.activity) {
    wrap.textContent = `⚙ ${m.text}`;
    return wrap;
  }
  const bubble = el("div", "bubble");
  if (m.role === "assistant") {
    if (m.text) bubble.append(renderRichText(document, m.text));
    else bubble.append(el("span", "thinking", "Thinking…"));
  } else {
    bubble.append(el("div", "text", m.text));
  }
  wrap.append(bubble, el("div", "meta", m.streaming ? `${timeFmt.format(m.createdAt)} · writing…` : timeFmt.format(m.createdAt)));
  return wrap;
}

function partsSignature(m: ChatMessage): string {
  return (m.parts ?? [])
    .map((p) => {
      switch (p.type) {
        case "tool":
          return `t${p.status}${p.title?.length ?? 0}:${p.input?.length ?? 0}:${p.output?.length ?? 0}${p.error ? "!" : ""}`;
        case "error":
          return `e${p.message.length}`;
        default:
          return `${p.type[0]}${p.text.length}${p.type === "reasoning" && p.streaming ? "~" : ""}`;
      }
    })
    .join(",");
}

let messagesSignature = "";
function renderMessages(): void {
  const s = selectedSession(state);
  const list = s?.kind === "opencode" ? visibleMessages(state, s.sessionId) : [];
  const signature = JSON.stringify([
    s?.sessionId,
    list.map((m) => [m.messageId, m.role, m.text.length, m.streaming ?? false, m.activity ?? false, partsSignature(m)]),
  ]);
  if (signature === messagesSignature) return;
  messagesSignature = signature;

  const box = els.messages;
  if (list.length === 0) {
    const empty = el(
      "p",
      "empty",
      s?.kind === "opencode" ? `No messages yet. Type below to talk to this OpenCode session in ${folderName(s.directory) ?? "its folder"}.` : "",
    );
    box.replaceChildren(empty);
    return;
  }
  box.replaceChildren(...list.map(messageElement));
}

/* ---------------- questions and permission requests ---------------- */

/** What the user has filled in so far, per question (kept while the card is redrawn). */
const drafts = new Map<string, FormDraft>();

function choice(
  type: "radio" | "checkbox",
  name: string,
  label: string,
  description: string | undefined,
  checked: boolean,
  onChange: (checked: boolean) => void,
): HTMLLabelElement {
  const row = el("label", "choice");
  const input = el("input");
  input.type = type;
  input.name = name;
  input.checked = checked;
  input.addEventListener("change", () => onChange(input.checked));
  const text = el("span", "choice-text");
  text.append(el("span", "choice-label", label));
  if (description) text.append(el("span", "choice-desc", description));
  row.append(input, text);
  return row;
}

function fieldElement(form: ChatForm, f: ChatFormField, draft: FormDraft, changed: () => void): HTMLElement {
  const box = el("div", "field");
  box.dataset.key = f.key;
  if (f.title) box.append(el("p", "field-title", f.title));
  if (f.description) box.append(el("p", "field-desc", f.description));
  const name = `${form.formId}:${f.key}`;
  switch (f.type) {
    case "string":
      if (f.options?.length) {
        for (const o of f.options) {
          box.append(choice("radio", name, o.label, o.description, draft.values[f.key] === o.value, (on) => {
            if (on) draft.values[f.key] = o.value;
            changed();
          }));
        }
        if (f.custom) {
          const other = choice("radio", name, "Other", undefined, draft.values[f.key] === OTHER, (on) => {
            if (on) draft.values[f.key] = OTHER;
            changed();
          });
          const text = el("input", "other-text");
          text.type = "text";
          text.placeholder = "Type your own answer";
          text.value = draft.custom[f.key] ?? "";
          text.addEventListener("input", () => {
            draft.custom[f.key] = text.value;
            draft.values[f.key] = OTHER;
            (other.querySelector("input") as HTMLInputElement).checked = true;
            changed();
          });
          box.append(other, text);
        }
      } else {
        const text = el("textarea", "field-text");
        text.rows = 2;
        text.placeholder = f.placeholder ?? "Your answer";
        text.value = typeof draft.values[f.key] === "string" ? (draft.values[f.key] as string) : "";
        text.addEventListener("input", () => {
          draft.values[f.key] = text.value;
          changed();
        });
        box.append(text);
      }
      break;
    case "multiselect": {
      const selected = () => (Array.isArray(draft.values[f.key]) ? (draft.values[f.key] as string[]) : []);
      for (const o of f.options ?? []) {
        box.append(choice("checkbox", name, o.label, o.description, selected().includes(o.value), (on) => {
          const rest = selected().filter((v) => v !== o.value);
          draft.values[f.key] = on ? [...rest, o.value] : rest;
          changed();
        }));
      }
      if (f.custom) {
        const text = el("input", "other-text");
        text.type = "text";
        text.placeholder = "Other (type your own)";
        text.value = draft.custom[f.key] ?? "";
        text.addEventListener("input", () => {
          draft.custom[f.key] = text.value;
          changed();
        });
        box.append(text);
      }
      break;
    }
    case "boolean":
      for (const [label, value] of [["Yes", true], ["No", false]] as const) {
        box.append(choice("radio", name, label, undefined, draft.values[f.key] === value, (on) => {
          if (on) draft.values[f.key] = value;
          changed();
        }));
      }
      break;
    case "number":
    case "integer": {
      const input = el("input", "field-number");
      input.type = "number";
      if (f.minimum !== undefined) input.min = String(f.minimum);
      if (f.maximum !== undefined) input.max = String(f.maximum);
      input.step = f.type === "integer" ? "1" : "any";
      input.placeholder = f.placeholder ?? "";
      input.value = typeof draft.values[f.key] === "string" ? (draft.values[f.key] as string) : "";
      input.addEventListener("input", () => {
        draft.values[f.key] = input.value;
        changed();
      });
      box.append(input);
      break;
    }
    case "external": {
      if (f.url) {
        const link = el("a", "external-link", "Open it");
        link.href = f.url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        box.append(link);
      }
      box.append(el("p", "hint", "Finish this step on that page; OpenCode picks it up from there."));
      break;
    }
  }
  const error = el("p", "field-error");
  error.hidden = true;
  box.append(error);
  return box;
}

function questionCard(sessionId: string, form: ChatForm): HTMLElement {
  const draft = drafts.get(form.formId) ?? initialDraft(form);
  drafts.set(form.formId, draft);
  const card = el("div", "card question");
  card.dataset.formId = form.formId;
  card.append(el("p", "card-title", form.title || "OpenCode has a question"));
  const boxes = new Map<string, HTMLElement>();
  const refresh = () => {
    for (const f of form.fields) {
      const box = boxes.get(f.key);
      if (box) box.hidden = !isVisible(form, f, draft);
    }
  };
  for (const f of form.fields) {
    if (f.hidden) continue;
    const box = fieldElement(form, f, draft, refresh);
    boxes.set(f.key, box);
    card.append(box);
  }
  refresh();
  const send = button("Send answer", "answer");
  const dismiss = button("Dismiss", "secondary dismiss");
  send.addEventListener("click", async () => {
    const { answer, errors } = buildAnswer(form, draft);
    for (const [key, box] of boxes) {
      const err = box.querySelector<HTMLElement>(".field-error");
      if (!err) continue;
      err.textContent = errors[key] ?? "";
      err.hidden = !errors[key];
    }
    if (Object.keys(errors).length) return;
    send.disabled = dismiss.disabled = true;
    try {
      await hubCall("chat.replyForm", { sessionId, formId: form.formId, answer });
      drafts.delete(form.formId);
      void loadDetails(sessionId);
    } catch (err) {
      showError(err);
      send.disabled = dismiss.disabled = false;
    }
  });
  dismiss.addEventListener("click", async () => {
    send.disabled = dismiss.disabled = true;
    try {
      await hubCall("chat.cancelForm", { sessionId, formId: form.formId });
      drafts.delete(form.formId);
      void loadDetails(sessionId);
    } catch (err) {
      showError(err);
      send.disabled = dismiss.disabled = false;
    }
  });
  const row = el("div", "row");
  row.append(send, dismiss);
  card.append(row);
  return card;
}

const DECISIONS: Array<[ChatPermissionDecision, string, string]> = [
  ["once", "Allow once", ""],
  ["always", "Always allow", "secondary"],
  ["reject", "Reject", "secondary"],
];

function permissionCard(sessionId: string, p: ChatPermission): HTMLElement {
  const card = el("div", "card permission");
  card.dataset.requestId = p.requestId;
  const title = el("p", "card-title", "OpenCode asks permission to use ");
  title.append(el("code", undefined, p.action));
  card.append(title);
  if (p.resources.length) {
    const list = el("ul", "resources");
    for (const r of p.resources) {
      const li = el("li");
      li.append(el("code", undefined, r));
      list.append(li);
    }
    card.append(list);
  }
  if (p.message) card.append(el("p", "field-desc", p.message));
  const row = el("div", "row");
  const buttons = DECISIONS.map(([decision, label, cls]) => {
    const b = button(label, cls);
    b.dataset.decision = decision;
    b.addEventListener("click", async () => {
      for (const x of buttons) x.disabled = true;
      try {
        await hubCall("chat.replyPermission", { sessionId, requestId: p.requestId, decision });
        void loadDetails(sessionId);
      } catch (err) {
        showError(err);
        for (const x of buttons) x.disabled = false;
      }
    });
    return b;
  });
  row.append(...buttons);
  card.append(row);
  return card;
}

let interactionSignature = "";
function renderInteraction(): void {
  const s = selectedSession(state);
  const d = s?.kind === "opencode" ? state.details[s.sessionId] : undefined;
  const forms = d?.forms ?? [];
  const permissions = d?.permissions ?? [];
  const signature = JSON.stringify([s?.sessionId, forms, permissions]);
  if (signature === interactionSignature) return;
  interactionSignature = signature;
  for (const id of [...drafts.keys()]) if (!forms.some((f) => f.formId === id)) drafts.delete(id);
  if (!s || (!forms.length && !permissions.length)) {
    els.interaction.hidden = true;
    els.interaction.replaceChildren();
    return;
  }
  els.interaction.replaceChildren(...permissions.map((p) => permissionCard(s.sessionId, p)), ...forms.map((f) => questionCard(s.sessionId, f)));
  els.interaction.hidden = false;
}

/* ---------------- model picker ---------------- */

type Catalog = { models: ChatModel[]; providers: ChatProvider[] };
/** Per folder: its models, once loaded. */
const catalogs = new Map<string, Catalog>();
const catalogLoads = new Map<string, Promise<void>>();

function catalogFor(sessionId: string | null): Catalog | undefined {
  const s = state.sessions.find((x) => x.sessionId === sessionId);
  return s?.directory ? catalogs.get(s.directory) : undefined;
}

function loadCatalog(sessionId: string): Promise<void> {
  const s = state.sessions.find((x) => x.sessionId === sessionId);
  const dir = s?.directory;
  if (!dir || catalogs.has(dir)) return Promise.resolve();
  const running = catalogLoads.get(dir);
  if (running) return running;
  const load = (async () => {
    try {
      const catalog = await hubCall("chat.listModels", { sessionId });
      catalogs.set(dir, catalog);
      renderModel();
      if (!els.modelMenu.hidden) renderModelList();
    } catch (err) {
      showError(err);
    } finally {
      catalogLoads.delete(dir);
    }
  })();
  catalogLoads.set(dir, load);
  return load;
}

let modelSignature = "";
function renderModel(): void {
  const s = selectedSession(state);
  const show = s?.kind === "opencode" && hasFeature(state, "models");
  if (!show) {
    els.model.hidden = true;
    els.variant.hidden = true;
    modelSignature = "";
    closeModelMenu();
    return;
  }
  const d = state.details[s.sessionId];
  const current = d?.model;
  const model = current && catalogFor(s.sessionId)?.models.find((m) => m.providerId === current.providerId && m.modelId === current.modelId);
  const variants = model?.variants ?? [];
  const signature = JSON.stringify([s.sessionId, current, d?.modelName, variants]);
  if (signature === modelSignature) return;
  modelSignature = signature;
  els.model.hidden = false;
  // With the variant picker shown, the chip names the model only.
  els.model.textContent = variants.length ? (d?.modelName ?? current?.modelId ?? "Model") : modelLabel(d);
  els.model.title = current ? `Model: ${current.providerId}/${current.modelId} — click to switch` : "Switch model";
  els.variant.hidden = variants.length === 0;
  if (variants.length) {
    els.variant.replaceChildren(new Option("default effort", ""), ...variants.map((v) => new Option(v, v)));
    els.variant.value = current?.variant && variants.includes(current.variant) ? current.variant : "";
  }
}

function closeModelMenu(): void {
  els.modelMenu.hidden = true;
  els.model.setAttribute("aria-expanded", "false");
}

function openModelMenu(): void {
  const s = selectedSession(state);
  if (!s || s.kind !== "opencode") return;
  els.newMenu.hidden = true;
  els.modelMenu.hidden = false;
  els.model.setAttribute("aria-expanded", "true");
  els.modelSearch.value = "";
  renderModelList();
  els.modelSearch.focus();
  void loadCatalog(s.sessionId);
}

let firstMatch: ChatModel | undefined;
function renderModelList(): void {
  const s = selectedSession(state);
  const catalog = catalogFor(s?.sessionId ?? null);
  firstMatch = undefined;
  if (!s || !catalog) {
    els.modelList.replaceChildren(el("p", "hint", "Loading models…"));
    return;
  }
  const current = state.details[s.sessionId]?.model;
  const { groups, more } = filterModels(catalog.models, catalog.providers, els.modelSearch.value);
  const children: HTMLElement[] = [];
  for (const g of groups) {
    children.push(el("p", "model-group", g.provider));
    for (const m of g.models) {
      firstMatch ??= m;
      const item = button("", "model-item");
      item.setAttribute("role", "option");
      const isCurrent = current?.providerId === m.providerId && current.modelId === m.modelId;
      item.setAttribute("aria-selected", String(isCurrent));
      item.dataset.modelId = m.modelId;
      item.dataset.providerId = m.providerId;
      item.append(el("span", "model-name", m.name), el("span", "model-id", m.modelId));
      item.addEventListener("click", () => void chooseModel(m));
      children.push(item);
    }
  }
  if (!groups.length) children.push(el("p", "hint", "No model matches."));
  if (more) children.push(el("p", "hint", `…and ${more} more — type to narrow it down.`));
  els.modelList.replaceChildren(...children);
}

async function setModel(sessionId: string, model: ChatModel, variant: string | undefined): Promise<void> {
  const before = state.details[sessionId];
  const ref = { providerId: model.providerId, modelId: model.modelId, ...(variant ? { variant } : {}) };
  // Show it right away; chat.session brings OpenCode's view of it.
  dispatch({ type: "details", sessionId, details: { forms: [], permissions: [], ...before, model: ref, modelName: model.name } });
  try {
    await hubCall("chat.setModel", { sessionId, model: ref });
  } catch (err) {
    showError(err);
    if (before) dispatch({ type: "details", sessionId, details: before });
  }
  void loadDetails(sessionId);
}

async function chooseModel(m: ChatModel): Promise<void> {
  const s = selectedSession(state);
  closeModelMenu();
  if (!s) return;
  const variant = state.details[s.sessionId]?.model?.variant;
  await setModel(s.sessionId, m, variant && m.variants.includes(variant) ? variant : undefined);
}

els.model.addEventListener("click", () => (els.modelMenu.hidden ? openModelMenu() : closeModelMenu()));
els.modelSearch.addEventListener("input", () => renderModelList());
els.modelSearch.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    if (firstMatch) void chooseModel(firstMatch);
  }
});
els.variant.addEventListener("change", () => {
  const s = selectedSession(state);
  if (!s) return;
  const current = state.details[s.sessionId]?.model;
  const model = current && catalogFor(s.sessionId)?.models.find((m) => m.providerId === current.providerId && m.modelId === current.modelId);
  if (model) void setModel(s.sessionId, model, els.variant.value || undefined);
});

/* ---------------- composer ---------------- */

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
    followBottom = true;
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
  closeModelMenu();
  const items = dirs.map((dir) => {
    const b = button(folderName(dir) ?? dir, "menu-item");
    b.title = dir;
    b.addEventListener("click", () => void createIn(dir));
    return b;
  });
  els.newMenu.replaceChildren(el("p", "menu-title", "New OpenCode session in…"), ...items);
  els.newMenu.hidden = false;
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    els.newMenu.hidden = true;
    closeModelMenu();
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

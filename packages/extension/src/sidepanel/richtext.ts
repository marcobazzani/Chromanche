/**
 * The small Markdown subset agents' replies use most: fenced code blocks,
 * `inline code` and **bold**. Everything else stays literal text.
 *
 * Parsing is pure (testable in node); rendering only ever creates elements
 * and text nodes — never innerHTML — so agent output (which may echo page
 * content) can't inject markup or links into the panel.
 */

export type Inline = { type: "text" | "code" | "bold"; text: string };
export type Block = { type: "code"; lang: string; text: string } | { type: "text"; inlines: Inline[] };

const FENCE_RE = /```([^\n`]*)\n?([\s\S]*?)(?:```|$)/g;
const INLINE_RE = /`([^`\n]+)`|\*\*([^*\n](?:[^*\n]|\*(?!\*))*?)\*\*/g;

export function parseInlines(text: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE_RE)) {
    const start = m.index ?? 0;
    if (start > last) out.push({ type: "text", text: text.slice(last, start) });
    if (m[1] !== undefined) out.push({ type: "code", text: m[1] });
    else out.push({ type: "bold", text: m[2] ?? "" });
    last = start + m[0].length;
  }
  if (last < text.length) out.push({ type: "text", text: text.slice(last) });
  return out;
}

export function parseRichText(text: string): Block[] {
  const blocks: Block[] = [];
  let last = 0;
  for (const m of text.matchAll(FENCE_RE)) {
    const start = m.index ?? 0;
    if (start > last) pushText(blocks, text.slice(last, start));
    blocks.push({ type: "code", lang: (m[1] ?? "").trim(), text: (m[2] ?? "").replace(/\n$/, "") });
    last = start + m[0].length;
  }
  if (last < text.length) pushText(blocks, text.slice(last));
  return blocks;
}

function pushText(blocks: Block[], segment: string): void {
  const trimmed = segment.replace(/^\n+|\n+$/g, "");
  if (trimmed) blocks.push({ type: "text", inlines: parseInlines(trimmed) });
}

export function renderRichText(doc: Document, text: string): DocumentFragment {
  const frag = doc.createDocumentFragment();
  for (const block of parseRichText(text)) {
    if (block.type === "code") {
      const pre = doc.createElement("pre");
      const code = doc.createElement("code");
      if (block.lang) code.dataset.lang = block.lang;
      code.textContent = block.text;
      pre.appendChild(code);
      frag.appendChild(pre);
      continue;
    }
    const p = doc.createElement("div");
    p.className = "text";
    for (const inline of block.inlines) {
      if (inline.type === "text") {
        p.appendChild(doc.createTextNode(inline.text));
      } else {
        const el = doc.createElement(inline.type === "code" ? "code" : "strong");
        el.textContent = inline.text;
        p.appendChild(el);
      }
    }
    frag.appendChild(p);
  }
  return frag;
}

import type { ChatForm, ChatFormField, ChatFormValue } from "@chromanche/shared";

/**
 * The answer the user is putting together for one of OpenCode's questions
 * (a form): pure, so it's testable without a DOM.
 *
 *  - string with options: pick one (or "Other" and type, when `custom`)
 *  - multiselect: pick several (plus a typed one, when `custom`)
 *  - string without options: type
 *  - boolean: yes / no · number, integer: type a number
 *  - external: done on a web page; nothing to answer here
 *  - hidden: never shown; its default goes into the answer
 */

/** The "Other — type your own" choice of a field with options. */
export const OTHER = "\u0000other";

export interface FormDraft {
  /** key → chosen value (an option, OTHER, typed text, true/false, or the typed number as text). */
  values: Record<string, string | string[] | boolean | undefined>;
  /** key → the "Other" text. */
  custom: Record<string, string>;
}

export function initialDraft(form: ChatForm): FormDraft {
  const draft: FormDraft = { values: {}, custom: {} };
  for (const f of form.fields) {
    const d = f.default;
    if (d === undefined) continue;
    if (f.type === "multiselect") {
      const list = Array.isArray(d) ? d : [String(d)];
      const known = new Set((f.options ?? []).map((o) => o.value));
      draft.values[f.key] = list.filter((v) => known.has(v));
      const extra = list.filter((v) => !known.has(v));
      if (extra.length && f.custom) draft.custom[f.key] = extra.join(", ");
    } else if (f.type === "boolean") {
      draft.values[f.key] = d === true;
    } else if (f.type === "string" && f.options?.length && typeof d === "string" && !f.options.some((o) => o.value === d)) {
      if (f.custom) {
        draft.values[f.key] = OTHER;
        draft.custom[f.key] = d;
      }
    } else if (typeof d !== "object") {
      draft.values[f.key] = String(d);
    }
  }
  return draft;
}

/** What the field contributes to the answer right now, or undefined when it's empty. */
export function fieldValue(field: ChatFormField, draft: FormDraft): ChatFormValue | undefined {
  const v = draft.values[field.key];
  const custom = draft.custom[field.key]?.trim() ?? "";
  switch (field.type) {
    case "string":
      if (v === OTHER) return custom || undefined;
      return typeof v === "string" && v.trim() ? v : undefined;
    case "multiselect": {
      const list = Array.isArray(v) ? [...v] : [];
      if (field.custom && custom) list.push(custom);
      return list.length ? list : undefined;
    }
    case "boolean":
      return typeof v === "boolean" ? v : undefined;
    case "number":
    case "integer": {
      if (typeof v !== "string" || !v.trim()) return undefined;
      const n = Number(v);
      return Number.isFinite(n) ? n : undefined;
    }
    case "external":
      return undefined;
  }
}

function matches(actual: ChatFormValue | undefined, op: "eq" | "neq", value: string | number | boolean): boolean {
  const equal = Array.isArray(actual) ? actual.includes(String(value)) : actual === value;
  return op === "eq" ? equal : !equal;
}

/** Shown: not hidden, and every `when` condition holds for the answers so far. */
export function isVisible(form: ChatForm, field: ChatFormField, draft: FormDraft): boolean {
  if (field.hidden) return false;
  return (field.when ?? []).every((w) => {
    const other = form.fields.find((f) => f.key === w.key);
    return matches(other ? (other.hidden ? other.default : fieldValue(other, draft)) : undefined, w.op, w.value);
  });
}

/** The answer to send, or the problems that stop it (key → message). */
export function buildAnswer(form: ChatForm, draft: FormDraft): { answer: Record<string, ChatFormValue>; errors: Record<string, string> } {
  const answer: Record<string, ChatFormValue> = {};
  const errors: Record<string, string> = {};
  for (const f of form.fields) {
    if (f.hidden) {
      if (f.default !== undefined) answer[f.key] = f.default;
      continue;
    }
    if (!isVisible(form, f, draft) || f.type === "external") continue;
    const raw = draft.values[f.key];
    const value = fieldValue(f, draft);
    if (value === undefined) {
      if ((f.type === "number" || f.type === "integer") && typeof raw === "string" && raw.trim()) errors[f.key] = "Enter a number.";
      else if (f.type === "string" && raw === OTHER) errors[f.key] = "Type your answer.";
      else if (f.required) errors[f.key] = "Required.";
      continue;
    }
    if (typeof value === "number") {
      if (f.type === "integer" && !Number.isInteger(value)) errors[f.key] = "Enter a whole number.";
      else if (f.minimum !== undefined && value < f.minimum) errors[f.key] = `At least ${f.minimum}.`;
      else if (f.maximum !== undefined && value > f.maximum) errors[f.key] = `At most ${f.maximum}.`;
    }
    if (Array.isArray(value)) {
      if (f.minItems !== undefined && value.length < f.minItems) errors[f.key] = `Pick at least ${f.minItems}.`;
      else if (f.maxItems !== undefined && value.length > f.maxItems) errors[f.key] = `Pick at most ${f.maxItems}.`;
    }
    if (!errors[f.key]) answer[f.key] = value;
  }
  return { answer, errors };
}

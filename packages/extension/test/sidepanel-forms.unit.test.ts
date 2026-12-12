import { describe, expect, it } from "vitest";
import type { ChatForm } from "@chromanche/shared";
import { buildAnswer, fieldValue, initialDraft, isVisible, OTHER } from "../src/sidepanel/forms.js";

/** Shaped like what OpenCode's question tool asks. */
const form: ChatForm = {
  formId: "frm_1",
  title: "Release",
  fields: [
    {
      key: "target",
      type: "string",
      title: "Where should I push?",
      required: true,
      custom: true,
      options: [
        { value: "main", label: "Push to main", description: "CI publishes dev-latest" },
        { value: "develop", label: "Create develop" },
      ],
    },
    { key: "steps", type: "multiselect", title: "Also…", options: [{ value: "tag", label: "Tag it" }, { value: "notes", label: "Write notes" }], custom: true, maxItems: 2 },
    { key: "confirm", type: "boolean", title: "Sure?", required: true, when: [{ key: "target", op: "eq", value: "main" }] },
    { key: "count", type: "integer", title: "How many?", minimum: 1, maximum: 3 },
    { key: "note", type: "string", title: "Anything else?" },
    { key: "login", type: "external", url: "https://example.com", required: true },
    { key: "mode", type: "string", hidden: true, default: "auto" },
  ],
};

describe("question forms", () => {
  it("starts from the defaults, including a typed default and multiselect extras as 'Other'", () => {
    const f: ChatForm = {
      formId: "f",
      title: "",
      fields: [
        { key: "a", type: "string", custom: true, options: [{ value: "x", label: "X" }], default: "typed" },
        { key: "b", type: "multiselect", custom: true, options: [{ value: "x", label: "X" }], default: ["x", "own"] },
        { key: "c", type: "boolean", default: false },
        { key: "d", type: "number", default: 2.5 },
      ],
    };
    const draft = initialDraft(f);
    expect(draft).toEqual({ values: { a: OTHER, b: ["x"], c: false, d: "2.5" }, custom: { a: "typed", b: "own" } });
    expect(f.fields.map((x) => fieldValue(x, draft))).toEqual(["typed", ["x", "own"], false, 2.5]);
  });

  it("shows conditional fields only while their condition holds", () => {
    const draft = initialDraft(form);
    const confirm = form.fields[2]!;
    expect(isVisible(form, confirm, draft)).toBe(false);
    draft.values.target = "main";
    expect(isVisible(form, confirm, draft)).toBe(true);
    draft.values.target = "develop";
    expect(isVisible(form, confirm, draft)).toBe(false);
    expect(isVisible(form, form.fields[6]!, draft)).toBe(false); // hidden
  });

  it("builds the answer: chosen options, typed 'Other', numbers, and hidden defaults", () => {
    const draft = initialDraft(form);
    draft.values.target = OTHER;
    draft.custom.target = "  a release branch  ";
    draft.values.steps = ["tag"];
    draft.custom.steps = "bump";
    draft.values.count = "2";
    expect(buildAnswer(form, draft)).toEqual({
      answer: { target: "a release branch", steps: ["tag", "bump"], count: 2, mode: "auto" },
      errors: {},
    });
  });

  it("reports what's missing or out of range, and sends nothing for those fields", () => {
    const draft = initialDraft(form);
    expect(buildAnswer(form, draft).errors).toEqual({ target: "Required." });
    draft.values.target = OTHER;
    expect(buildAnswer(form, draft).errors).toEqual({ target: "Type your answer." });
    draft.values.target = "main";
    draft.values.count = "7";
    draft.values.steps = ["tag", "notes"];
    draft.custom.steps = "more";
    const { answer, errors } = buildAnswer(form, draft);
    expect(errors).toEqual({ confirm: "Required.", count: "At most 3.", steps: "Pick at most 2." });
    expect(answer).toEqual({ target: "main", mode: "auto" });
    draft.values.count = "1.5";
    expect(buildAnswer(form, draft).errors.count).toBe("Enter a whole number.");
    draft.values.count = "abc";
    expect(buildAnswer(form, draft).errors.count).toBe("Enter a number.");
  });

  it("never asks the panel to answer an external step", () => {
    const draft = initialDraft(form);
    draft.values.target = "develop";
    expect(buildAnswer(form, draft)).toEqual({ answer: { target: "develop", mode: "auto" }, errors: {} });
  });
});

// Journal and note prompts: the stored list's parsing rules and the editor
// seed. The settings row is untrusted, so every rule below is a pure
// function over a value that could be anything.

import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  BUILT_IN_TEMPLATES,
  MAX_PROMPT_CHARS,
  MAX_PROMPTS_PER_KIND,
  parsePrompts,
  pickerPrompts,
  seedContent,
  withoutPrompt,
  withPrompt,
} from "./templates.ts";

test("an unreadable row is 'never saved' and an empty array is 'none'", () => {
  // `null` is what shows the built-ins; `[]` is a writer who removed every
  // prompt. Collapsing the two would put back the prompts they deleted.
  assert.equal(parsePrompts(undefined), null);
  assert.equal(parsePrompts(null), null);
  assert.equal(parsePrompts({ journal: [] }), null);
  assert.equal(parsePrompts("Today I learned…"), null);
  assert.deepEqual(parsePrompts([]), []);
});

test("stored prompts are trimmed, de-duplicated, filtered and capped", () => {
  assert.deepEqual(parsePrompts(["  Idea: …  ", "", 42, "Idea: …", "Second"]), [
    "Idea: …",
    "Second",
  ]);
  assert.deepEqual(parsePrompts([" ".repeat(4)]), []);
  // Over-long entries are dropped, not truncated: half a sentence is not the
  // prompt the writer saved.
  assert.deepEqual(parsePrompts(["y".repeat(MAX_PROMPT_CHARS + 1), "ok"]), [
    "ok",
  ]);
  const many = Array.from(
    { length: MAX_PROMPTS_PER_KIND + 5 },
    (_, i) => `P${i}`,
  );
  assert.equal(parsePrompts(many)?.length, MAX_PROMPTS_PER_KIND);
});

test("adding a prompt refuses empty, duplicate, over-long and full lists", () => {
  assert.equal(withPrompt([], "   "), null);
  assert.equal(withPrompt([], "z".repeat(MAX_PROMPT_CHARS + 1)), null);
  assert.equal(withPrompt(["Idea: …"], " Idea: … "), null);
  const full = Array.from({ length: MAX_PROMPTS_PER_KIND }, (_, i) => `P${i}`);
  assert.equal(withPrompt(full, "one more"), null);
  assert.deepEqual(withPrompt(["A"], "  B  "), ["A", "B"]);
});

test("removing a prompt removes exactly that one", () => {
  assert.deepEqual(withoutPrompt(["A", "B", "C"], "B"), ["A", "C"]);
  assert.deepEqual(withoutPrompt(["A"], "missing"), ["A"]);
});

test("a picker shows the saved list, else built-ins in the reader's language", () => {
  // The phone reads the same stored row through this helper: a saved list —
  // including an empty one — is used as stored, and the built-ins are resolved
  // through `t()` so a Burmese reader is not seeded with English sentences.
  assert.deepEqual(
    pickerPrompts("note", ["A", "B"], (key) => `t:${key}`),
    ["A", "B"],
  );
  assert.deepEqual(
    pickerPrompts("note", [], (key) => `t:${key}`),
    [],
  );
  assert.deepEqual(
    pickerPrompts("journal", null, (key) => `t:${key}`),
    BUILT_IN_TEMPLATES.journal.map((key) => `t:${key}`),
  );
});

test("a picked prompt seeds an empty editor or follows what is written", () => {
  // Never replacing text already typed: a mistapped prompt must not delete a
  // paragraph.
  assert.equal(seedContent("", "Today I learned…"), "Today I learned…");
  assert.equal(seedContent("   \n ", "Idea: …"), "Idea: …");
  assert.equal(seedContent("First line", "Idea: …"), "First line\nIdea: …");
  assert.equal(seedContent("First line\n", "Idea: …"), "First line\nIdea: …");
});

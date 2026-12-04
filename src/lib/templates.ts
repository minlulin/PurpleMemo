// Journal and note prompts (templates): a small built-in set the writer can
// pick from when starting an entry, plus a list they can edit.
//
// The list lives in the `settings` table as one JSON array per kind, the way
// this app's other preferences do — no new table, no schema change, and no
// sync payload change (the `settings` table has never travelled between
// devices). Everything read back is untrusted — a hand-edited row, a row
// written by another build — so the parsing is a pure, unit-tested rule here
// rather than a `JSON.parse` in a component.

import type { MessageKey } from "./i18n.ts";

/** The two editors a prompt can seed. */
export type TemplateKind = "journal" | "note";

/**
 * The built-in prompts, as catalogue KEYS rather than English text: the
 * prompt seeds the editor, so a Burmese reader must pick up Burmese words
 * (a Burmese journal seeded with "Today I learned…" is an English sentence
 * in the user's own entry). Resolved with `t()` when the picker renders.
 */
export const BUILT_IN_TEMPLATES: Record<TemplateKind, readonly MessageKey[]> = {
  journal: [
    "templates.journal.learned",
    "templates.journal.goodThings",
    "templates.journal.tomorrow",
  ],
  note: [
    "templates.note.idea",
    "templates.note.decision",
    "templates.note.reading",
  ],
};

/** One prompt's ceiling: a line to start from, not a page of instructions. */
export const MAX_PROMPT_CHARS = 120;

/** How many prompts one kind may hold (the picker stays a short row). */
export const MAX_PROMPTS_PER_KIND = 20;

/** One prompt trimmed to its storable shape, or `null` when it is not one. */
export function normalizePrompt(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (text.length === 0 || text.length > MAX_PROMPT_CHARS) return null;
  return text;
}

/**
 * The saved list for one kind, or `null` when there is nothing to read.
 *
 * `null` — absent, unparseable, not an array — means "no list was ever
 * saved", and the caller shows the built-ins. An ARRAY (even an empty one) is
 * a list the writer chose, so it is used as stored: an empty array means
 * they removed every prompt, which the picker then shows as no prompts at
 * all. Falling back to the built-ins there would put back the exact prompts
 * they deleted.
 *
 * Entries are trimmed, non-strings and empty ones dropped, duplicates
 * collapsed and the list capped — a corrupt row cannot grow the picker
 * without bound.
 */
export function parsePrompts(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const raw of value) {
    const prompt = normalizePrompt(raw);
    if (prompt === null || out.includes(prompt)) continue;
    out.push(prompt);
    if (out.length === MAX_PROMPTS_PER_KIND) break;
  }
  return out;
}

/**
 * The prompts a picker shows for one kind: the writer's saved list when there
 * is one, else the built-ins in the reader's language.
 *
 * Shared so the desktop editor and the phone's compose form resolve the same
 * stored row the same way — a phone must not fall back to English built-ins
 * because it read the list itself.
 */
export function pickerPrompts(
  kind: TemplateKind,
  saved: string[] | null,
  t: (key: MessageKey) => string,
): string[] {
  return saved ?? BUILT_IN_TEMPLATES[kind].map((key) => t(key));
}

/**
 * `list` with `raw` appended, or `null` when it cannot be added: an empty
 * prompt, one over the ceiling, one already on the list, or a full list.
 * Returning `null` rather than the unchanged list is what lets the Settings
 * section say why nothing happened.
 */
export function withPrompt(list: string[], raw: string): string[] | null {
  const prompt = normalizePrompt(raw);
  if (prompt === null) return null;
  if (list.includes(prompt)) return null;
  if (list.length >= MAX_PROMPTS_PER_KIND) return null;
  return [...list, prompt];
}

/** `list` without one prompt — by value, so a stale index cannot remove another. */
export function withoutPrompt(list: string[], prompt: string): string[] {
  return list.filter((p) => p !== prompt);
}

/**
 * The editor's text after a prompt is picked: the prompt alone when the
 * editor is empty, otherwise the prompt on a new line under what is already
 * written.
 *
 * Never replacing existing text: a prompt picked by mistake must not delete a
 * paragraph the writer has typed. The seed goes after the last character, so
 * the words already there are untouched.
 */
export function seedContent(current: string, seed: string): string {
  if (current.trim() === "") return seed;
  return current.endsWith("\n") ? `${current}${seed}` : `${current}\n${seed}`;
}

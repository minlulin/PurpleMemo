// Search operators — the grammar the search box accepts, parsed here and
// nowhere else.
//
// This is still the contract layer: it decides what a typed word MEANS. It
// never builds SQL; `globalSearch.ts` turns the structured answer into bound
// clauses. Keeping the parse pure is what lets the contract tests say "an
// unknown `word:` is plain text" without opening a database.
//
// The rules, in one place:
//
//   - `tag:<name>`    one tag, notes only (tags live on notes).
//   - `before:<date>` rows dated strictly before a day.
//   - `after:<date>`  rows dated strictly after a day.
//   - `has:photo`     rows with a photo attached (note/memory/job).
//   - `is:overdue`    open tasks whose due date has passed.
//   - `type:<entity>` one entity kind (or several, OR-ed).
//
// An operator that cannot be understood stays exactly as the user typed it:
// `col:milk`, `has:colour`, `type:garden` and `before:tomorrowish` are plain
// words, so a search never errors on an odd prefix. Dates reuse the quick-add
// parser (ISO, English day words, Burmese day words, Myanmar numerals) by
// asking it to parse the value ALONE — a value that leaves anything behind is
// not a date, and is left in the text.

import { addDays, isValidISODate, todayLocal } from "./dates.ts";
import { parseQuickAdd } from "./quickAdd.ts";
import type { SearchEntitySpec } from "./searchContract.ts";

export type SearchType = SearchEntitySpec["type"];

/** The structured filters parsed out of one search box line. */
export interface SearchOperators {
  /** Every `tag:` value; all must match (the row carries every tag). */
  tags: string[];
  /** Strictly before this `yyyy-mm-dd`, or null. */
  before: string | null;
  /** Strictly after this `yyyy-mm-dd`, or null. */
  after: string | null;
  /** `has:photo` was given. */
  hasPhoto: boolean;
  /** `is:overdue` was given. */
  overdue: boolean;
  /** Every `type:` value, or null when none was given. Several are OR-ed. */
  types: SearchType[] | null;
}

/** One parsed line: the plain text that remains, and the operators. */
export interface ParsedSearch {
  /** The words with every recognised operator removed, space-joined. */
  text: string;
  operators: SearchOperators;
}

/** True when any filter was given, even with no plain text left. */
export function hasSearchOperators(operators: SearchOperators): boolean {
  return (
    operators.tags.length > 0 ||
    operators.before !== null ||
    operators.after !== null ||
    operators.hasPhoto ||
    operators.overdue ||
    operators.types !== null
  );
}

/** The entity spellings `type:` accepts, singular and plural. */
const TYPE_ALIASES: Readonly<Record<string, SearchType>> = {
  note: "note",
  notes: "note",
  task: "task",
  tasks: "task",
  contact: "contact",
  contacts: "contact",
  journal: "journal",
  journals: "journal",
  memory: "memory",
  memories: "memory",
  job: "job",
  jobs: "job",
  payable: "payable",
  payables: "payable",
  loan: "loan",
  loans: "loan",
  shopping: "shopping_item",
  shopping_item: "shopping_item",
  "shopping-item": "shopping_item",
};

/** The entity kinds that can own a photo (`photo_refs.entity_type`). */
export const PHOTO_TYPES: readonly SearchType[] = ["note", "memory", "job"];

/** Longest date phrase the parser will try to consume (quick-add words). */
const MAX_DATE_WORDS = 5;

/** A word quick-add has no rule for, so it survives into the title. */
const DATE_SENTINEL = "zqx";

/**
 * Parse one operator value as a date, or null.
 *
 * Quick-add is a whole-line parser that refuses to return anything when the
 * ONLY thing it found was a date (it keeps the line as the title instead). So
 * the value is parsed beside a sentinel word: if the parser strips the value,
 * leaves the sentinel, and produced exactly one part — a due date — then the
 * value was entirely that date. `before:25 Dec 2026` works; `before:25 Dec 2026
 * meeting` does not silently swallow the meeting.
 *
 * `today` anchors the relative words. A malformed clock falls back to the
 * real day rather than throwing — a search box must never fail on input.
 */
export function parseSearchDate(
  value: string,
  today: string = todayLocal(),
): string | null {
  const anchor = isValidISODate(today) ? today : todayLocal();
  const parsed = parseQuickAdd(
    `${value.trim()} ${DATE_SENTINEL}`,
    new Date(`${anchor}T12:00:00`),
  );
  const onlyPart = parsed.parts.length === 1 && parsed.parts[0]?.kind === "due";
  return onlyPart &&
    parsed.due !== null &&
    parsed.title.trim() === DATE_SENTINEL
    ? parsed.due
    : null;
}

/** A token with where it sat, so a date phrase can consume the next words. */
interface Token {
  raw: string;
  start: number;
  end: number;
}

/** Positions of every non-space run in `input`. */
function tokensOf(input: string): Token[] {
  const out: Token[] = [];
  for (const match of input.matchAll(/\S+/g)) {
    const start = match.index ?? 0;
    out.push({ raw: match[0], start, end: start + match[0].length });
  }
  return out;
}

/** The earlier of two ISO dates, treating null as "no bound yet". */
function keepEarlier(current: string | null, next: string): string {
  return current === null || next < current ? next : current;
}

/** The later of two ISO dates, treating null as "no bound yet". */
function keepLater(current: string | null, next: string): string {
  return current === null || next > current ? next : current;
}

/**
 * Parse a line of search input.
 *
 * Operators are recognised case-insensitively in their NAME (`Tag:` works)
 * but values keep their spelling. A date operator may consume following words
 * when the whole phrase is a date (`before:day after tomorrow`); it tries the
 * longest phrase first, so `after:25 Dec 2026` keeps its year. Everything
 * unrecognised stays in `text`, in the order it was typed.
 */
export function parseSearchInput(
  input: string,
  today: string = todayLocal(),
): ParsedSearch {
  const tokens = tokensOf(input);
  const text: string[] = [];
  const tags: string[] = [];
  let before: string | null = null;
  let after: string | null = null;
  let hasPhoto = false;
  let overdue = false;
  let types: SearchType[] | null = null;

  const addType = (type: SearchType) => {
    if (types === null) types = [];
    if (!types.includes(type)) types.push(type);
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined) continue;
    const colon = token.raw.indexOf(":");
    if (colon <= 0) {
      text.push(token.raw);
      continue;
    }
    const key = token.raw.slice(0, colon).toLowerCase();
    const rawValue = token.raw.slice(colon + 1);

    if (key === "tag") {
      const tag = rawValue.trim();
      if (tag === "") {
        text.push(token.raw);
        continue;
      }
      tags.push(tag);
      continue;
    }

    if (key === "before" || key === "after") {
      // Try the longest phrase first, so a year at the end is not left behind.
      let consumed = -1;
      let date: string | null = null;
      const limit = Math.min(tokens.length, i + MAX_DATE_WORDS);
      for (let end = limit; end > i; end -= 1) {
        const candidate = [
          rawValue,
          ...tokens.slice(i + 1, end).map((t) => t.raw),
        ]
          .join(" ")
          .trim();
        const parsed = parseSearchDate(candidate, today);
        if (parsed !== null) {
          consumed = end - i;
          date = parsed;
          break;
        }
      }
      if (date === null) {
        text.push(token.raw);
        continue;
      }
      if (key === "before") {
        // Two bounds compose to the tighter one rather than the later one.
        before = keepEarlier(before, date);
      } else {
        after = keepLater(after, date);
      }
      i += consumed - 1;
      continue;
    }

    if (key === "has") {
      if (
        rawValue.toLowerCase() === "photo" ||
        rawValue.toLowerCase() === "photos"
      ) {
        hasPhoto = true;
        continue;
      }
      text.push(token.raw);
      continue;
    }

    if (key === "is") {
      if (rawValue.toLowerCase() === "overdue") {
        overdue = true;
        continue;
      }
      text.push(token.raw);
      continue;
    }

    if (key === "type") {
      const type = TYPE_ALIASES[rawValue.toLowerCase()];
      if (type !== undefined) {
        addType(type);
        continue;
      }
      text.push(token.raw);
      continue;
    }

    // An unrecognised `word:` is ordinary text, and so is anything else.
    text.push(token.raw);
  }

  return {
    text: text.join(" ").trim(),
    operators: { tags, before, after, hasPhoto, overdue, types },
  };
}

/**
 * The date window an operator pair implies, as the search's inclusive
 * `since`/`until` bounds.
 *
 * `before:` is STRICT, so it becomes the last day before it (`date < d` is the
 * same set as `date <= d - 1` for a `yyyy-mm-dd` column). `after:` likewise
 * becomes the first day after it. Either may be null.
 */
export function operatorDateWindow(operators: SearchOperators): {
  since: string | null;
  until: string | null;
} {
  return {
    since: operators.after === null ? null : addDays(operators.after, 1),
    until: operators.before === null ? null : addDays(operators.before, -1),
  };
}

/** The later of two optional lower bounds. */
export function laterBound(
  a: string | undefined,
  b: string | null,
): string | undefined {
  if (a === undefined) return b ?? undefined;
  if (b === null) return a;
  return a > b ? a : b;
}

/** The earlier of two optional upper bounds. */
export function earlierBound(
  a: string | undefined,
  b: string | null,
): string | undefined {
  if (a === undefined) return b ?? undefined;
  if (b === null) return a;
  return a < b ? a : b;
}

// Quick-add parsing: one line of Burmese or English in, the title plus
// whatever it unambiguously said out.
//
// Pure by contract: no driver, no DOM, no clock of its own — the caller passes
// "now", so a past-time rule can be tested against a fixed day. Nothing here
// throws: anything it cannot read stays in the title.
//
// Conservative by contract, too. A number with no currency word is not an
// amount, a weekday word with no date intent ("Monday meeting notes") is not a
// date, and a word it does not know is left exactly where it was. When the
// whole line is a time and nothing is left over, it parses nothing.

import { addDays } from "./dates.ts";

/** How often a parsed task repeats — the `tasks.repeat` domain. */
export type QuickAddRepeat = "daily" | "weekly" | "monthly";

/** One parsed piece, and the exact text it took out of the line. */
export interface QuickAddPart {
  kind: "due" | "time" | "repeat" | "amount";
  /** The substring removed from the line, verbatim. */
  text: string;
  /** `yyyy-mm-dd`, `HH:MM`, a repeat word, or the amount. */
  value: string | number;
}

export interface QuickAddParse {
  /** The line with every parsed span removed, whitespace tidied. */
  title: string;
  /** `yyyy-mm-dd`, or null when the line named no day. */
  due: string | null;
  /** 24-hour `HH:MM`, or null. */
  time: string | null;
  /** The repeat word, or null. */
  repeat: QuickAddRepeat | null;
  /** Whole units, or null. Only a number with a currency word is an amount. */
  amount: number | null;
  /** What was removed, in the order it appeared — the chips the UI shows. */
  parts: QuickAddPart[];
}

interface Span {
  start: number;
  end: number;
  kind: QuickAddPart["kind"];
  value: string | number;
}

const MYANMAR_DIGITS = "၀၁၂၃၄၅၆၇၈၉";

/**
 * The line with Myanmar digits replaced by ASCII ones, character for
 * character. Same length as the input, so an index found here is the same
 * index in the original text — that is what lets a span carry the words the
 * writer actually typed.
 */
function asciiDigits(text: string): string {
  let out = "";
  for (const char of text) {
    const index = MYANMAR_DIGITS.indexOf(char);
    out += index === -1 ? char : String(index);
  }
  return out;
}

/** A local date as `yyyy-mm-dd` (never UTC — `dates.ts`'s convention). */
function isoOf(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** A calendar date that exists (Feb 29 in a leap year, not in a common one). */
function realDate(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year &&
    date.getMonth() === month - 1 &&
    date.getDate() === day
    ? isoOf(date)
    : null;
}

/** The next date on or after `from` that falls on an ISO weekday (1–7). */
function nextWeekday(from: string, weekday: number): string {
  const base = new Date(`${from}T00:00:00`);
  const current = base.getDay() === 0 ? 7 : base.getDay();
  return addDays(from, (weekday - current + 7) % 7);
}

const WEEKDAYS: readonly { names: readonly string[]; iso: number }[] = [
  { names: ["monday"], iso: 1 },
  { names: ["tuesday"], iso: 2 },
  { names: ["wednesday"], iso: 3 },
  { names: ["thursday"], iso: 4 },
  { names: ["friday"], iso: 5 },
  { names: ["saturday"], iso: 6 },
  { names: ["sunday"], iso: 7 },
];

const MY_WEEKDAYS: readonly { name: string; iso: number }[] = [
  { name: "တနင်္လာ", iso: 1 },
  { name: "အင်္ဂါ", iso: 2 },
  { name: "ဗုဒ္ဓဟူး", iso: 3 },
  { name: "ကြာသပတေး", iso: 4 },
  { name: "သောကြာ", iso: 5 },
  { name: "စနေ", iso: 6 },
  { name: "တနင်္ဂနွေ", iso: 7 },
];

const MONTHS: readonly string[] = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

const MY_MONTHS: readonly string[] = [
  "ဇန်နဝါရီ",
  "ဖေဖော်ဝါရီ",
  "မတ်",
  "ဧပြီ",
  "မေ",
  "ဇွန်",
  "ဇူလိုင်",
  "ဩဂုတ်",
  "စက်တင်ဘာ",
  "အောက်တိုဘာ",
  "နိုဝင်ဘာ",
  "ဒီဇင်ဘာ",
];

/** A Myanmar letter — what a word boundary looks like in Burmese text. */
const MYANMAR_LETTER = /[\u1000-\u109f]/;

/**
 * True when a match sits on its own, not inside a longer Burmese word.
 *
 * Burmese is written without spaces between words, so "ဒီနေ့" is a prefix of
 * "ဒီနေ့တွေ့မယ်" — matching the substring there would cut a word in half and
 * leave a broken title. English matches are unaffected (their neighbours are
 * not Myanmar letters).
 */
function burmeseBoundary(text: string, start: number, end: number): boolean {
  const before = start > 0 ? text[start - 1] : "";
  const after = end < text.length ? text[end] : "";
  return (
    !MYANMAR_LETTER.test(before ?? "") && !MYANMAR_LETTER.test(after ?? "")
  );
}

/** The masked copy with the spans found so far blanked out. */
function masked(ascii: string, spans: readonly Span[]): string {
  if (spans.length === 0) return ascii;
  const chars = [...ascii];
  for (const span of spans) {
    for (let i = span.start; i < span.end; i += 1) chars[i] = " ";
  }
  return chars.join("");
}

/** Every non-overlapping match of `pattern` in the masked text. */
function eachMatch(
  text: string,
  pattern: RegExp,
  onMatch: (match: RegExpExecArray) => void,
): void {
  const global = new RegExp(
    pattern.source,
    pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`,
  );
  for (const match of text.matchAll(global)) {
    if (match.index === undefined) continue;
    // `matchAll` never yields an empty match here, and every pattern below
    // requires at least one digit or letter.
    onMatch(match as unknown as RegExpExecArray);
  }
}

/** Add one span unless it would overlap something already taken. */
function addSpan(spans: Span[], span: Span): void {
  if (span.end <= span.start) return;
  for (const existing of spans) {
    if (span.start < existing.end && existing.start < span.end) return;
  }
  spans.push(span);
}

function pushRepeat(
  text: string,
  pattern: RegExp,
  spans: Span[],
  value: QuickAddRepeat,
): void {
  eachMatch(text, pattern, (match) => {
    addSpan(spans, {
      start: match.index,
      end: match.index + match[0].length,
      kind: "repeat",
      value,
    });
  });
}

/**
 * Add a Burmese repeat word, only where it stands on its own.
 *
 * Burmese is written without spaces, so `နေ့တိုင်း` is a substring of longer
 * words. The neighbouring Burmese patterns already require a word boundary;
 * repeats do too, or a word that merely contains one loses its middle to the
 * repeat and leaves a broken title behind.
 */
function pushBurmeseRepeat(
  text: string,
  word: string,
  spans: Span[],
  value: QuickAddRepeat,
): void {
  eachMatch(text, new RegExp(word, "g"), (match) => {
    if (!burmeseBoundary(text, match.index, match.index + match[0].length)) {
      return;
    }
    addSpan(spans, {
      start: match.index,
      end: match.index + match[0].length,
      kind: "repeat",
      value,
    });
  });
}

/**
 * Parse one captured line.
 *
 * `now` decides what "today" and "tomorrow" mean and resolves a time that has
 * already passed today (with no day named, the task moves to tomorrow — a
 * reminder the writer cannot reach is a misparse). Explicit days are never
 * moved: if the writer typed a date, that date is the answer.
 */
export function parseQuickAdd(
  input: string,
  now: Date = new Date(),
): QuickAddParse {
  const original = input.trim();
  const empty: QuickAddParse = {
    title: original,
    due: null,
    time: null,
    repeat: null,
    amount: null,
    parts: [],
  };
  if (original.length === 0) return empty;

  const ascii = asciiDigits(input);
  const today = isoOf(now);
  const spans: Span[] = [];
  let due: string | null = null;
  let time: string | null = null;
  let repeat: QuickAddRepeat | null = null;
  let amount: number | null = null;

  // -- Repeats first, so "every Monday" is consumed before the day words -----
  pushRepeat(ascii, /\b(?:every\s+day|everyday|daily)\b/i, spans, "daily");
  pushRepeat(ascii, /\b(?:every\s+week|weekly)\b/i, spans, "weekly");
  pushRepeat(ascii, /\b(?:every\s+month|monthly)\b/i, spans, "monthly");
  pushBurmeseRepeat(ascii, "နေ့တိုင်း", spans, "daily");
  pushBurmeseRepeat(ascii, "အပတ်တိုင်း", spans, "weekly");
  pushBurmeseRepeat(ascii, "လတိုင်း", spans, "monthly");

  // "every Monday" / "တနင်္လာတိုင်း": the weekday names the repeat's day.
  eachMatch(
    ascii,
    /\bevery\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i,
    (match) => {
      const name = (match[1] ?? "").toLowerCase();
      const day = WEEKDAYS.find((entry) => entry.names.includes(name));
      if (!day) return;
      const start = match.index;
      addSpan(spans, {
        start,
        end: start + match[0].length,
        kind: "repeat",
        value: "weekly",
      });
      if (due === null) due = nextWeekday(today, day.iso);
      repeat = "weekly";
    },
  );
  for (const day of MY_WEEKDAYS) {
    const index = ascii.indexOf(`${day.name}တိုင်း`);
    if (index === -1) continue;
    addSpan(spans, {
      start: index,
      end: index + day.name.length + "တိုင်း".length,
      kind: "repeat",
      value: "weekly",
    });
    if (due === null) due = nextWeekday(today, day.iso);
    repeat = "weekly";
  }

  // Plain repeat words that were not part of "every Monday".
  for (const span of spans) {
    if (span.kind === "repeat") repeat = span.value as QuickAddRepeat;
  }

  // -- The day ---------------------------------------------------------------
  let dueExplicit = false;
  const work = masked(ascii, spans);

  const relative: readonly { pattern: RegExp; offset: number | null }[] = [
    { pattern: /ဒီနေ့/g, offset: 0 },
    { pattern: /\btoday\b/gi, offset: 0 },
    { pattern: /သဘက်ခါ/g, offset: 2 },
    { pattern: /\bday\s+after\s+tomorrow\b/gi, offset: 2 },
    { pattern: /မနက်ဖြန်/g, offset: 1 },
    { pattern: /\btomorrow\b/gi, offset: 1 },
  ];
  if (due === null) {
    for (const entry of relative) {
      if (dueExplicit) break;
      eachMatch(work, entry.pattern, (match) => {
        if (dueExplicit || entry.offset === null) return;
        if (!burmeseBoundary(ascii, match.index, match.index + match[0].length))
          return;
        addSpan(spans, {
          start: match.index,
          end: match.index + match[0].length,
          kind: "due",
          value: addDays(today, entry.offset),
        });
        due = addDays(today, entry.offset);
        dueExplicit = true;
      });
    }
  }

  if (due === null) {
    // "in 3 days" / "နောက် ၃ ရက်".
    eachMatch(masked(ascii, spans), /\bin\s+(\d{1,3})\s+days?\b/gi, (match) => {
      const count = Number(match[1]);
      if (dueExplicit || !Number.isInteger(count) || count < 1) return;
      addSpan(spans, {
        start: match.index,
        end: match.index + match[0].length,
        kind: "due",
        value: addDays(today, count),
      });
      due = addDays(today, count);
      dueExplicit = true;
    });
  }
  if (due === null) {
    eachMatch(masked(ascii, spans), /နောက်\s*(\d{1,3})\s*ရက်/g, (match) => {
      const count = Number(match[1]);
      if (dueExplicit || !Number.isInteger(count) || count < 1) return;
      if (!burmeseBoundary(ascii, match.index, match.index + match[0].length))
        return;
      addSpan(spans, {
        start: match.index,
        end: match.index + match[0].length,
        kind: "due",
        value: addDays(today, count),
      });
      due = addDays(today, count);
      dueExplicit = true;
    });
  }

  if (due === null) {
    // An explicit ISO date. Only a real calendar date is taken; Feb 29 in a
    // common year stays part of the title rather than becoming March 1.
    eachMatch(
      masked(ascii, spans),
      /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g,
      (match) => {
        if (dueExplicit) return;
        const iso = realDate(
          Number(match[1]),
          Number(match[2]),
          Number(match[3]),
        );
        if (iso === null) return;
        addSpan(spans, {
          start: match.index,
          end: match.index + match[0].length,
          kind: "due",
          value: iso,
        });
        due = iso;
        dueExplicit = true;
      },
    );
  }

  if (due === null) {
    // Day-first or year-first numeric dates. A `dd/mm` that could also be
    // `mm/dd` is ambiguous and is left alone; only a day above 12 (or an
    // impossible month in the first slot) settles it.
    eachMatch(
      masked(ascii, spans),
      /\b(\d{1,2})[/.](\d{1,2})[/.](\d{4})\b/g,
      (match) => {
        if (dueExplicit) return;
        const first = Number(match[1]);
        const second = Number(match[2]);
        const year = Number(match[3]);
        const day = first > 12 ? first : second > 12 ? second : null;
        if (day === null) return;
        const month = first > 12 ? second : first;
        const iso = realDate(year, month, day);
        if (iso === null) return;
        addSpan(spans, {
          start: match.index,
          end: match.index + match[0].length,
          kind: "due",
          value: iso,
        });
        due = iso;
        dueExplicit = true;
      },
    );
  }

  if (due === null) {
    // "25 Dec 2026", "Dec 25". The year is optional; a date already past this
    // year without one rolls to next year, which is the only reading that is
    // not in the past.
    for (let month = 0; month < MONTHS.length; month += 1) {
      if (dueExplicit) break;
      const name = MONTHS[month] ?? "";
      const short = name.slice(0, 3);
      const patterns = [
        new RegExp(
          `\\b(\\d{1,2})\\s+(?:${name}|${short})\\b(?:[,\\s]+(\\d{4}))?`,
          "gi",
        ),
        new RegExp(
          `\\b(?:${name}|${short})\\s+(\\d{1,2})\\b(?:[,\\s]+(\\d{4}))?`,
          "gi",
        ),
      ];
      for (const pattern of patterns) {
        if (dueExplicit) break;
        eachMatch(masked(ascii, spans), pattern, (match) => {
          if (dueExplicit) return;
          const day = Number(match[1]);
          const year = match[2] ? Number(match[2]) : now.getFullYear();
          let iso = realDate(year, month + 1, day);
          if (iso === null) return;
          if (!match[2] && iso < today) {
            iso = realDate(year + 1, month + 1, day);
            if (iso === null) return;
          }
          addSpan(spans, {
            start: match.index,
            end: match.index + match[0].length,
            kind: "due",
            value: iso as string,
          });
          due = iso;
          dueExplicit = true;
        });
      }
    }
  }

  if (due === null) {
    // Burmese month name + day, same optional-year rule.
    for (let month = 0; month < MY_MONTHS.length; month += 1) {
      if (dueExplicit) break;
      const name = MY_MONTHS[month];
      eachMatch(
        masked(ascii, spans),
        new RegExp(`${name}\\s*(\\d{1,2})(?:\\s*(\\d{4}))?`, "g"),
        (match) => {
          if (dueExplicit) return;
          if (
            !burmeseBoundary(ascii, match.index, match.index + match[0].length)
          )
            return;
          const day = Number(match[1]);
          const year = match[2] ? Number(match[2]) : now.getFullYear();
          let iso = realDate(year, month + 1, day);
          if (iso === null) return;
          if (!match[2] && iso < today) {
            iso = realDate(year + 1, month + 1, day);
            if (iso === null) return;
          }
          addSpan(spans, {
            start: match.index,
            end: match.index + match[0].length,
            kind: "due",
            value: iso as string,
          });
          due = iso;
          dueExplicit = true;
        },
      );
    }
  }

  if (due === null) {
    // A weekday with date intent: "on Monday", "next Monday", "လာမည့် တနင်္လာ".
    // A bare weekday word is left in the title — "Monday meeting notes" names
    // a title, not a day.
    for (const day of WEEKDAYS) {
      if (dueExplicit) break;
      const pattern = new RegExp(
        `\\b(?:on|next|this)\\s+(?:${day.names.join("|")})\\b`,
        "gi",
      );
      eachMatch(masked(ascii, spans), pattern, (match) => {
        if (dueExplicit) return;
        addSpan(spans, {
          start: match.index,
          end: match.index + match[0].length,
          kind: "due",
          value: nextWeekday(today, day.iso),
        });
        due = nextWeekday(today, day.iso);
        dueExplicit = true;
      });
    }
  }
  if (due === null) {
    for (const day of MY_WEEKDAYS) {
      if (dueExplicit) break;
      for (const prefix of ["လာမည့်", "နောက်"]) {
        const text = `${prefix} ${day.name}`;
        const index = masked(ascii, spans).indexOf(text);
        if (index === -1) continue;
        if (!burmeseBoundary(ascii, index, index + text.length)) continue;
        addSpan(spans, {
          start: index,
          end: index + text.length,
          kind: "due",
          value: nextWeekday(today, day.iso),
        });
        due = nextWeekday(today, day.iso);
        dueExplicit = true;
        break;
      }
    }
  }

  // -- The time --------------------------------------------------------------
  const afterDate = masked(ascii, spans);
  const setTime = (
    hour: number,
    minute: number,
    meridiem: string | null,
  ): string | null => {
    let h = hour;
    if (minute < 0 || minute > 59) return null;
    const marker = (meridiem ?? "").toLowerCase();
    if (marker === "pm" || marker === "ညနေ" || marker === "ည") {
      if (h < 12) h += 12;
    } else if (marker === "am" || marker === "နံနက်" || marker === "မနက်") {
      if (h === 12) h = 0;
    }
    if (h < 0 || h > 23) return null;
    return `${String(h).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  };

  if (time === null) {
    // "9:30", "9:30pm", "၉:၃၀".
    eachMatch(
      afterDate,
      /(\d{1,2}):(\d{2})\s*(am|pm|နံနက်|ညနေ|ည|မနက်)?/gi,
      (match) => {
        if (time !== null) return;
        const value = setTime(
          Number(match[1]),
          Number(match[2]),
          match[3] ?? null,
        );
        if (value === null) return;
        addSpan(spans, {
          start: match.index,
          end: match.index + match[0].length,
          kind: "time",
          value,
        });
        time = value;
      },
    );
  }
  if (time === null) {
    // "9am" / "9 pm".
    eachMatch(masked(ascii, spans), /\b(\d{1,2})\s*(am|pm)\b/gi, (match) => {
      if (time !== null) return;
      const value = setTime(Number(match[1]), 0, match[2] ?? null);
      if (value === null) return;
      addSpan(spans, {
        start: match.index,
        end: match.index + match[0].length,
        kind: "time",
        value,
      });
      time = value;
    });
  }
  if (time === null) {
    // "၉ နာရီ", "၉ နာရီ ၃၀ မိနစ်", with an optional နံနက်/ညနေ before it.
    eachMatch(
      masked(ascii, spans),
      /(?:(?:နံနက်|ညနေ|မနက်)\s*)?(\d{1,2})\s*နာရီ(?:\s*(\d{1,2})\s*မိနစ်)?/g,
      (match) => {
        if (time !== null) return;
        if (!burmeseBoundary(ascii, match.index, match.index + match[0].length))
          return;
        const value = setTime(
          Number(match[1]),
          match[2] ? Number(match[2]) : 0,
          /နံနက်|ညနေ|မနက်/.exec(match[0])?.[0] ?? null,
        );
        if (value === null) return;
        addSpan(spans, {
          start: match.index,
          end: match.index + match[0].length,
          kind: "time",
          value,
        });
        time = value;
      },
    );
  }

  // -- The amount ------------------------------------------------------------
  // Only a number followed by a currency word. "Buy 2 apples" and a phone
  // number are both numbers, and neither is money.
  eachMatch(
    masked(ascii, spans),
    /\b(\d{1,3}(?:,\d{2,3})+|\d+)\s*(?:(?:kyat|ks|mmk)\b|ကျပ်)/gi,
    (match) => {
      if (amount !== null) return;
      if (!burmeseBoundary(ascii, match.index, match.index + match[0].length))
        return;
      const value = Number((match[1] ?? "").replace(/,/g, ""));
      if (!Number.isFinite(value) || value <= 0) return;
      addSpan(spans, {
        start: match.index,
        end: match.index + match[0].length,
        kind: "amount",
        value,
      });
      amount = value;
    },
  );

  // Nothing recognised: the line is the title, exactly as typed. This is also
  // the honest answer for text whose only plausible reading was the whole line.
  if (spans.length === 0) return empty;

  // -- The title -------------------------------------------------------------
  spans.sort((a, b) => a.start - b.start);
  let rest = "";
  let cursor = 0;
  for (const span of spans) {
    rest += input.slice(cursor, span.start);
    cursor = span.end;
  }
  rest += input.slice(cursor);
  const title = rest
    .replace(/\s+/g, " ")
    .replace(/\s+([,.;:!?·၊])/g, "$1")
    .replace(/^[\s,.;:·၊-]+|[\s,.;:·၊-]+$/g, "")
    .trim();

  // A line that was nothing but a time is not a title worth saving. Keeping
  // the original text is the honest answer: nothing was parsed.
  if (title.length === 0) return empty;

  // A time with no day named that has already passed today is tomorrow's.
  // The cast restores the union: assignments inside the callbacks above are
  // invisible to control-flow narrowing, which otherwise reads `time` as null
  // here and `time.split` as unreachable.
  const finalTime = time as string | null;
  if (finalTime !== null && due === null) {
    const [hour, minute] = finalTime.split(":").map(Number);
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    if ((hour ?? 0) * 60 + (minute ?? 0) <= nowMinutes) {
      due = addDays(today, 1);
    }
  }

  const parts: QuickAddPart[] = spans.map((span) => ({
    kind: span.kind,
    text: input.slice(span.start, span.end).trim(),
    value: span.value,
  }));

  return { title, due, time, repeat, amount, parts };
}

/**
 * The reminder a parsed time asks for, or null when the line named no time.
 *
 * Tasks have no clock of their own, so a time becomes a reminder at that
 * moment. A day the line named is kept; a time with no day is today's — the
 * parser has already moved a time that passed to tomorrow, so "today" here is
 * always still ahead.
 */
export function quickAddReminderAt(
  parsed: Pick<QuickAddParse, "due" | "time">,
  today: string,
): string | null {
  if (parsed.time === null) return null;
  return `${parsed.due ?? today}T${parsed.time}`;
}

/**
 * Put a removed chip's text back at the end of the title. The chip is the only
 * record of what was taken out, so this is exact rather than a re-parse.
 */
export function restoreParsedPart(title: string, text: string): string {
  const trimmed = title.trim();
  return trimmed.length === 0 ? text : `${trimmed} ${text}`;
}

// Dashboard helpers: today-at-a-glance pure computations. Pages load
// rows through the repos and hand them here — no driver, no SQL.

import type { DayEntry } from "./budget.ts";
import { warrantyEndDate } from "./business.ts";
import { addDays } from "./dates.ts";
import { noteExcerpt } from "./notes.ts";

/** The upcoming horizon every "coming up" card shares. */
export const TODAY_HORIZON_DAYS = 14;

/**
 * Rules due on or before `today + days`, soonest due first.
 *
 * Overdue rules are included — a bill that was due yesterday is the most
 * urgent thing on Today, not something the horizon may exclude — so they sort
 * to the front. The caller passes rows from `listRecurring(false)`, which
 * already excludes inactive rules; this stays a pure function over them, like
 * everything else in this module.
 */
export function upcomingRecurring<T extends { next_due_date: string }>(
  rules: T[],
  today: string,
  days = TODAY_HORIZON_DAYS,
): T[] {
  const horizon = addDays(today, days);
  return rules
    .filter((r) => r.next_due_date <= horizon)
    .sort((a, b) =>
      a.next_due_date < b.next_due_date
        ? -1
        : a.next_due_date > b.next_due_date
          ? 1
          : 0,
    );
}

/** Today's money in/out from the daily entry list. */
export function dayMoneyTotals(entries: DayEntry[]): {
  incomeCents: number;
  expenseCents: number;
} {
  let incomeCents = 0;
  let expenseCents = 0;
  for (const e of entries) {
    if (e.kind === "income") incomeCents += e.amount_cents;
    else expenseCents += e.amount_cents;
  }
  return { incomeCents, expenseCents };
}

/** One row of the On This Day card: something written on today's day before. */
export interface OnThisDayItem {
  kind: "journal" | "note";
  /** The row's own id, in the table its kind names. */
  id: number;
  /** The day it was written, `yyyy-mm-dd` — what the ordering reads. */
  date: string;
  /** Its year, four digits: the one label the row always shows. */
  year: string;
  /** A note's title, or `""` — a journal entry has none. */
  title: string;
  /** A short plain-text head of the body, for the second line. */
  excerpt: string;
}

/** Characters one On This Day excerpt may occupy — a card line, not a list row. */
export const ON_THIS_DAY_EXCERPT_CHARS = 90;

/**
 * Journal entries and notes written on today's month-day in an EARLIER year,
 * newest year first — the On This Day card.
 *
 * The year test is strict on purpose: today's own entry and note are what the
 * Journal and Notes pages are already showing, so resurfacing them would be the
 * one row that tells the reader nothing. Comparing the `yyyy` prefix rather
 * than `date < today` is what makes it a fact about the YEAR: a row written
 * earlier today is not "from an earlier year".
 *
 * February 29th falls out of the same rule rather than needing one: only a leap
 * year can hold a `02-29` row, so it matches on a leap day today and never on
 * the 28th or the 1st of March — no clamping, no invented date.
 *
 * Both lists arrive already filtered by the repositories (same month-day,
 * earlier, newest first); the merge only has to place the two kinds in one
 * order and cut the excerpt. Deliberately no `limit` parameter: the caller
 * bounds the read, and a second cap here would be a second place to disagree
 * about how much "on this day" means.
 */
export function onThisDay(
  journal: { id: number; entry_date: string; content: string }[],
  notes: { id: number; title: string; content: string; created_at: string }[],
  today: string,
  maxChars = ON_THIS_DAY_EXCERPT_CHARS,
): OnThisDayItem[] {
  const monthDay = today.slice(5, 10);
  const year = today.slice(0, 4);
  const isEarlier = (date: string): boolean =>
    date.slice(5, 10) === monthDay && date.slice(0, 4) < year;
  const items: OnThisDayItem[] = [];
  for (const entry of journal) {
    if (!isEarlier(entry.entry_date)) continue;
    items.push({
      kind: "journal",
      id: entry.id,
      date: entry.entry_date,
      year: entry.entry_date.slice(0, 4),
      title: "",
      excerpt: noteExcerpt(entry.content, maxChars),
    });
  }
  for (const note of notes) {
    if (!isEarlier(note.created_at)) continue;
    items.push({
      kind: "note",
      id: note.id,
      date: note.created_at,
      year: note.created_at.slice(0, 4),
      title: note.title,
      excerpt: noteExcerpt(note.content, maxChars),
    });
  }
  // Newest year first; within one day the journal entry (one per day, so it
  // is the day's own record) before that day's notes, then the later note id
  // first. Never by id ACROSS the two tables: those are independent
  // sequences, so an id comparison between a note and an entry would reorder
  // two loads of the same data.
  items.sort((a, b) =>
    a.date !== b.date
      ? a.date < b.date
        ? 1
        : -1
      : a.kind !== b.kind
        ? a.kind === "journal"
          ? -1
          : 1
        : b.id - a.id,
  );
  return items;
}

export interface ExpiringWarranty {
  id: number;
  title: string;
  endDate: string;
}

/**
 * Jobs whose warranty ends within `days` of today (still covered — lapsed
 * and warranty-less jobs excluded), soonest end first
 */
export function expiringWarranties(
  jobs: {
    id: number;
    title: string;
    job_date: string;
    warranty_days: number | null;
  }[],
  today: string,
  days = 14,
): ExpiringWarranty[] {
  const out: ExpiringWarranty[] = [];
  const horizon = addDays(today, days);
  for (const j of jobs) {
    const end = warrantyEndDate(j);
    if (end === null || end < today || end > horizon) continue;
    out.push({ id: j.id, title: j.title, endDate: end });
  }
  out.sort((a, b) =>
    a.endDate < b.endDate ? -1 : a.endDate > b.endDate ? 1 : 0,
  );
  return out;
}

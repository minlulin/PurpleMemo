// The weekly review: a read-only summary of the last seven days — the journal
// entries written, the tasks finished, the habit check-ins, and money in and
// out.
//
// Aggregation only: every number here is a count or a sum of rows the repos
// already hold. Nothing is stored and no column is added — and the one place
// that shows is the tasks count, because `tasks` records no completion
// stamp: a finished task is read through the due date it was completed for.
// A task finished with no due date is therefore not in the count, which is
// the honest reading of the columns there are rather than a number invented
// from the `done` flag alone.

import { addDays } from "./dates.ts";

/** The window's length: a week, today included. */
export const WEEK_REVIEW_DAYS = 7;

/**
 * Half-open `[from, to)` bounds for the last seven days, ending today.
 *
 * Half-open for the same reason `dates.ts` month ranges are: `>= from AND
 * < to` is index-friendly, and a single comparison per edge cannot
 * double-count the edges. `to` is TOMORROW, so today's own rows count and
 * tomorrow's do not.
 */
export function weekReviewWindow(today: string): { from: string; to: string } {
  return {
    from: addDays(today, -(WEEK_REVIEW_DAYS - 1)),
    to: addDays(today, 1),
  };
}

/** What the repos loaded for the window, plus every done check-in date. */
export interface WeekReviewCounts {
  entries: number;
  tasksDone: number;
  incomeCents: number;
  expenseCents: number;
  /**
   * Every done check-in date the habits hold, over ALL time: the window is
   * applied here rather than in a second query per habit, because
   * `habitProgressList` already carries each habit's dates.
   */
  checkInDates: readonly string[];
}

/** The card's numbers, with the window they describe. */
export interface WeeklyReview {
  from: string;
  to: string;
  days: number;
  entries: number;
  tasksDone: number;
  checkIns: number;
  incomeCents: number;
  expenseCents: number;
}

/** Count the check-in dates that fall inside `[from, to)`. */
export function checkInsInWindow(
  dates: readonly string[],
  from: string,
  to: string,
): number {
  let count = 0;
  for (const date of dates) {
    if (date >= from && date < to) count += 1;
  }
  return count;
}

/** The card's summary: the window's bounds and every number in it. */
export function weeklyReview(
  today: string,
  counts: WeekReviewCounts,
): WeeklyReview {
  const { from, to } = weekReviewWindow(today);
  return {
    from,
    to,
    days: WEEK_REVIEW_DAYS,
    entries: counts.entries,
    tasksDone: counts.tasksDone,
    checkIns: checkInsInWindow(counts.checkInDates, from, to),
    incomeCents: counts.incomeCents,
    expenseCents: counts.expenseCents,
  };
}

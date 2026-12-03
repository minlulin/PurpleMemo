// The weekly review's window: a half-open seven-day span ending today, and
// the check-in count that applies it.

import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  checkInsInWindow,
  WEEK_REVIEW_DAYS,
  weeklyReview,
  weekReviewWindow,
} from "./weeklyReview.ts";

test("the window is the last seven days, today included", () => {
  assert.equal(WEEK_REVIEW_DAYS, 7);
  assert.deepEqual(weekReviewWindow("2026-12-03"), {
    from: "2026-11-27",
    to: "2026-12-04",
  });
  // Across a month end, and a leap day: plain day arithmetic, no clamping.
  assert.deepEqual(weekReviewWindow("2026-03-02"), {
    from: "2026-02-24",
    to: "2026-03-03",
  });
  assert.deepEqual(weekReviewWindow("2028-03-01"), {
    from: "2028-02-24",
    to: "2028-03-02",
  });
});

test("check-ins count inside the half-open window only", () => {
  const window = weekReviewWindow("2026-12-03");
  // `from` counts, `to` (tomorrow) does not: the span is half-open, so an
  // edge can never be counted twice.
  assert.equal(
    checkInsInWindow(
      ["2026-11-26", "2026-11-27", "2026-12-03", "2026-12-04"],
      window.from,
      window.to,
    ),
    2,
  );
  assert.equal(checkInsInWindow([], window.from, window.to), 0);
  // Repeated dates count once each — one check-in per habit per day, and the
  // review counts check-ins, not habits.
  assert.equal(
    checkInsInWindow(["2026-12-01", "2026-12-01"], window.from, window.to),
    2,
  );
});

test("the summary reports the window and every number it was given", () => {
  const review = weeklyReview("2026-12-03", {
    entries: 4,
    tasksDone: 3,
    incomeCents: 5000_00,
    expenseCents: 1200_00,
    checkInDates: ["2026-11-20", "2026-12-01", "2026-12-02"],
  });
  assert.deepEqual(review, {
    from: "2026-11-27",
    to: "2026-12-04",
    days: 7,
    entries: 4,
    tasksDone: 3,
    checkIns: 2,
    incomeCents: 5000_00,
    expenseCents: 1200_00,
  });
});

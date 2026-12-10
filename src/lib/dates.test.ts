import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  addDays,
  addDaysToDateTime,
  addMonths,
  addMonthsToDateTime,
  advanceDate,
  datesInMonth,
  daysBetween,
  isValidISODate,
  localISODateTime,
  monthRange,
  shiftYearMonth,
  todayLocal,
  toISODate,
  yearMonthOf,
  yearRange,
} from "./dates.ts";

test("todayLocal returns the local date as yyyy-mm-dd", () => {
  const today = todayLocal();
  assert.match(today, /^\d{4}-\d{2}-\d{2}$/);
  // Must equal the local calendar date, not UTC.
  const d = new Date();
  assert.equal(
    today,
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`,
  );
});

test("toISODate pads and does not shift to UTC", () => {
  assert.equal(toISODate(new Date(2026, 0, 5)), "2026-01-05");
  assert.equal(toISODate(new Date(2026, 11, 31)), "2026-12-31");
});

test("yearMonthOf buckets a date into yyyy-mm", () => {
  assert.equal(yearMonthOf("2026-10-09"), "2026-10");
});

test("addDays crosses month/year boundaries", () => {
  assert.equal(addDays("2026-10-30", 3), "2026-11-02");
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
});

test("addMonths clamps the day (Jan 31 + 1mo -> Feb 28)", () => {
  assert.equal(addMonths("2026-01-31", 1), "2026-02-28");
  assert.equal(addMonths("2026-02-28", 1), "2026-03-28");
  assert.equal(addMonths("2026-01-15", 13), "2027-02-15");
});

test("advanceDate steps weekly by days and longer frequencies by months", () => {
  assert.equal(advanceDate("2026-10-10", "weekly"), "2026-10-17");
  assert.equal(advanceDate("2026-10-10", "monthly"), "2026-11-10");
  assert.equal(advanceDate("2026-10-10", "quarterly"), "2027-01-10");
  assert.equal(advanceDate("2026-10-10", "yearly"), "2027-10-10");
});

test("daysBetween counts whole days", () => {
  assert.equal(daysBetween("2026-10-10", "2026-10-09"), 1);
  assert.equal(daysBetween("2026-10-09", "2026-10-10"), -1);
});

test("datesInMonth lists every day of the month oldest first", () => {
  const feb = datesInMonth("2026-02");
  assert.equal(feb.length, 28);
  assert.equal(feb[0], "2026-02-01");
  assert.equal(feb[feb.length - 1], "2026-02-28");
  assert.equal(datesInMonth("2024-02").length, 29, "leap year");
  // Years 0–99 must not borrow 1900's calendar (audit M14 / dates low).
  assert.equal(datesInMonth("0099-02").length, 28, "99 is not a leap year");
  assert.equal(datesInMonth("0004-02").length, 29, "4 is a leap year");
  assert.deepEqual(datesInMonth("bogus"), []);
});

test("localISODateTime: formats a Date as local yyyy-mm-ddTHH:mm, never UTC", () => {
  // Constructed in local time — the formatter must echo those fields back,
  // whatever the machine's timezone is (an ISO/UTC formatter would drift).
  const d = new Date(2026, 0, 5, 23, 5);
  assert.equal(localISODateTime(d), "2026-01-05T23:05");
  const late = new Date(2026, 11, 31, 0, 0);
  assert.equal(localISODateTime(late), "2026-12-31T00:00");
});

test("shiftYearMonth shifts yyyy-mm buckets", () => {
  assert.equal(shiftYearMonth("2026-01", 1), "2026-02");
  assert.equal(shiftYearMonth("2026-12", 1), "2027-01");
  assert.equal(shiftYearMonth("2026-01", -1), "2025-12");
  assert.equal(shiftYearMonth("2026-10", -3), "2026-07");
  assert.equal(shiftYearMonth("2026-10", 12), "2027-10");
});

// Month navigation lives here for every page (Budget, Habits, Journal,
// Memories), so the edge cases that once diverged between two copies are
// pinned: `new Date(y, ...)` maps years 0-99 into the 1900s, and a loose
// split used to accept "2026-6".
test("shiftYearMonth does not fall into the 1900s for small years", () => {
  assert.equal(shiftYearMonth("0050-06", 1), "0050-07");
  assert.equal(shiftYearMonth("0001-01", -1), "0000-12");
});

test("shiftYearMonth returns malformed input unchanged", () => {
  assert.equal(shiftYearMonth("bad", 1), "bad");
  assert.equal(shiftYearMonth("2026", 1), "2026");
  assert.equal(shiftYearMonth("2026-6", 1), "2026-6");
  assert.equal(shiftYearMonth("", 1), "");
});

test("addDaysToDateTime keeps yyyy-mm-ddTHH:mm format", () => {
  assert.equal(addDaysToDateTime("2026-10-10T09:30", 1), "2026-10-11T09:30");
  assert.equal(addDaysToDateTime("2026-10-10T09:30", -1), "2026-10-09T09:30");
  assert.equal(addDaysToDateTime("garbage", 1), "garbage");
});

test("addMonthsToDateTime clamps month-end", () => {
  assert.equal(addMonthsToDateTime("2026-01-31T09:00", 1), "2026-02-28T09:00");
  assert.equal(addMonthsToDateTime("2026-03-31T09:00", -1), "2026-02-28T09:00");
  assert.equal(addMonthsToDateTime("garbage", 1), "garbage");
});

test("isValidISODate accepts real calendar dates and rejects impossible ones", () => {
  assert.equal(isValidISODate("2026-10-26"), true);
  assert.equal(isValidISODate("2024-02-29"), true, "leap year");
  assert.equal(isValidISODate("2000-02-29"), true, "400-year leap year");
  assert.equal(isValidISODate("0050-06-15"), true, "small year");

  assert.equal(isValidISODate("2026-02-29"), false, "non-leap year");
  assert.equal(isValidISODate("1900-02-29"), false, "100-year non-leap");
  assert.equal(isValidISODate("2026-02-31"), false);
  assert.equal(isValidISODate("2026-04-31"), false);
  assert.equal(isValidISODate("2026-13-01"), false);
  assert.equal(isValidISODate("2026-00-10"), false);
  assert.equal(isValidISODate("2026-01-00"), false);
  assert.equal(isValidISODate("0000-01-01"), false);
  assert.equal(isValidISODate("2026-1-5"), false);
  assert.equal(isValidISODate("10/26/2026"), false);
  assert.equal(isValidISODate(""), false);
});

test("addDays and addMonths return impossible or malformed dates unchanged", () => {
  assert.equal(addDays("2026-13-45", 1), "2026-13-45");
  assert.equal(addDays("2026-02-31", 1), "2026-02-31");
  assert.equal(addMonths("2026-13-45", 1), "2026-13-45");
  assert.equal(addMonths("2026-02-31", 1), "2026-02-31");
});

// Half-open range bounds exist so SQL can use the date indexes instead of
// `substr(entry_date, 1, 7) = ?`. The `to` bound is
// exclusive, so a date on the last day of the month must still be `< to`.
test("monthRange returns half-open bounds that cover the whole month", () => {
  assert.deepEqual(monthRange("2026-01"), {
    from: "2026-01-01",
    to: "2026-02-01",
  });
  // Year rollover.
  assert.deepEqual(monthRange("2026-12"), {
    from: "2026-12-01",
    to: "2027-01-01",
  });
  // Leap February: every real date in the month is inside the range.
  assert.deepEqual(monthRange("2024-02"), {
    from: "2024-02-01",
    to: "2024-03-01",
  });
});

test("monthRange keeps decades stable", () => {
  assert.deepEqual(monthRange("0050-06"), {
    from: "0050-06-01",
    to: "0050-07-01",
  });
});

test("monthRange returns an empty range for malformed input", () => {
  for (const bad of ["", "bad", "2026", "2026-6", "2026-13", "2026-00"]) {
    const { from, to } = monthRange(bad);
    assert.equal(from, to, `${bad} must match nothing`);
  }
});

test("yearRange returns half-open bounds that cover the whole year", () => {
  assert.deepEqual(yearRange("2026"), {
    from: "2026-01-01",
    to: "2027-01-01",
  });
  assert.deepEqual(yearRange("1999"), {
    from: "1999-01-01",
    to: "2000-01-01",
  });
});

test("yearRange returns an empty range for malformed input", () => {
  for (const bad of ["", "bad", "2026-01", "26", "20266"]) {
    const { from, to } = yearRange(bad);
    assert.equal(from, to, `${bad} must match nothing`);
  }
});

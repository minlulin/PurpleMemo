// The month grid's rules are the ones that break silently: a first-day offset
// that is off by one shifts a whole month, and a leap year that is assumed
// drops 29 February. Both are pinned here, along with the holiday overlay
// reuse and the day summaries the day list reads.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  buildCalendarMonth,
  type CalendarSource,
  calendarDayHabits,
  calendarDaySummary,
  calendarDayTasks,
  isCalendarMonth,
} from "./calendar.ts";

function source(overrides: Partial<CalendarSource> = {}): CalendarSource {
  return {
    tasks: [],
    journalDates: [],
    habitCheckIns: [],
    money: [],
    water: [],
    waterGoalMl: null,
    ...overrides,
  };
}

/** The dated cells of a month, in grid order. */
function dates(yearMonth: string, src = source()): string[] {
  return buildCalendarMonth(yearMonth, src)
    .flat()
    .filter((cell): cell is { date: string; summary: never } => cell !== null)
    .map((cell) => cell.date);
}

test("a month starts on its real weekday and every week has seven cells", () => {
  // 2026-01-01 is a Thursday, so January opens with four blanks.
  const january = buildCalendarMonth("2026-01", source());
  assert.equal(january[0]?.[0], null);
  assert.equal(january[0]?.[4]?.date, "2026-01-01");
  assert.equal(january.length, 5);
  for (const week of january) assert.equal(week.length, 7);

  // 2026-11-01 is a Sunday: no leading blank at all.
  const november = buildCalendarMonth("2026-11", source());
  assert.equal(november[0]?.[0]?.date, "2026-11-01");
  assert.equal(dates("2026-11").length, 30);
});

test("February holds 28 days in a common year and 29 in a leap year", () => {
  assert.equal(dates("2026-02").length, 28);
  assert.equal(dates("2028-02").length, 29);
  assert.ok(dates("2028-02").includes("2028-02-29"));
  assert.ok(!dates("2027-02").includes("2027-02-29"));
});

test("a month ending on Saturday needs no padding, and one ending mid-week is padded", () => {
  // 2026-02-28 is a Saturday: four whole weeks, no trailing blank.
  const february = buildCalendarMonth("2026-02", source());
  assert.equal(february.length, 4);
  assert.equal(february[3]?.[6]?.date, "2026-02-28");

  // 2026-12-31 is a Thursday, so December's last row carries two blanks.
  const december = buildCalendarMonth("2026-12", source());
  const last = december[december.length - 1];
  assert.equal(last?.[4]?.date, "2026-12-31");
  assert.equal(last?.[5], null);
  assert.equal(last?.[6], null);
});

test("a month boundary across a year produces both months", () => {
  assert.equal(dates("2026-12")[0], "2026-12-01");
  assert.equal(dates("2027-01")[0], "2027-01-01");
  assert.equal(dates("2027-01").length, 31);
});

test("an invalid month builds no grid instead of a wrong one", () => {
  assert.deepEqual(buildCalendarMonth("2026-13", source()), []);
  assert.deepEqual(buildCalendarMonth("2026-1", source()), []);
  assert.deepEqual(buildCalendarMonth("", source()), []);
  assert.equal(isCalendarMonth("2026-12"), true);
  assert.equal(isCalendarMonth("2026-13"), false);
});

test("the Myanmar overlay is looked up through the built-in list", () => {
  const october = buildCalendarMonth("2026-10", source())
    .flat()
    .filter((cell) => cell !== null);
  const thadingyut = october.find((cell) => cell.date === "2026-10-25");
  assert.deepEqual(
    thadingyut?.summary.holidays.map((day) => day.kind),
    ["holiday"],
  );
  // An ordinary day in the same month carries no mark at all, so the overlay
  // is a lookup and not a month-wide flag.
  const ordinary = october.find((cell) => cell.date === "2026-10-14");
  assert.deepEqual(ordinary?.summary.holidays, []);

  // A full-moon-only day is marked as one: 29 July has no public holiday.
  assert.deepEqual(
    calendarDaySummary("2026-07-29", source()).holidays.map((day) => day.kind),
    ["fullMoon"],
  );

  // 2 March 2026 carries both marks, the one day the list does that.
  const march = calendarDaySummary("2026-03-02", source());
  assert.deepEqual(
    march.holidays.map((day) => day.kind),
    ["holiday", "fullMoon"],
  );
  assert.deepEqual(calendarDaySummary("2026-06-15", source()).holidays, []);
});

test("a day counts tasks, journal, check-ins and money", () => {
  const src = source({
    tasks: [
      { id: 2, title: "Pay bill", due_date: "2026-12-05" },
      { id: 1, title: "Call", due_date: "2026-12-05" },
      { id: 3, title: "Later", due_date: "2026-12-09" },
      { id: 4, title: "No date", due_date: null },
    ],
    journalDates: ["2026-12-05"],
    habitCheckIns: [
      { date: "2026-12-05", habitName: "Walk" },
      { date: "2026-12-05", habitName: "Read" },
      { date: "2026-12-06", habitName: "Walk" },
    ],
    money: [
      { date: "2026-12-05", incomeCents: 5000, expenseCents: 1200 },
      { date: "2026-12-05", incomeCents: 3000, expenseCents: 0 },
      { date: "2026-12-06", incomeCents: 0, expenseCents: 700 },
    ],
    water: [
      { date: "2026-12-05", totalMl: 1000 },
      { date: "2026-12-05", totalMl: 900 },
    ],
    waterGoalMl: 1800,
  });

  const day = calendarDaySummary("2026-12-05", src);
  assert.equal(day.taskCount, 2);
  assert.equal(day.hasJournal, true);
  assert.equal(day.habitCount, 2);
  assert.equal(day.incomeCents, 8000);
  assert.equal(day.expenseCents, 1200);
  assert.equal(day.waterTotalMl, 1900);
  assert.equal(day.waterGoalMet, true);

  assert.deepEqual(calendarDayTasks("2026-12-05", src), [
    { id: 1, title: "Call" },
    { id: 2, title: "Pay bill" },
  ]);
  assert.deepEqual(calendarDayHabits("2026-12-05", src), ["Read", "Walk"]);
});

test("the water goal is only met when one exists", () => {
  const src = source({
    water: [{ date: "2026-12-05", totalMl: 2500 }],
    waterGoalMl: null,
  });
  assert.equal(calendarDaySummary("2026-12-05", src).waterGoalMet, false);

  const below = source({
    water: [{ date: "2026-12-05", totalMl: 500 }],
    waterGoalMl: 1800,
  });
  assert.equal(calendarDaySummary("2026-12-05", below).waterGoalMet, false);
});

test("an empty month is still a full grid of empty days", () => {
  const weeks = buildCalendarMonth("2026-09", source());
  const cells = weeks.flat().filter((cell) => cell !== null);
  assert.equal(cells.length, 30);
  assert.ok(
    cells.every(
      (cell) =>
        cell !== null &&
        cell.summary.taskCount === 0 &&
        !cell.summary.hasJournal &&
        cell.summary.habitCount === 0 &&
        cell.summary.incomeCents === 0 &&
        cell.summary.expenseCents === 0 &&
        cell.summary.waterTotalMl === 0 &&
        !cell.summary.waterGoalMet &&
        cell.summary.holidays.length === 0,
    ),
  );
});

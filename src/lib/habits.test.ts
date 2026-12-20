import { strict as assert } from "node:assert";
import { test } from "node:test";

import type { BatchStatement } from "../data/driver.ts";
import { createMockDriver } from "../data/mock-driver.ts";
import { at } from "../test-utils.ts";
import { addDays } from "./dates.ts";
import {
  bestStreak,
  createHabitsRepo,
  currentStreak,
  dueOn,
  isoWeekday,
  parseSchedule,
  strengthScore,
  weekProgress,
} from "./habits.ts";

test("currentStreak counts consecutive days ending today", () => {
  const dates = [
    "2026-10-06",
    "2026-10-07",
    "2026-10-08",
    "2026-10-09",
    "2026-10-10",
  ];
  assert.equal(currentStreak(dates, "2026-10-10"), 5);
});

test("currentStreak survives today not logged yet (streak not broken)", () => {
  const dates = ["2026-10-08", "2026-10-09"];
  assert.equal(currentStreak(dates, "2026-10-10"), 2);
});

test("currentStreak breaks on a gap", () => {
  const dates = ["2026-10-01", "2026-10-02", "2026-10-08", "2026-10-09"];
  assert.equal(currentStreak(dates, "2026-10-10"), 2);
});

test("currentStreak is 0 when yesterday and today are both missed", () => {
  assert.equal(currentStreak(["2026-10-01"], "2026-10-10"), 0);
});

test("bestStreak finds the longest consecutive run ever", () => {
  const dates = [
    "2026-01-01",
    "2026-01-02",
    "2026-01-03",
    "2026-01-04", // run of 4
    "2026-02-01",
    "2026-02-02", // run of 2
  ];
  assert.equal(bestStreak(dates), 4);
  assert.equal(bestStreak([]), 0);
  assert.equal(bestStreak(["2026-05-05"]), 1);
});

test("weekProgress maps the 7 days ending today to done/not", () => {
  const dates = ["2026-10-09", "2026-10-10"];
  const week = weekProgress(dates, "2026-10-10");
  assert.equal(week.length, 7);
  assert.equal(at(week, 0, "week").date, "2026-10-04");
  assert.equal(at(week, 6, "week").date, "2026-10-10");
  assert.deepEqual(
    week.map((d) => d.done),
    [false, false, false, false, false, true, true],
  );
});

// -- Schedules, skips and the strength score (schema v17) --------------------

test("a schedule reads back from its columns, normalised", () => {
  // Every habit that predates v17 is daily, and so is anything unreadable —
  // the kind the app had before is the safe reading of a broken column.
  assert.deepEqual(parseSchedule({}), {
    kind: "daily",
    days: [],
    timesPerWeek: 1,
  });
  assert.equal(parseSchedule({ schedule_kind: "monthly" }).kind, "daily");
  // A "certain days" habit with no readable day would never be due again,
  // so it falls back to daily rather than being stored that way.
  assert.equal(
    parseSchedule({ schedule_kind: "weekdays", schedule_days: "" }).kind,
    "daily",
  );
  assert.deepEqual(
    parseSchedule({ schedule_kind: "weekdays", schedule_days: "5,1,9,x,5" }),
    { kind: "weekdays", days: [1, 5], timesPerWeek: 1 },
  );
  assert.deepEqual(
    parseSchedule({ schedule_kind: "weekly", weekly_target: 12 }),
    { kind: "weekly", days: [], timesPerWeek: 7 },
  );
  assert.equal(
    parseSchedule({ schedule_kind: "weekly", weekly_target: 0 }).timesPerWeek,
    1,
  );
});

test("a check-in is due until the day is answered", () => {
  const daily = parseSchedule({ schedule_kind: "daily" });
  assert.equal(dueOn(daily, "2026-12-03", []), true);
  assert.equal(
    dueOn(daily, "2026-12-03", [
      { date: "2026-12-03", done: true, skipped: false, amount: 0 },
    ]),
    false,
    "a check-in answers the day",
  );
  assert.equal(
    dueOn(daily, "2026-12-03", [
      { date: "2026-12-03", done: false, skipped: true, amount: 0 },
    ]),
    false,
    "a skip answers the day too — no penalty and no second ask",
  );
  // 2026-12-03 is a Thursday (ISO 4).
  assert.equal(isoWeekday("2026-12-03"), 4);
  const weekdays = parseSchedule({
    schedule_kind: "weekdays",
    schedule_days: "1,4",
  });
  assert.equal(dueOn(weekdays, "2026-12-03", []), true);
  assert.equal(
    dueOn(weekdays, "2026-12-04", []),
    false,
    "Friday is not chosen",
  );
});

test("a weekly habit is due until its week holds enough answers", () => {
  const weekly = parseSchedule({ schedule_kind: "weekly", weekly_target: 2 });
  // The week of Thursday 2026-12-03 runs Monday 2026-11-30 to Sunday.
  assert.equal(dueOn(weekly, "2026-12-02", []), true);
  const one = [{ date: "2026-12-01", done: true, skipped: false, amount: 0 }];
  assert.equal(dueOn(weekly, "2026-12-02", one), true, "one of two so far");
  const two = [
    ...one,
    { date: "2026-12-02", done: false, skipped: true, amount: 0 },
  ];
  assert.equal(
    dueOn(weekly, "2026-12-03", two),
    false,
    "two answers — a skip counts — and the week is done",
  );
  // A new week asks again.
  assert.equal(dueOn(weekly, "2026-12-07", two), true);
});

test("a skip neither counts nor breaks the streak", () => {
  const dates = ["2026-11-29", "2026-11-30"];
  const skips = ["2026-12-01", "2026-12-02", "2026-12-03"];
  assert.equal(
    currentStreak(dates, "2026-12-03"),
    0,
    "three unlogged days after the run end it",
  );
  assert.equal(
    currentStreak(dates, "2026-12-03", skips),
    2,
    "a skipped day steps over the day without counting it, so the run survives",
  );
  // The skipped days join the run between two check-ins for the best streak.
  assert.equal(bestStreak([...dates, "2026-12-04"], skips), 3);
});

test("strength rises with a check-in, decays a day at a time, skips cost nothing", () => {
  const habit = {
    created_at: "2026-11-04",
    schedule_kind: "daily",
    schedule_days: "",
    weekly_target: null,
    target_amount: 0,
  };
  const today = "2026-12-03";
  const done = (date: string) => ({
    date,
    done: true,
    skipped: false,
    amount: 0,
  });
  // Thirty days of nothing: the window asks for every one of them.
  assert.equal(strengthScore(habit, [], today), 0);
  // One check-in is one day of thirty, and it raises the number at once.
  assert.equal(strengthScore(habit, [done("2026-12-03")], today), 3);
  // 29 of 30 days: a single miss costs a little, not everything — the whole
  // point of the score over a streak.
  const many: {
    date: string;
    done: boolean;
    skipped: boolean;
    amount: number;
  }[] = [];
  for (let date = "2026-11-04"; date < today; date = addDays(date, 1)) {
    many.push(done(date));
  }
  assert.equal(strengthScore(habit, many, today), 97);
  assert.equal(strengthScore(habit, [...many, done(today)], today), 100);
  // Every day skipped: answered, never missed.
  const skips = many.map((log) => ({ ...log, done: false, skipped: true }));
  assert.equal(strengthScore(habit, skips, today), 97);
  // Nothing is expected before the habit existed: a day before it was
  // created has no window to score.
  assert.equal(strengthScore(habit, [], "2026-11-03"), 100);
  // Created today, one day IS expected — it is due today.
  assert.equal(strengthScore(habit, [], "2026-11-04"), 0);
});

test("a measurable check-in earns partial credit toward its target", () => {
  const habit = {
    created_at: "2026-12-02",
    schedule_kind: "daily",
    schedule_days: "",
    weekly_target: null,
    target_amount: 20,
  };
  const today = "2026-12-03";
  // Two days asked for: half of one day's target is 10/20 of one of them.
  assert.equal(
    strengthScore(
      habit,
      [{ date: today, done: true, skipped: false, amount: 10 }],
      today,
    ),
    25,
  );
  assert.equal(
    strengthScore(
      habit,
      [{ date: today, done: true, skipped: false, amount: 20 }],
      today,
    ),
    50,
  );
  // More than the target is not more than a full day.
  assert.equal(
    strengthScore(
      habit,
      [{ date: today, done: true, skipped: false, amount: 99 }],
      today,
    ),
    50,
  );
});

// The batch methods that replaced the per-habit fan-out. The
// pages and the share ticker both paid 2-3 queries PER HABIT for progress and
// dates; these tests pin the replacement shape: one habits read, one log read,
// and the full dates a calendar grid needs coming back with the same call.

test("habitProgressList: all habits, progress and dates in two queries", async () => {
  const driver = createMockDriver({
    results: [
      [
        { id: 1, name: "Run", created_at: "2026-01-01" },
        { id: 2, name: "Read", created_at: "2026-01-01" },
      ],
      [
        { habit_id: 1, log_date: "2026-10-09" },
        { habit_id: 1, log_date: "2026-10-10" },
        { habit_id: 2, log_date: "2026-10-01" },
      ],
    ],
  });
  const habits = createHabitsRepo(driver);
  const rows = await habits.habitProgressList("2026-10-10");

  assert.equal(
    driver.callsTo("query").length,
    2,
    "two habits must cost two queries total, not two each",
  );
  assert.equal(rows.length, 2);

  const first = at(rows, 0, "rows");
  assert.equal(first.habit.name, "Run");
  assert.equal(first.current, 2, "streak through today");
  assert.equal(first.best, 2);
  assert.deepEqual(first.dates, ["2026-10-09", "2026-10-10"]);
  assert.equal(first.week.length, 7);
  assert.equal(at(first.week, 6, "week").done, true);

  const second = at(rows, 1, "rows");
  assert.equal(second.current, 0, "a gap breaks the streak");
  assert.equal(second.best, 1);
  assert.deepEqual(second.dates, ["2026-10-01"]);

  // The log read is scoped to the ids the habits read returned.
  const logCall = at(driver.callsTo("query"), 1, "query calls");
  const [, params] = logCall.args as [string, unknown[]];
  assert.deepEqual(params, [1, 2], "habit ids, in list order");
});

test("habitProgressList: a limit caps the habit list, never the dates", async () => {
  const driver = createMockDriver({
    results: [
      [{ id: 7, name: "Run", created_at: "2026-01-01" }],
      [
        { habit_id: 7, log_date: "2026-09-01" },
        { habit_id: 7, log_date: "2026-10-10" },
      ],
    ],
  });
  const habits = createHabitsRepo(driver);
  const rows = await habits.habitProgressList("2026-10-10", 20);

  const [listSql, listParams] = at(driver.callsTo("query"), 0, "query calls")
    .args as [string, unknown[]];
  assert.match(listSql, /LIMIT \?/, "the cap belongs on the habits read");
  assert.deepEqual(listParams, [20]);
  // Streaks need the habit's whole history: the log read keeps every date.
  assert.deepEqual(at(rows, 0, "rows").dates, ["2026-09-01", "2026-10-10"]);
  assert.equal(
    at(rows, 0, "rows").current,
    1,
    "history is not truncated by the cap",
  );
});

// -- A measurable check-in (the phone's amount field) ------------------------

test("markDoneByUid inserts a check-in by habit UID and never toggles", async () => {
  const driver = createMockDriver({
    results: [[{ id: 5, uid: "habit-uid-5" }], [], [{ uid: "habit-uid-5" }]],
  });
  assert.equal(
    await createHabitsRepo(driver).markDoneByUid("habit-uid-5", "2026-12-03"),
    true,
  );
  const statements = at(driver.callsTo("batch"), 0, "batch")
    .args[0] as BatchStatement[];
  assert.match(String(statements[0]?.sql), /INSERT INTO habit_logs/);
  assert.match(String(statements[0]?.sql), /VALUES \(\?, \?, 1, 0, 0, \?\)/);
  assert.deepEqual(statements[0]?.params?.slice(0, 2), [5, "2026-12-03"]);
  const op = statements.find((s) =>
    /INSERT INTO sync_outbox/.test(String(s.sql)),
  );
  assert.ok(op, "the check-in carries its sync op in the same batch");
  assert.ok(String(op.params).includes("habit-uid-5"));
});

test("markDoneByUid: an existing check-in or skip is a no-op, replay never deletes", async () => {
  for (const existing of [
    {
      id: 9,
      habit_id: 5,
      log_date: "2026-12-03",
      done: 1,
      skipped: 0,
      amount: 0,
      uid: "log-uid-9",
    },
    {
      id: 9,
      habit_id: 5,
      log_date: "2026-12-03",
      done: 0,
      skipped: 1,
      amount: 0,
      uid: "log-uid-9",
    },
  ]) {
    const driver = createMockDriver({
      results: [[{ id: 5, uid: "habit-uid-5" }], [existing]],
    });
    assert.equal(
      await createHabitsRepo(driver).markDoneByUid("habit-uid-5", "2026-12-03"),
      false,
      "already answered writes nothing and says so, so no done notice shows",
    );
    assert.deepEqual(
      driver.callsTo("batch"),
      [],
      "one row per day, never deleted",
    );
  }
});

test("markDoneByUid: a deleted habit is a harmless no-op", async () => {
  const driver = createMockDriver({ results: [[]] });
  assert.equal(
    await createHabitsRepo(driver).markDoneByUid(
      "habit-uid-gone",
      "2026-12-03",
    ),
    false,
  );
  assert.deepEqual(driver.callsTo("batch"), []);
  assert.equal(driver.callsTo("query").length, 1);
});

test("logAmount inserts the amount instead of a zero check-in", async () => {
  // getLog finds no row, then readRowUid resolves the habit's uid.
  const driver = createMockDriver({ results: [[], [{ uid: "habit-uid" }]] });
  const habits = createHabitsRepo(driver);
  await habits.logAmount(1, "2026-12-03", 12);

  const statements = at(driver.callsTo("batch"), 0, "batch")
    .args[0] as BatchStatement[];
  const insert = at(statements, 0, "statements");
  assert.match(insert.sql, /INSERT INTO habit_logs/);
  assert.deepEqual(insert.params?.slice(0, 3), [1, "2026-12-03", 12]);
  // The change travels to the peer with the same amount on it.
  const fields = statements
    .flatMap((statement) => statement.params ?? [])
    .filter(
      (param): param is string =>
        typeof param === "string" && param.includes('"amount"'),
    );
  assert.ok(
    fields.some((value) => value.includes('"amount":12')),
    "the outbox op carries the amount",
  );
});

test("logAmount corrects an existing day's amount instead of adding a row", async () => {
  const driver = createMockDriver({
    results: [[{ id: 9, uid: "log-uid" }], [{ uid: "habit-uid" }]],
  });
  const habits = createHabitsRepo(driver);
  await habits.logAmount(1, "2026-12-03", 7);

  const statements = at(driver.callsTo("batch"), 0, "batch")
    .args[0] as BatchStatement[];
  const update = at(statements, 0, "statements");
  assert.match(update.sql, /UPDATE habit_logs SET done = 1/);
  assert.deepEqual(update.params, [7, 9]);
});

test("updateHabit writes name, schedule and target in one update", async () => {
  const driver = createMockDriver({ results: [[{ uid: "habit-uid" }]] });
  const habits = createHabitsRepo(driver);
  await habits.updateHabit(
    1,
    "Read",
    { kind: "weekdays", days: [1, 3], timesPerWeek: 2 },
    20,
  );
  const statements = at(driver.callsTo("batch"), 0, "batch")
    .args[0] as BatchStatement[];
  const update = at(statements, 0, "statements");
  assert.match(update.sql, /UPDATE habits SET name = \?/);
  assert.equal(update.params?.[0], "Read");
  assert.equal(update.params?.at(-1), 1);
});

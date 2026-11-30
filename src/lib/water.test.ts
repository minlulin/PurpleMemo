import { strict as assert } from "node:assert";
import { test } from "node:test";

import { createMockDriver } from "../data/mock-driver.ts";
import {
  createWaterRepo,
  DEFAULT_WATER_SETTINGS,
  dailyGoalMl,
  goalMet,
  MAX_DRINK_ML,
  parseWaterSettings,
  progressFraction,
  round100,
  type WaterSettings,
  wakeWindowInvalid,
  waterReminderSchedule,
} from "./water.ts";

function settings(patch: Partial<WaterSettings> = {}): WaterSettings {
  return { ...DEFAULT_WATER_SETTINGS, ...patch };
}

// -- The formula -------------------------------------------------------------

test("round100 rounds to the nearest 100 ml, half up", () => {
  assert.equal(round100(2449), 2400);
  assert.equal(round100(2450), 2500);
  assert.equal(round100(2451), 2500);
  assert.equal(round100(0), 0);
});

test("dailyGoalMl is weight x 35 rounded to 100 ml", () => {
  // 70 kg -> 2450 ml, which the half-up rule rounds to 2500; 68 kg -> 2380 -> 2400.
  assert.equal(dailyGoalMl(settings({ weightKg: 70 })), 2500);
  assert.equal(dailyGoalMl(settings({ weightKg: 68 })), 2400);
});

test("the hot-climate toggle adds 15% before rounding", () => {
  // 70 * 35 * 1.15 = 2817.5 -> 2800.
  assert.equal(dailyGoalMl(settings({ weightKg: 70, hotClimate: true })), 2800);
  // 60 * 35 * 1.15 = 2415 -> 2400 (not 2400 from rounding the base first).
  assert.equal(dailyGoalMl(settings({ weightKg: 60, hotClimate: true })), 2400);
});

test("a manual override always wins, formula or not", () => {
  assert.equal(
    dailyGoalMl(settings({ weightKg: 70, goalOverrideMl: 1800 })),
    1800,
  );
  assert.equal(
    dailyGoalMl(settings({ goalOverrideMl: 2000, hotClimate: true })),
    2000,
  );
  assert.equal(
    dailyGoalMl(settings({ weightKg: 70, goalOverrideMl: null })),
    2500,
  );
});

test("an unset weight leaves the goal unknown, not zero", () => {
  assert.equal(dailyGoalMl(settings()), null);
  assert.equal(dailyGoalMl(settings({ weightKg: 0 })), null);
});

// -- Progress ----------------------------------------------------------------

test("progressFraction fills 0..1 and clamps", () => {
  assert.equal(progressFraction(0, 2450), 0);
  assert.equal(progressFraction(1225, 2450), 0.5);
  assert.equal(progressFraction(2450, 2450), 1);
  assert.equal(progressFraction(4000, 2450), 1);
  assert.equal(progressFraction(500, null), 0);
  assert.equal(progressFraction(Number.NaN, 2450), 0);
});

test("goalMet is false without a goal and true at or above it", () => {
  assert.equal(goalMet(2450, 2450), true);
  assert.equal(goalMet(2449, 2450), false);
  assert.equal(goalMet(0, null), false);
  assert.equal(goalMet(5000, null), false);
});

// -- Stored settings ---------------------------------------------------------

test("parseWaterSettings defaults everything unreadable", () => {
  assert.deepEqual(parseWaterSettings({}), DEFAULT_WATER_SETTINGS);
  const parsed = parseWaterSettings({
    weightKg: "70",
    hotClimate: "yes",
    cupSizeMl: -5,
    wakeStart: "25:00",
    wakeEnd: "22:30",
    intervalHours: 0,
    remindersEnabled: "on",
  });
  assert.equal(parsed.weightKg, null);
  assert.equal(parsed.hotClimate, false);
  assert.equal(parsed.cupSizeMl, 250);
  assert.equal(parsed.wakeStart, "07:00");
  assert.equal(parsed.wakeEnd, "22:30");
  assert.equal(parsed.intervalHours, 2, "zero is nonsense, so it defaults");
  assert.equal(parsed.remindersEnabled, null);
});

test("parseWaterSettings keeps the values it can trust", () => {
  const parsed = parseWaterSettings({
    weightKg: 72.5,
    hotClimate: true,
    goalOverrideMl: 3000,
    cupSizeMl: 300,
    wakeStart: "06:30",
    wakeEnd: "21:00",
    intervalHours: 1.5,
    remindersEnabled: false,
  });
  assert.deepEqual(parsed, {
    weightKg: 72.5,
    hotClimate: true,
    goalOverrideMl: 3000,
    cupSizeMl: 300,
    wakeStart: "06:30",
    wakeEnd: "21:00",
    intervalHours: 1.5,
    remindersEnabled: false,
  });
});

test("an inverted wake window falls back to the default one", () => {
  // From 22:00 to 07:00 reads like "overnight", but it closes the window for
  // the whole day: keeping it would silence every reminder while the toggle
  // still said "on". A hand-edited row is normalised, not honoured.
  assert.equal(wakeWindowInvalid("07:00", "22:00"), false);
  assert.equal(wakeWindowInvalid("22:00", "07:00"), true);
  assert.equal(wakeWindowInvalid("09:00", "09:00"), true);
  for (const [start, end] of [
    ["22:00", "07:00"],
    ["09:00", "09:00"],
  ] as const) {
    const parsed = parseWaterSettings({ wakeStart: start, wakeEnd: end });
    assert.equal(parsed.wakeStart, DEFAULT_WATER_SETTINGS.wakeStart);
    assert.equal(parsed.wakeEnd, DEFAULT_WATER_SETTINGS.wakeEnd);
    assert.equal(
      waterReminderSchedule({
        settings: parsed,
        now: "2026-11-29T10:00",
        logsToday: [],
        totalMl: 0,
        goalMl: 2450,
      })?.slot,
      "2026-11-29T09:00",
      "the normalised window must keep reminding",
    );
  }
});

// -- The schedule ------------------------------------------------------------

const schedule = (
  patch: Partial<WaterSettings>,
  now: string,
  logsToday: string[] = [],
  totalMl = 500,
) =>
  waterReminderSchedule({
    settings: settings(patch),
    now,
    logsToday,
    totalMl,
    goalMl: 2450,
  })?.due ?? null;

test("a recent drink pushes the reminder one interval out", () => {
  assert.equal(
    schedule({}, "2026-11-29T10:00", ["2026-11-29T09:30"]),
    "2026-11-29T11:30",
  );
});

test("nothing drunk today starts from the wake window", () => {
  assert.equal(schedule({}, "2026-11-29T07:00"), "2026-11-29T09:00");
  // Already past the first slot: it is due now, not retroactively at 09:00.
  assert.equal(schedule({}, "2026-11-29T08:30"), "2026-11-29T09:00");
});

test("an elapsed interval with no drink since is due now", () => {
  assert.equal(
    schedule({}, "2026-11-29T12:00", ["2026-11-29T09:00"]),
    "2026-11-29T12:00",
  );
});

test("a met goal, a disabled toggle or no goal produce no reminder", () => {
  assert.equal(schedule({}, "2026-11-29T10:00", [], 2450), null);
  assert.equal(
    schedule({ remindersEnabled: false }, "2026-11-29T10:00", []),
    null,
  );
  assert.equal(
    waterReminderSchedule({
      settings: settings(),
      now: "2026-11-29T10:00",
      logsToday: [],
      totalMl: 100,
      goalMl: null,
    }),
    null,
  );
});

test("outside the wake window there is no reminder", () => {
  assert.equal(schedule({}, "2026-11-29T06:59", []), null);
  assert.equal(schedule({}, "2026-11-29T22:01", []), null);
  // The interval crossing the end of the window is outside it too.
  assert.equal(schedule({}, "2026-11-29T21:00", ["2026-11-29T20:30"]), null);
});

test("an overdue reminder keeps ONE slot across repeated polls", () => {
  // The bug this pins: the arm time is clamped to "now", so a 30-second poll
  // used to see a new due minute every tick and notify again. Identity is the
  // slot, which stays put until the next interval.
  const base = {
    settings: settings(),
    totalMl: 250,
    goalMl: 2450,
    // Last drink 09:00, two-hour interval: the 11:00 slot is due.
    logsToday: ["2026-11-29T09:00"],
  };
  const polls = [
    "2026-11-29T11:00",
    "2026-11-29T11:01",
    "2026-11-29T11:30",
    "2026-11-29T12:59",
  ].map((now) => waterReminderSchedule({ ...base, now })?.slot ?? null);
  assert.deepEqual(
    polls,
    [
      "2026-11-29T11:00",
      "2026-11-29T11:00",
      "2026-11-29T11:00",
      "2026-11-29T11:00",
    ],
    "every poll inside the interval names the same slot",
  );
  assert.equal(
    waterReminderSchedule({ ...base, now: "2026-11-29T11:30" })?.due,
    "2026-11-29T11:30",
    "the arm time still follows the clock",
  );
  assert.equal(
    waterReminderSchedule({ ...base, now: "2026-11-29T13:00" })?.slot,
    "2026-11-29T13:00",
    "the next interval is a new slot, so it may notify again",
  );
});

test("a minute-by-minute poll inside one interval yields one slot", () => {
  const base = {
    settings: settings(),
    totalMl: 250,
    goalMl: 2450,
    logsToday: ["2026-11-29T08:00"],
  };
  const slots = new Set<string | null>();
  for (let minute = 0; minute < 60; minute += 1) {
    const now = `2026-11-29T10:${String(minute).padStart(2, "0")}`;
    slots.add(waterReminderSchedule({ ...base, now })?.slot ?? null);
  }
  assert.deepEqual([...slots], ["2026-11-29T10:00"]);
});

test("a drink logged yesterday does not pace today", () => {
  assert.equal(
    schedule({}, "2026-11-29T10:00", ["2026-11-28T21:00"]),
    "2026-11-29T10:00",
  );
});

// -- The repository ----------------------------------------------------------

test("log writes the row and its outbox op in one batch", async () => {
  const driver = createMockDriver();
  const repo = createWaterRepo(driver);
  const uid = await repo.log(250, "2026-11-29T08:15");
  assert.equal(typeof uid, "string");
  assert.ok(uid.length > 0);
  const batch = driver.callsTo("batch")[0];
  const statements = (batch?.args[0] ?? []) as { sql: string }[];
  assert.match(statements[0]?.sql ?? "", /INSERT INTO water_logs/);
  const outbox = statements.find((s) => /INSERT INTO sync_outbox/.test(s.sql));
  assert.ok(outbox, "the drink produces a sync op (§6.1)");
  const stamp = statements.find((s) => /sync_row_stamps/.test(s.sql));
  assert.ok(stamp, "the drink produces a row stamp (§4.2)");
});

test("log refuses a non-positive or implausible amount before writing", async () => {
  const driver = createMockDriver();
  const repo = createWaterRepo(driver);
  await assert.rejects(() => repo.log(0), /positive number of millilitres/);
  await assert.rejects(
    () => repo.log(Number.NaN),
    /positive number of millilitres/,
  );
  await assert.rejects(() => repo.log(MAX_DRINK_ML + 1), /at most 5000/);
  assert.equal(driver.callsTo("batch").length, 0);
});

test("remove deletes by uid and leaves a tombstone", async () => {
  const driver = createMockDriver();
  const repo = createWaterRepo(driver);
  await repo.remove("11111111-1111-4111-8111-111111111111");
  const statements = (driver.callsTo("batch")[0]?.args[0] ?? []) as {
    sql: string;
  }[];
  assert.match(statements[0]?.sql ?? "", /DELETE FROM water_logs WHERE uid/);
  assert.ok(
    statements.some((s) => /sync_tombstones/.test(s.sql)),
    "the delete is a §5.1 tombstone",
  );
});

test("dailyTotals returns every day in the window, zero-filled", async () => {
  const driver = createMockDriver({
    results: [
      [
        { day: "2026-11-24", total: 1500 },
        { day: "2026-11-29", total: 750 },
      ],
    ],
  });
  const repo = createWaterRepo(driver);
  const days = await repo.dailyTotals(7, "2026-11-29");
  assert.equal(days.length, 7);
  assert.equal(days[0]?.date, "2026-11-23");
  assert.equal(days[0]?.totalMl, 0);
  assert.equal(days[1]?.totalMl, 1500);
  assert.equal(days[6]?.date, "2026-11-29");
  assert.equal(days[6]?.totalMl, 750);
});

test("todayTotalMl reads the sum and tolerates an empty day", async () => {
  const driver = createMockDriver({
    results: [[{ total: 1250 }], [{ total: null }]],
  });
  const repo = createWaterRepo(driver);
  assert.equal(await repo.todayTotalMl("2026-11-29"), 1250);
  assert.equal(await repo.todayTotalMl("2026-11-30"), 0);
});

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { DEFAULT_WATER_SETTINGS, type WaterSettings } from "./water.ts";
import { notifyWaterChanged, onWaterChanged } from "./waterEvents.ts";
import {
  isWaterAlarmId,
  planWaterReminder,
  shouldNotifyWater,
  WATER_REMINDER_ID,
  waterAlarmId,
  waterAlarmRows,
  waterLogInstants,
  waterTotalMl,
} from "./waterReminder.ts";

const settings = (patch: Partial<WaterSettings> = {}): WaterSettings => ({
  ...DEFAULT_WATER_SETTINGS,
  ...patch,
});

test("a plan is a due time plus plain words, from the shared schedule", () => {
  const plan = planWaterReminder({
    settings: settings({ weightKg: 68 }),
    now: "2026-11-29T10:00",
    logsToday: ["2026-11-29T09:30"],
    totalMl: 250,
  });
  assert.ok(plan);
  assert.equal(plan.due, "2026-11-29T11:30");
  assert.equal(plan.title, "Time for a glass of water");
  assert.ok(plan.body.length > 0);
});

test("no goal, a met goal, a disabled toggle and an outside window plan nothing", () => {
  const input = {
    now: "2026-11-29T10:00",
    logsToday: [] as string[],
    totalMl: 100,
  };
  assert.equal(
    planWaterReminder({ ...input, settings: settings(), totalMl: 0 }),
    null,
    "no weight -> no goal -> no reminder",
  );
  assert.equal(
    planWaterReminder({
      ...input,
      settings: settings({ goalOverrideMl: 1000 }),
      totalMl: 1000,
    }),
    null,
    "the goal is met",
  );
  assert.equal(
    planWaterReminder({
      ...input,
      settings: settings({ goalOverrideMl: 2000, remindersEnabled: false }),
    }),
    null,
    "the toggle is off",
  );
  assert.equal(
    planWaterReminder({
      ...input,
      now: "2026-11-29T23:30",
      settings: settings({ goalOverrideMl: 2000 }),
    }),
    null,
    "outside the wake window",
  );
});

test("repeated polls of one overdue reminder keep one plan slot", () => {
  const input = {
    settings: settings({ goalOverrideMl: 2000 }),
    logsToday: ["2026-11-29T09:00"],
    totalMl: 250,
  };
  const first = planWaterReminder({ ...input, now: "2026-11-29T11:00" });
  const later = planWaterReminder({ ...input, now: "2026-11-29T11:30" });
  assert.ok(first && later);
  assert.equal(first.slot, "2026-11-29T11:00");
  assert.equal(later.slot, first.slot, "the slot does not drift with the poll");
  assert.equal(later.due, "2026-11-29T11:30", "only the arm time moves");

  // A drink starts a new pace: the old slot is gone and the next one is an
  // interval after the drink.
  const afterDrink = planWaterReminder({
    ...input,
    totalMl: 500,
    logsToday: [...input.logsToday, "2026-11-29T11:20"],
    now: "2026-11-29T11:30",
  });
  assert.equal(afterDrink?.slot, "2026-11-29T13:20");
});

test("one slot notifies once, even after the caller keeps no memory of it", () => {
  // The lock/unlock regression: the desktop effect re-runs and its local
  // `lastSlot` restarts at null. The decision therefore takes the persisted
  // slot as an argument, and a fresh caller reads the same answer back.
  const input = {
    settings: settings({ goalOverrideMl: 2000 }),
    logsToday: ["2026-11-29T09:00"],
    totalMl: 250,
  };
  const first = planWaterReminder({ ...input, now: "2026-11-29T11:05" });
  assert.equal(shouldNotifyWater(first, null, "2026-11-29T11:05"), true);

  const slot = first?.slot ?? "";
  // Same slot, a "new" caller that read the persisted marker: silent.
  assert.equal(
    shouldNotifyWater(first, slot, "2026-11-29T11:05"),
    false,
    "a re-run effect with the stored slot does not notify again",
  );
  assert.equal(
    shouldNotifyWater(
      planWaterReminder({ ...input, now: "2026-11-29T11:35" }),
      slot,
      "2026-11-29T11:35",
    ),
    false,
    "nor does a later poll in the same interval",
  );

  // The next interval is a new slot: it notifies.
  const next = planWaterReminder({ ...input, now: "2026-11-29T13:00" });
  assert.equal(shouldNotifyWater(next, slot, "2026-11-29T13:00"), true);

  // A future slot is armed, not notified; no plan notifies nothing.
  assert.equal(
    shouldNotifyWater(
      planWaterReminder({ ...input, now: "2026-11-29T08:00" }),
      null,
      "2026-11-29T08:00",
    ),
    false,
  );
  assert.equal(shouldNotifyWater(null, null, "2026-11-29T11:05"), false);
});

test("the phone arms every remaining slot today, not just the next one", () => {
  // The one-alert-then-silence regression: the alarm receiver cannot re-arm
  // the next slot, so a sync hands the bridge the whole remaining day.
  const input = {
    settings: settings({ goalOverrideMl: 2000, intervalHours: 1 }),
    logsToday: [] as string[],
    totalMl: 0,
  };
  const rows = waterAlarmRows({ ...input, now: "2026-11-29T10:30" });
  assert.deepEqual(
    rows
      .filter((row) => row.due.startsWith("2026-11-29"))
      .map((row) => row.due),
    [
      "2026-11-29T11:00",
      "2026-11-29T12:00",
      "2026-11-29T13:00",
      "2026-11-29T14:00",
      "2026-11-29T15:00",
      "2026-11-29T16:00",
      "2026-11-29T17:00",
      "2026-11-29T18:00",
      "2026-11-29T19:00",
      "2026-11-29T20:00",
      "2026-11-29T21:00",
      "2026-11-29T22:00",
    ],
  );
  assert.equal(rows[0]?.id, waterAlarmId(rows[0]?.due ?? ""));
  assert.equal(new Set(rows.map((row) => row.id)).size, rows.length);
  assert.ok(rows.every((row) => isWaterAlarmId(row.id)));
  assert.ok(rows.every((row) => row.title === rows[0]?.title));
  // Seven days are armed, so tomorrow needs no unlock to remind.
  assert.equal(
    new Set(rows.map((row) => row.due.slice(0, 10))).size,
    7,
    "today plus the next six days are in the set",
  );
  // The slot's id stays put as the clock moves and earlier slots drop out.
  const later = waterAlarmRows({ ...input, now: "2026-11-29T12:30" });
  const noon = later.find((row) => row.due === "2026-11-29T13:00");
  const earlier = rows.find((row) => row.due === "2026-11-29T13:00");
  assert.equal(noon?.id, earlier?.id);
  assert.notEqual(noon?.id, WATER_REMINDER_ID + 1);

  // Before the wake window opens, the day is still armed whole.
  assert.equal(
    waterAlarmRows({ ...input, now: "2026-11-29T06:00" })[0]?.due,
    "2026-11-29T08:00",
  );
  // A drink moves the pace: slots follow the last drink, not the window.
  assert.deepEqual(
    waterAlarmRows({
      ...input,
      logsToday: ["2026-11-29T10:45"],
      totalMl: 250,
      now: "2026-11-29T10:50",
    })
      .slice(0, 2)
      .map((row) => row.due),
    ["2026-11-29T11:45", "2026-11-29T12:45"],
  );
  // A met goal silences today, but tomorrow is still armed for the unlock-free
  // morning.
  const met = waterAlarmRows({
    ...input,
    totalMl: 2000,
    now: "2026-11-29T10:30",
  });
  assert.deepEqual(
    met.filter((row) => row.due.startsWith("2026-11-29")),
    [],
  );
  assert.ok(
    met.some((row) => row.due.startsWith("2026-11-30")),
    "tomorrow is still armed after today's goal is met",
  );
  // After today's window, today is silent but the next days remain armed.
  const afterWindow = waterAlarmRows({ ...input, now: "2026-11-29T22:30" });
  assert.deepEqual(
    afterWindow.filter((row) => row.due.startsWith("2026-11-29")),
    [],
  );
  assert.equal(
    new Set(afterWindow.map((row) => row.due.slice(0, 10))).size,
    6,
    "the next six days are still armed",
  );
});

test("the row helpers read the ledger as the schedule does", () => {
  const logs = [
    {
      uid: "a",
      amount_ml: 250,
      logged_at: "2026-11-29T08:00",
      created_at: "2026-11-29T08:00",
    },
    {
      uid: "b",
      amount_ml: 300,
      logged_at: "2026-11-29T10:00",
      created_at: "2026-11-29T10:00",
    },
  ];
  assert.deepEqual(waterLogInstants(logs), [
    "2026-11-29T08:00",
    "2026-11-29T10:00",
  ]);
  assert.equal(waterTotalMl(logs), 550);
  assert.equal(waterTotalMl([]), 0);
});

test("a logged drink notifies subscribers, and unsubscribing stops it", () => {
  let calls = 0;
  const stop = onWaterChanged(() => {
    calls += 1;
  });
  notifyWaterChanged();
  assert.equal(calls, 1);
  stop();
  notifyWaterChanged();
  assert.equal(calls, 1, "the unsubscribed listener is not called again");
});

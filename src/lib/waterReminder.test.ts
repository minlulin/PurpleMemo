import { strict as assert } from "node:assert";
import { test } from "node:test";

import { DEFAULT_WATER_SETTINGS, type WaterSettings } from "./water.ts";
import { notifyWaterChanged, onWaterChanged } from "./waterEvents.ts";
import {
  planWaterReminder,
  shouldNotifyWater,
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

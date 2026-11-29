import { strict as assert } from "node:assert";
import { test } from "node:test";

import { DEFAULT_WATER_SETTINGS, type WaterSettings } from "./water.ts";
import { notifyWaterChanged, onWaterChanged } from "./waterEvents.ts";
import {
  planWaterReminder,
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

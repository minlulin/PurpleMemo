import { strict as assert } from "node:assert";
import { test } from "node:test";

import { createHealthRepo, dayDoseSlots, snoozeTarget } from "./health.ts";
import {
  isMedAlarmId,
  MED_REMINDER_ID,
  medAlarmRows,
  medDeliveredSlots,
  medNotificationBody,
  planMedReminder,
  shouldNotifyMed,
} from "./medReminder.ts";
import { openSyncStore } from "./sync/testSchema.ts";
import type { MedicationDoseRow, MedicationRow } from "./types.ts";
import { isWaterAlarmId, WATER_REMINDER_ID } from "./waterReminder.ts";

function medication(patch: Partial<MedicationRow> = {}): MedicationRow {
  return {
    uid: "med-1",
    name: "Aspirin",
    dose: "1 tablet",
    times: "08:00,20:00",
    start_date: "",
    end_date: "",
    notes: "",
    created_at: "2026-12-01T08:00",
    updated_at: "2026-12-01T08:00",
    ...patch,
  };
}

function dose(patch: Partial<MedicationDoseRow> = {}): MedicationDoseRow {
  return {
    uid: "dose-1",
    medication_uid: "med-1",
    due_at: "2026-12-06T08:00",
    status: "taken",
    snoozed_to: null,
    snoozes: 0,
    created_at: "2026-12-06T08:01",
    updated_at: "2026-12-06T08:01",
    ...patch,
  };
}

// -- The bridge id -----------------------------------------------------------

test("the medicine id range collides with neither the water range nor a row", () => {
  // Both ranges sit far above any `reminders` row id, and the bridge keys a
  // set: one id per alarm, or arming one would silently drop the other. The
  // whole remaining day is armed at once, so the ranges must not overlap.
  assert.ok(MED_REMINDER_ID > 2_000_000_000);
  assert.ok(WATER_REMINDER_ID > 2_000_000_000);
  assert.ok(!isMedAlarmId(WATER_REMINDER_ID));
  assert.ok(!isWaterAlarmId(MED_REMINDER_ID));
  assert.ok(isMedAlarmId(MED_REMINDER_ID));
  assert.ok(!isMedAlarmId(42));
});

// -- The plan ----------------------------------------------------------------

test("the plan is the earliest dose nobody has answered", () => {
  const plan = planMedReminder({
    medications: [medication()],
    doses: [dose()],
    enabled: true,
    lastSlot: null,
    now: "2026-12-06T07:00",
  });
  assert.ok(plan !== null);
  assert.equal(plan.due, "2026-12-06T20:00");
  assert.equal(plan.dueAt, "2026-12-06T20:00");
  assert.equal(plan.medicationUid, "med-1");
  assert.equal(plan.slot, "med-1@2026-12-06T20:00");
  assert.ok(plan.title.length > 0, "the words come from the catalogue");
  assert.equal(plan.body, "Aspirin · 1 tablet");
});

test("an answered slot is never a reminder, and a missed one is not a nudge", () => {
  const single = medication({ times: "08:00" });
  for (const status of ["taken", "missed"] as const) {
    assert.equal(
      planMedReminder({
        medications: [single],
        doses: [dose({ status })],
        enabled: true,
        lastSlot: null,
        now: "2026-12-06T21:00",
      }),
      null,
      `a ${status} dose is answered, so nothing is shown for it`,
    );
  }
  // With the evening dose still ahead, a missed morning one is not repeated.
  const later = planMedReminder({
    medications: [medication()],
    doses: [dose({ status: "missed" })],
    enabled: true,
    lastSlot: "med-1@2026-12-06T08:00",
    now: "2026-12-06T21:00",
  });
  assert.equal(later?.due, "2026-12-06T20:00");
});

test("the switch off, and a day with nothing scheduled, both mean no reminder", () => {
  assert.equal(
    planMedReminder({
      medications: [medication()],
      doses: [],
      enabled: false,
      lastSlot: null,
      now: "2026-12-06T09:00",
    }),
    null,
  );
  assert.equal(
    planMedReminder({
      medications: [],
      doses: [],
      enabled: true,
      lastSlot: null,
      now: "2026-12-06T09:00",
    }),
    null,
  );
  // Outside the medicine's dates: nothing due, nothing shown.
  assert.equal(
    planMedReminder({
      medications: [medication({ start_date: "2026-12-07" })],
      doses: [],
      enabled: true,
      lastSlot: null,
      now: "2026-12-06T09:00",
    }),
    null,
  );
});

test("one reminder per slot: a notified slot is skipped for the next one", () => {
  const base = {
    medications: [medication()],
    doses: [] as MedicationDoseRow[],
    enabled: true,
    now: "2026-12-06T09:00",
  };
  const first = planMedReminder({ ...base, lastSlot: null });
  assert.equal(first?.due, "2026-12-06T08:00");
  assert.equal(shouldNotifyMed(first, null, base.now), true, "it is due");
  // The slot was shown: the plan moves to the next dose rather than repeating.
  assert.equal(shouldNotifyMed(first, first?.slot ?? "", base.now), false);
  const second = planMedReminder({ ...base, lastSlot: first?.slot ?? null });
  assert.equal(second?.due, "2026-12-06T20:00");
  // A future slot is armed, not notified.
  assert.equal(shouldNotifyMed(second, first?.slot ?? null, base.now), false);
  // A plan with nothing to show never notifies.
  assert.equal(shouldNotifyMed(null, null, base.now), false);
});

test("a snoozed dose comes round at the instant it was moved to, once more", () => {
  const snoozed = dose({
    status: "snoozed",
    snoozed_to: "2026-12-06T12:00",
    snoozes: 1,
  });
  const plan = planMedReminder({
    medications: [medication()],
    doses: [snoozed],
    enabled: true,
    lastSlot: "med-1@2026-12-06T08:00",
    now: "2026-12-06T12:30",
  });
  assert.ok(plan !== null);
  assert.equal(plan.due, "2026-12-06T12:00");
  assert.equal(plan.dueAt, "2026-12-06T08:00", "the slot itself is unchanged");
  assert.equal(plan.slot, "med-1@2026-12-06T12:00");
  assert.equal(
    shouldNotifyMed(plan, "med-1@2026-12-06T08:00", "2026-12-06T12:30"),
    true,
  );
});

test("every remaining dose arms the phone's alarm, a due one is shown by the app", () => {
  // The whole day in one set: arming only the next dose was the
  // one-alert-then-silence bug, because the receiver cannot re-arm.
  const armed = medAlarmRows({
    medications: [medication()],
    doses: [],
    enabled: true,
    now: "2026-12-06T07:00",
  });
  assert.deepEqual(
    armed
      .filter((row) => row.due.startsWith("2026-12-06"))
      .map((row) => row.due),
    ["2026-12-06T08:00", "2026-12-06T20:00"],
  );
  assert.ok(isMedAlarmId(armed[0]?.id ?? 0));
  assert.equal(new Set(armed.map((row) => row.id)).size, armed.length);
  assert.ok(armed.every((row) => isMedAlarmId(row.id)));
  assert.equal(
    new Set(armed.map((row) => row.due.slice(0, 10))).size,
    7,
    "today plus the next six days are armed",
  );
  // Generic words by default; the medicine name and dose need previews on.
  assert.ok(
    armed.every((row) => !row.body.includes("Aspirin")),
    "the alarm must not name the medicine without previews",
  );
  assert.ok(
    medAlarmRows({
      medications: [medication()],
      doses: [],
      enabled: true,
      now: "2026-12-06T07:00",
      preview: true,
    }).every((row) => row.body.includes("Aspirin")),
    "previews on names the medicine",
  );

  // An answered dose leaves the set; a past-due one is not armed (the bridge
  // arms only future rows, and the app shows that one itself).
  assert.deepEqual(
    medAlarmRows({
      medications: [medication()],
      doses: [dose()],
      enabled: true,
      now: "2026-12-06T07:00",
    })
      .filter((row) => row.due.startsWith("2026-12-06"))
      .map((row) => row.due),
    ["2026-12-06T20:00"],
  );
  const morningPassed = medAlarmRows({
    medications: [medication()],
    doses: [],
    enabled: true,
    now: "2026-12-06T09:00",
  });
  assert.deepEqual(
    morningPassed
      .filter((row) => row.due.startsWith("2026-12-06"))
      .map((row) => row.due),
    ["2026-12-06T20:00"],
  );
  // The evening dose keeps the same id after the morning slot passes.
  assert.equal(morningPassed[0]?.id, armed[1]?.id);
  // The morning alarm maps to the morning slot, not the evening one.
  assert.deepEqual(
    medDeliveredSlots({
      medications: [medication()],
      doses: [],
      deliveredIds: [armed[0]?.id ?? 0],
      now: "2026-12-06T09:00",
    }),
    ["med-1@2026-12-06T08:00"],
  );
  assert.deepEqual(
    medAlarmRows({
      medications: [medication()],
      doses: [],
      enabled: false,
      now: "2026-12-06T07:00",
    }),
    [],
  );
});

// -- Snooze target -----------------------------------------------------------

test("later is the day's next slot, or an hour on after the last one", () => {
  const slots = dayDoseSlots([medication()], [], "2026-12-06");
  assert.equal(snoozeTarget(slots, "2026-12-06T08:00"), "2026-12-06T20:00");
  // The last dose of the day moves an hour on, into the next day.
  assert.equal(snoozeTarget(slots, "2026-12-06T20:00"), "2026-12-06T21:00");
  assert.equal(snoozeTarget(slots, "2026-12-06T23:30"), "2026-12-07T00:30");
});

// -- The write path ----------------------------------------------------------

test("a snooze logged through the repository is what the plan reads back", async () => {
  const { driver } = openSyncStore();
  const repo = createHealthRepo(driver);
  const uid = await repo.createMedication({
    name: "Aspirin",
    dose: "1 tablet",
    times: ["08:00"],
  });
  await repo.logDose({
    medicationUid: uid,
    dueAt: "2026-12-06T08:00",
    status: "snoozed",
    snoozedTo: "2026-12-06T09:00",
  });
  const plan = planMedReminder({
    medications: await repo.listMedications(),
    doses: await repo.dosesForDay("2026-12-06"),
    enabled: true,
    lastSlot: `${uid}@2026-12-06T08:00`,
    now: "2026-12-06T09:00",
  });
  assert.equal(plan?.due, "2026-12-06T09:00");
  assert.equal(plan?.slot, `${uid}@2026-12-06T09:00`);
  // And the second snooze is refused, so "later" happens once per slot.
  await assert.rejects(
    repo.logDose({
      medicationUid: uid,
      dueAt: "2026-12-06T08:00",
      status: "snoozed",
      snoozedTo: "2026-12-06T10:00",
    }),
  );
});

test("two medicines due at once are read in time order, then by name", () => {
  const plan = planMedReminder({
    medications: [
      medication({ uid: "med-b", name: "B" }),
      medication({ uid: "med-a", name: "A" }),
    ],
    doses: [],
    enabled: true,
    lastSlot: null,
    now: "2026-12-06T07:00",
  });
  assert.equal(plan?.medicationName, "A");
  assert.equal(plan?.due, "2026-12-06T08:00");
});

test("alarms the phone delivered map back to their own dose slots", () => {
  // The morning alarm fired; the evening one did not.
  assert.deepEqual(
    medDeliveredSlots({
      medications: [medication()],
      doses: [],
      deliveredIds: [
        medAlarmRows({
          medications: [medication()],
          doses: [],
          enabled: true,
          now: "2026-12-06T07:00",
        })[0]?.id ?? 0,
      ],
      now: "2026-12-06T09:00",
    }),
    ["med-1@2026-12-06T08:00"],
  );
  // A future snooze that reuses the id is not treated as already shown.
  assert.deepEqual(
    medDeliveredSlots({
      medications: [medication()],
      doses: [
        dose({
          status: "snoozed",
          snoozed_to: "2026-12-06T12:00",
          snoozes: 1,
        }),
      ],
      deliveredIds: [
        medAlarmRows({
          medications: [medication()],
          doses: [],
          enabled: true,
          now: "2026-12-06T07:00",
        })[0]?.id ?? 0,
      ],
      now: "2026-12-06T09:00",
    }),
    [],
  );
  // An answered dose needs no reminder, delivered or not.
  assert.deepEqual(
    medDeliveredSlots({
      medications: [medication()],
      doses: [dose()],
      deliveredIds: [
        medAlarmRows({
          medications: [medication()],
          doses: [],
          enabled: true,
          now: "2026-12-06T07:00",
        })[0]?.id ?? 0,
      ],
      now: "2026-12-06T09:00",
    }),
    [],
  );
});

test("the plan skips every phone-notified dose, not only one last slot", () => {
  const plan = planMedReminder({
    medications: [medication({ times: "08:00,10:00,20:00" })],
    doses: [],
    enabled: true,
    lastSlot: null,
    notifiedSlots: ["med-1@2026-12-06T08:00", "med-1@2026-12-06T10:00"],
    now: "2026-12-06T21:00",
  });
  assert.equal(plan?.due, "2026-12-06T20:00");
  assert.equal(plan?.slot, "med-1@2026-12-06T20:00");
});

test("the locked notification body names no medicine", () => {
  const plan = planMedReminder({
    medications: [medication()],
    doses: [],
    enabled: true,
    lastSlot: null,
    now: "2026-12-06T08:00",
  });
  assert.ok(plan !== null);
  assert.equal(medNotificationBody(plan, false), "Aspirin · 1 tablet");
  const locked = medNotificationBody(plan, true);
  assert.ok(!locked.includes("Aspirin"), "no name on the lock screen");
  assert.ok(!locked.includes("tablet"), "no dose on the lock screen");
  assert.ok(locked.length > 0);
});

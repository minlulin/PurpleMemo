import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  ACTIVITY_TAGS,
  buildMoodHeatmap,
  createHealthRepo,
  dayDoseSlots,
  doseSlotsForDay,
  isMissedSlot,
  MAX_HEATMAP_WEEKS,
  missedDoseCount,
  moodSleepTrend,
  parseActivities,
  parseMedicationTimes,
  serializeActivities,
  serializeMedicationTimes,
  summarizeDayHealth,
} from "./health.ts";
import { openSyncStore } from "./sync/testSchema.ts";
import type { MedicationRow, MoodLogRow } from "./types.ts";

function medication(patch: Partial<MedicationRow> = {}): MedicationRow {
  return {
    uid: "med-1",
    name: "A",
    dose: "",
    times: "08:00,20:00",
    start_date: "",
    end_date: "",
    notes: "",
    created_at: "2026-12-01T08:00",
    updated_at: "2026-12-01T08:00",
    ...patch,
  };
}

// -- The check-in's tags -----------------------------------------------------

test("activities keep only known tags, once, in the canonical order", () => {
  assert.deepEqual(parseActivities("sick,work,work,unknown"), ["work", "sick"]);
  assert.deepEqual(parseActivities(""), []);
  assert.deepEqual(parseActivities(null), []);
  // The stored text is the same string however the set was clicked.
  assert.equal(
    serializeActivities(["travel", "work"]),
    serializeActivities(["work", "travel"]),
  );
  assert.equal(serializeActivities([]), "");
  for (const tag of ACTIVITY_TAGS) {
    assert.deepEqual(parseActivities(serializeActivities([tag])), [tag]);
  }
});

// -- The heatmap -------------------------------------------------------------

test("the heatmap is calendar weeks, Sunday first, with the window's blanks", () => {
  // 2026-12-06 is a Friday: one week back reaches Sunday 2026-11-29, and the
  // days before the window (Nov 29) are blank rather than "no mood".
  const rows = buildMoodHeatmap(
    [{ log_date: "2026-12-05", mood: 4 }],
    1,
    "2026-12-06",
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.length, 7);
  assert.equal(rows[0]?.[0]?.inWindow, false, "Nov 29 is outside the window");
  assert.equal(rows[0]?.[1]?.date, "2026-11-30");
  assert.equal(rows[0]?.[1]?.inWindow, true);
  assert.equal(rows[0]?.[6]?.date, "2026-12-05");
  assert.equal(rows[0]?.[6]?.mood, 4);
  assert.equal(rows[1]?.[0]?.date, "2026-12-06");
  assert.equal(rows[1]?.[0]?.mood, null, "today is a day with no check-in");
  assert.equal(rows[1]?.[0]?.inWindow, true);
  // The trailing days complete the week and are outside the window.
  assert.equal(rows[1]?.[6]?.date, "2026-12-12");
  assert.equal(rows[1]?.[6]?.inWindow, false);
});

test("a day with two rows (two devices, one day) reads as the newest write", () => {
  const rows = buildMoodHeatmap(
    [
      { log_date: "2026-12-04", mood: 2, updated_at: "2026-12-04T09:00" },
      { log_date: "2026-12-04", mood: 5, updated_at: "2026-12-04T21:00" },
    ],
    1,
    "2026-12-06",
  );
  const day = rows.flat().find((cell) => cell.date === "2026-12-04");
  assert.equal(day?.mood, 5);
});

test("the heatmap clamps its window and refuses an invalid day", () => {
  assert.equal(buildMoodHeatmap([], 0, "2026-12-06").length, 2);
  const year = buildMoodHeatmap([], 999, "2026-12-06");
  assert.ok(year.length <= 53);
  assert.equal(
    year.flat().filter((cell) => cell.inWindow).length,
    MAX_HEATMAP_WEEKS * 7,
  );
  assert.deepEqual(buildMoodHeatmap([], 4, "not-a-date"), []);
});

// -- The check-in repository -------------------------------------------------

test("one check-in per day: a second save updates the same row", async () => {
  const { db, driver } = openSyncStore();
  const repo = createHealthRepo(driver);

  const first = await repo.saveCheckin({
    date: "2026-12-06",
    mood: 3,
    energy: 3,
    sleepHours: 7,
    activities: ["work"],
  });
  const second = await repo.saveCheckin({
    date: "2026-12-06",
    mood: 5,
    energy: 4,
    sleepHours: 7.24,
    activities: ["rest", "work"],
  });

  assert.equal(first, second, "the day keeps its uid");
  const count = db.prepare("SELECT count(*) AS n FROM mood_logs").get() as {
    n: number;
  };
  assert.equal(count.n, 1);
  const row = await repo.checkinForDay("2026-12-06");
  assert.equal(row?.mood, 5);
  assert.equal(row?.sleep_hours, 7.2, "sleep is rounded to a tenth of an hour");
  assert.equal(row?.activities, "work,rest", "stored in the display order");
  assert.equal(row?.show_in_journal, 1, "the journal link is on by default");

  // Both writes are recorded for sync: a create and then an update.
  const ops = db
    .prepare(
      "SELECT op FROM sync_outbox WHERE entity_table = 'mood_logs' ORDER BY seq",
    )
    .all() as { op: string }[];
  assert.deepEqual(
    ops.map((op) => op.op),
    ["create", "update"],
  );
});

test("a check-in that is not on the scale is refused, and writes nothing", async () => {
  const { db, driver } = openSyncStore();
  const repo = createHealthRepo(driver);
  await assert.rejects(
    repo.saveCheckin({ date: "2026-12-06", mood: 6, energy: 3, sleepHours: 7 }),
  );
  await assert.rejects(
    repo.saveCheckin({ date: "2026-12-06", mood: 3, energy: 0, sleepHours: 7 }),
  );
  await assert.rejects(
    repo.saveCheckin({
      date: "2026-12-06",
      mood: 3,
      energy: 3,
      sleepHours: 25,
    }),
  );
  await assert.rejects(
    repo.saveCheckin({ date: "6 Dec", mood: 3, energy: 3, sleepHours: 7 }),
  );
  const count = db.prepare("SELECT count(*) AS n FROM mood_logs").get() as {
    n: number;
  };
  assert.equal(count.n, 0);
});

test("removing a check-in leaves the day empty, not broken", async () => {
  const { driver } = openSyncStore();
  const repo = createHealthRepo(driver);
  const uid = await repo.saveCheckin({
    date: "2026-12-06",
    mood: 2,
    energy: 2,
    sleepHours: 5,
    showInJournal: false,
  });
  assert.equal((await repo.checkinForDay("2026-12-06"))?.show_in_journal, 0);
  await repo.removeCheckin(uid);
  assert.equal(await repo.checkinForDay("2026-12-06"), undefined);
});

test("recentCheckins is the window ending today, and nothing before it", async () => {
  const { driver } = openSyncStore();
  const repo = createHealthRepo(driver);
  for (const date of ["2026-11-28", "2026-11-30", "2026-12-06"]) {
    await repo.saveCheckin({ date, mood: 3, energy: 3, sleepHours: 6 });
  }
  const week = await repo.recentCheckins(7, "2026-12-06");
  assert.deepEqual(
    week.map((row) => row.log_date),
    ["2026-11-30", "2026-12-06"],
  );
});

// -- Health entries ----------------------------------------------------------

test("health entries attach to a day and read back with the day", async () => {
  const { driver } = openSyncStore();
  const repo = createHealthRepo(driver);
  await repo.addHealthEntry({
    date: "2026-12-06",
    kind: "clinic",
    note: "check-up",
  });
  const weight = await repo.addHealthEntry({
    date: "2026-12-06",
    kind: "weight",
    value: 68.24,
  });
  await repo.addHealthEntry({ date: "2026-12-07", kind: "sick_day" });

  const day = await repo.healthEntriesForDay("2026-12-06");
  assert.equal(day.length, 2);
  assert.equal(day.find((entry) => entry.kind === "weight")?.value, 68.2);
  assert.equal(day.find((entry) => entry.kind === "clinic")?.note, "check-up");

  await repo.removeHealthEntry(weight);
  assert.equal((await repo.healthEntriesForDay("2026-12-06")).length, 1);
});

test("a weight entry needs a weight; the other kinds do not", async () => {
  const { driver } = openSyncStore();
  const repo = createHealthRepo(driver);
  await assert.rejects(
    repo.addHealthEntry({ date: "2026-12-06", kind: "weight" }),
  );
  await assert.rejects(
    repo.addHealthEntry({ date: "2026-12-06", kind: "weight", value: 0 }),
  );
  await assert.rejects(
    repo.addHealthEntry({
      date: "2026-12-06",
      kind: "allergy" as never,
      note: "x",
    }),
  );
  assert.equal((await repo.healthEntriesForDay("2026-12-06")).length, 0);
});

// -- The schedule ------------------------------------------------------------

test("dose slots are the medicine's times, inside its dates", () => {
  assert.deepEqual(doseSlotsForDay(medication(), "2026-12-06"), [
    "2026-12-06T08:00",
    "2026-12-06T20:00",
  ]);
  assert.deepEqual(
    doseSlotsForDay(
      medication({ start_date: "2026-12-06", end_date: "2026-12-06" }),
      "2026-12-06",
    ),
    ["2026-12-06T08:00", "2026-12-06T20:00"],
  );
  assert.deepEqual(
    doseSlotsForDay(medication({ start_date: "2026-12-07" }), "2026-12-06"),
    [],
  );
  assert.deepEqual(
    doseSlotsForDay(medication({ end_date: "2026-12-05" }), "2026-12-06"),
    [],
  );
  // An inverted range is empty, never the whole calendar.
  assert.deepEqual(
    doseSlotsForDay(
      medication({ start_date: "2026-12-07", end_date: "2026-12-01" }),
      "2026-12-06",
    ),
    [],
  );
});

test("stored times are clamped, de-duplicated and sorted", () => {
  assert.deepEqual(parseMedicationTimes("20:00, 08:00,20:00,25:00,noon"), [
    "08:00",
    "20:00",
  ]);
  assert.equal(
    serializeMedicationTimes(["20:00", "8:00", "08:00"]),
    "08:00,20:00",
  );
  assert.deepEqual(parseMedicationTimes(null), []);
});

test("today's slots carry their answers, and unrecorded past slots are missed", () => {
  const doses = [
    {
      uid: "d1",
      medication_uid: "med-1",
      due_at: "2026-12-06T08:00",
      status: "taken" as const,
      snoozed_to: null,
      snoozes: 0,
      created_at: "2026-12-06T08:01",
      updated_at: "2026-12-06T08:01",
    },
  ];
  const slots = dayDoseSlots([medication()], doses, "2026-12-06");
  assert.deepEqual(
    slots.map((slot) => [slot.dueAt, slot.status]),
    [
      ["2026-12-06T08:00", "taken"],
      ["2026-12-06T20:00", null],
    ],
  );
  // At 21:00 the 20:00 slot has passed unanswered — one, quietly.
  assert.equal(missedDoseCount(slots, "2026-12-06T21:00"), 1);
  assert.equal(missedDoseCount(slots, "2026-12-06T09:00"), 0);
  const taken = slots[0];
  assert.ok(taken !== undefined);
  assert.equal(isMissedSlot(taken, "2026-12-06T21:00"), false);
});

test("a dose is one row per slot, and a snooze happens once", async () => {
  const { db, driver } = openSyncStore();
  const repo = createHealthRepo(driver);

  await repo.logDose({
    medicationUid: "med-1",
    dueAt: "2026-12-06T08:00",
    status: "taken",
  });
  await repo.logDose({
    medicationUid: "med-1",
    dueAt: "2026-12-06T08:00",
    status: "snoozed",
    snoozedTo: "2026-12-06T12:00",
  });
  const count = db
    .prepare("SELECT count(*) AS n FROM medication_doses")
    .get() as {
    n: number;
  };
  assert.equal(count.n, 1, "one row for the slot");
  assert.equal(
    (await repo.doseForSlot("med-1", "2026-12-06T08:00"))?.status,
    "snoozed",
  );

  // The second snooze of the same slot is refused: it moved once, and stops.
  await assert.rejects(
    repo.logDose({
      medicationUid: "med-1",
      dueAt: "2026-12-06T08:00",
      status: "snoozed",
      snoozedTo: "2026-12-06T16:00",
    }),
  );
});

test("a dose slot must name a real day and time", async () => {
  const { driver } = openSyncStore();
  const repo = createHealthRepo(driver);
  await assert.rejects(
    repo.logDose({ medicationUid: "m", dueAt: "tomorrow", status: "taken" }),
  );
  await assert.rejects(
    repo.logDose({
      medicationUid: "m",
      dueAt: "2026-12-06T08:00",
      status: "pending" as never,
    }),
  );
});

test("the medicine list keeps its doses in step when a medicine goes", async () => {
  const { db, driver } = openSyncStore();
  const repo = createHealthRepo(driver);
  const uid = await repo.createMedication({
    name: "Aspirin",
    dose: "1 tablet",
    times: ["08:00", "20:00"],
  });
  assert.equal((await repo.listMedications())[0]?.times, "08:00,20:00");
  await repo.logDose({
    medicationUid: uid,
    dueAt: "2026-12-06T08:00",
    status: "taken",
  });
  await repo.removeMedication(uid);
  assert.deepEqual(await repo.listMedications(), []);
  const doses = db
    .prepare("SELECT count(*) AS n FROM medication_doses")
    .get() as {
    n: number;
  };
  assert.equal(doses.n, 0, "the doses go with the medicine, in one batch");
});

test("a slot's answer is one row, and a later answer replaces it", async () => {
  const { db, driver } = openSyncStore();
  const repo = createHealthRepo(driver);
  const taken = await repo.logDose({
    medicationUid: "med-1",
    dueAt: "2026-12-06T08:00",
    status: "taken",
  });
  // Correcting a tap: the second answer is the same row, not a second one.
  const missed = await repo.logDose({
    medicationUid: "med-1",
    dueAt: "2026-12-06T08:00",
    status: "missed",
  });
  assert.equal(taken, missed);
  const row = await repo.doseForSlot("med-1", "2026-12-06T08:00");
  assert.equal(row?.status, "missed");
  assert.equal(row?.snoozed_to, null, "a final answer clears the snooze");
  const count = db
    .prepare("SELECT count(*) AS n FROM medication_doses")
    .get() as { n: number };
  assert.equal(count.n, 1);
});

test("drawing a day records nothing, however many slots have passed", async () => {
  // The session's rule: a dose row is written by an answer, never by a sweep.
  // Reading the day is where "not recorded" becomes a count, and it must stay
  // a read — the app can be shut for a week without inventing rows.
  const { db, driver } = openSyncStore();
  const repo = createHealthRepo(driver);
  await repo.createMedication({
    name: "A",
    times: ["08:00", "20:00"],
    startDate: "2026-12-01",
  });
  const medications = await repo.listMedications();
  const slots = dayDoseSlots(
    medications,
    await repo.dosesForDay("2026-12-06"),
    "2026-12-06",
  );
  assert.equal(slots.length, 2);
  assert.equal(missedDoseCount(slots, "2026-12-07T09:00"), 2, "both passed");

  const rows = db
    .prepare("SELECT count(*) AS n FROM medication_doses")
    .get() as { n: number };
  assert.equal(rows.n, 0, "no row was invented for a missed dose");
  const ops = db
    .prepare(
      "SELECT count(*) AS n FROM sync_outbox WHERE entity_table = 'medication_doses'",
    )
    .get() as { n: number };
  assert.equal(ops.n, 0, "and nothing was queued to send");
});

test("a day's doses are that day's slots, midnights excluded at both ends", async () => {
  const { driver } = openSyncStore();
  const repo = createHealthRepo(driver);
  await repo.logDose({
    medicationUid: "med-1",
    dueAt: "2026-12-05T23:00",
    status: "taken",
  });
  await repo.logDose({
    medicationUid: "med-1",
    dueAt: "2026-12-06T00:00",
    status: "taken",
  });
  await repo.logDose({
    medicationUid: "med-1",
    dueAt: "2026-12-06T23:59",
    status: "missed",
  });
  await repo.logDose({
    medicationUid: "med-1",
    dueAt: "2026-12-07T00:00",
    status: "taken",
  });
  const day = await repo.dosesForDay("2026-12-06");
  assert.deepEqual(
    day.map((row) => row.due_at),
    ["2026-12-06T00:00", "2026-12-06T23:59"],
  );
  const week = await repo.dosesInRange("2026-12-06", "2026-12-07");
  assert.equal(week.length, 2, "the range's end is exclusive");
});

test("changing a medicine's times leaves the doses already logged alone", async () => {
  const { driver } = openSyncStore();
  const repo = createHealthRepo(driver);
  const uid = await repo.createMedication({
    name: "A",
    times: ["08:00"],
    startDate: "2026-12-01",
  });
  await repo.logDose({
    medicationUid: uid,
    dueAt: "2026-12-06T08:00",
    status: "taken",
  });
  await repo.updateMedication(uid, {
    name: "A",
    times: ["09:00"],
    startDate: "2026-12-01",
  });
  const medication = (await repo.listMedications())[0];
  assert.ok(medication !== undefined);
  assert.deepEqual(doseSlotsForDay(medication, "2026-12-06"), [
    "2026-12-06T09:00",
  ]);
  // The 08:00 answer is history: a schedule edit does not rewrite it.
  assert.equal(
    (await repo.doseForSlot(uid, "2026-12-06T08:00"))?.status,
    "taken",
  );
});

// -- The day's summary -------------------------------------------------------

function checkin(patch: Partial<MoodLogRow> = {}): MoodLogRow {
  return {
    uid: "mood-1",
    log_date: "2026-12-06",
    mood: 3,
    energy: 3,
    sleep_hours: 7,
    activities: "",
    show_in_journal: 1,
    created_at: "2026-12-06T21:00",
    updated_at: "2026-12-06T21:00",
    ...patch,
  };
}

test("a day's summary counts the doses by what was actually answered", () => {
  const doses = [
    {
      uid: "d1",
      medication_uid: "med-1",
      due_at: "2026-12-06T08:00",
      status: "taken" as const,
      snoozed_to: null,
      snoozes: 0,
      created_at: "2026-12-06T08:01",
      updated_at: "2026-12-06T08:01",
    },
    {
      uid: "d2",
      medication_uid: "med-1",
      due_at: "2026-12-06T12:00",
      status: "snoozed" as const,
      snoozed_to: "2026-12-06T20:00",
      snoozes: 1,
      created_at: "2026-12-06T12:01",
      updated_at: "2026-12-06T12:01",
    },
  ];
  const summary = summarizeDayHealth({
    checkin: checkin(),
    medications: [medication({ times: "08:00,12:00,20:00" })],
    doses,
    entries: [
      {
        uid: "h1",
        log_date: "2026-12-06",
        kind: "symptom",
        note: "headache",
        value: null,
        created_at: "2026-12-06T10:00",
      },
    ],
    date: "2026-12-06",
    // 21:00: the 20:00 slot is unanswered and past, so it counts as missed.
    now: "2026-12-06T21:00",
  });
  assert.equal(summary.dosesTotal, 3);
  assert.equal(summary.dosesTaken, 1);
  assert.equal(summary.dosesMissed, 1, "the 20:00 slot, not the snoozed one");
  assert.equal(summary.entries.length, 1);
  assert.equal(summary.checkin?.mood, 3);

  // A day with no medicine and no notes still answers, with zeroes.
  const empty = summarizeDayHealth({
    checkin: null,
    medications: [],
    doses: [],
    entries: [],
    date: "2026-12-06",
    now: "2026-12-06T21:00",
  });
  assert.equal(empty.dosesTotal, 0);
  assert.equal(empty.checkin, null);
});

// -- The four-week trend -----------------------------------------------------

test("the trend is four weeks ending today, with the window's edges included", () => {
  const weeks = moodSleepTrend(
    [
      // 27 days before: the first day of the oldest window.
      checkin({ uid: "a", log_date: "2026-11-09", mood: 5, sleep_hours: 8 }),
      // 28 days before: one day outside it.
      checkin({ uid: "b", log_date: "2026-11-08", mood: 1, sleep_hours: 2 }),
      checkin({ uid: "c", log_date: "2026-12-06", mood: 3, sleep_hours: 6 }),
    ],
    4,
    "2026-12-06",
  );
  assert.equal(weeks.length, 4);
  assert.equal(weeks[0]?.from, "2026-11-09");
  assert.equal(weeks[0]?.to, "2026-11-15");
  assert.equal(weeks[0]?.mood, 5);
  assert.equal(weeks[0]?.sleep, 8);
  assert.equal(weeks[0]?.days, 1);
  // The day one past the window is in no week at all.
  assert.equal(
    weeks.reduce((sum, week) => sum + week.days, 0),
    2,
    "the 2026-11-08 check-in is outside the four weeks",
  );
  assert.equal(weeks[3]?.to, "2026-12-06");
  assert.equal(weeks[3]?.mood, 3);
  // A week nobody wrote in is empty, not a zero.
  assert.equal(weeks[1]?.mood, null);
  assert.equal(weeks[1]?.sleep, null);
  assert.deepEqual(moodSleepTrend([], 4, "not-a-date"), []);
});

test("a week's averages are over the days written, to a tenth", () => {
  const weeks = moodSleepTrend(
    [
      checkin({ uid: "a", log_date: "2026-12-04", mood: 4, sleep_hours: 7 }),
      checkin({ uid: "b", log_date: "2026-12-05", mood: 5, sleep_hours: 8 }),
      checkin({ uid: "c", log_date: "2026-12-06", mood: 3, sleep_hours: 6.4 }),
    ],
    1,
    "2026-12-06",
  );
  // 4+5+3 = 12 over three days.
  assert.equal(weeks[0]?.mood, 4);
  assert.equal(weeks[0]?.sleep, 7.1, "21.4 over three days, rounded");
  assert.equal(weeks[0]?.days, 3);
});

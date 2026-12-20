// The Android reminder seam has no device here, but its rules are pure and
// worth pinning: no reminder text in the alarm with previews off, and an alarm
// that already fired must settle its row exactly like the desktop ticker would.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  deliveredOutcomes,
  isAndroidPlatform,
  missedOutcomes,
  reminderSyncRows,
} from "./android-reminders.ts";
import type { ReminderRow } from "./types.ts";

function row(over: Partial<ReminderRow> = {}): ReminderRow {
  return {
    id: 1,
    title: "Water the plants",
    remind_at: "2026-11-03T14:05",
    repeat: "none",
    note: "kitchen + balcony",
    fired: 0,
    created_at: "2026-11-01T08:00",
    ...over,
  };
}

test("with previews off the alarm carries no reminder text", () => {
  const [payload] = reminderSyncRows([row()], false);
  assert.ok(payload);
  assert.equal(payload.title, "Reminder due");
  assert.equal(payload.body, "Open Purple Memo to see the reminder.");
  assert.ok(!JSON.stringify(payload).includes("plants"), "no title leak");
  assert.ok(!JSON.stringify(payload).includes("balcony"), "no note leak");
  assert.equal(payload.due, "2026-11-03T14:05");
});

test("with previews on the alarm carries the reminder text", () => {
  const [payload] = reminderSyncRows([row()], true);
  assert.equal(payload?.title, "Reminder: Water the plants");
  assert.equal(payload?.body, "kitchen + balcony");
});

test("an already-fired row is not armed again", () => {
  assert.deepEqual(reminderSyncRows([row({ fired: 1 })], true), []);
});

test("a delivered one-shot settles as fired; a repeating one re-arms", () => {
  const outcomes = deliveredOutcomes(
    [
      row({ id: 4 }),
      row({ id: 9, repeat: "daily", remind_at: "2026-11-01T09:00" }),
    ],
    [4, 9],
    "2026-11-03T14:10",
  );
  assert.deepEqual(outcomes, [
    { id: 4, nextRemindAt: null },
    // The next occurrence strictly after "now": the 09:00 slot on the 3rd has
    // already passed at 14:10, so the walk lands on the 4th.
    { id: 9, nextRemindAt: "2026-11-04T09:00" },
  ]);
});

test("ids that did not fire, and rows another path settled, are untouched", () => {
  assert.deepEqual(
    deliveredOutcomes([row({ id: 2 })], [], "2026-11-03T14:10"),
    [],
  );
  assert.deepEqual(
    deliveredOutcomes([row({ id: 3, fired: 1 })], [3], "2026-11-03T14:10"),
    [],
    "an acknowledged reminder must not be resurrected by a stale report",
  );
});

test("a reminder that came due while the phone was off settles as missed", () => {
  // Due 14:05, never delivered, now 14:10: the bridge armed nothing and
  // reported nothing — the missed path is the only thing that closes it.
  assert.deepEqual(missedOutcomes([row({ id: 5 })], [], "2026-11-03T14:10"), [
    { id: 5, nextRemindAt: null },
  ]);
});

test("a missed repeating reminder rolls to its next future occurrence", () => {
  assert.deepEqual(
    missedOutcomes(
      [row({ id: 6, repeat: "daily", remind_at: "2026-11-01T09:00" })],
      [],
      "2026-11-03T14:10",
    ),
    [{ id: 6, nextRemindAt: "2026-11-04T09:00" }],
  );
});

test("delivered, future and already-settled rows are never missed", () => {
  const now = "2026-11-03T14:10";
  // Delivered ids settle through the delivered path, never both.
  assert.deepEqual(missedOutcomes([row({ id: 7 })], [7], now), []);
  // Not yet due.
  assert.deepEqual(
    missedOutcomes([row({ id: 8, remind_at: "2026-11-03T15:00" })], [], now),
    [],
  );
  // Already settled by another path.
  assert.deepEqual(missedOutcomes([row({ id: 9, fired: 1 })], [], now), []);
});

test("the platform check is false outside the Android webview", () => {
  assert.equal(isAndroidPlatform(), false);
});

test("the Android reconcile is under water/medicine enablement and single-flight", () => {
  const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
  assert.ok(
    app.includes("androidEnabled") && app.includes("reminderPolls.waterMed"),
    "the reconcile runs while the database is readable, not only unlocked",
  );
  // The guard is a hook-level ref shared across effect re-runs: a per-effect
  // guard would let a locked pass race the still-running unlocked one, whose
  // preview-title alarms could land after the lock. A trigger mid-run asks
  // for one rerun with the newest closure instead.
  assert.match(app, /const androidSyncGuard = useRef</);
  assert.ok(
    app.includes("if (guard.running)") && app.includes("guard.rerun = true"),
    "overlapping sync triggers must not run at once, across lock too",
  );
  assert.ok(
    app.includes("void guard.latest?.()"),
    "the newest (locked) pass reruns when the old one finishes",
  );
  assert.ok(
    !app.includes("let syncInFlight"),
    "no per-effect guard may come back",
  );
  assert.ok(
    app.includes("preview = locked ? false : previewStored"),
    "task titles stay generic while locked",
  );
});

test("permission off arms future alarms but consumes nothing due", () => {
  const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
  const arm = app.indexOf("await syncAndroidReminders(");
  const gate = app.indexOf("if (!granted) return;");
  assert.ok(arm >= 0 && gate > arm, "the gate sits after the arming sync");
  // Everything that would spend a due reminder invisibly — fallback
  // notifications, slot marks, settling — is below the gate, so due rows
  // and slots survive until permission is granted.
  for (const consuming of [
    "waterLastReminderSlot, plan.slot",
    "rememberMedNotifiedSlots(deliveredMedSlots",
    "missedOutcomes(rows",
    "tasksRepo.settleReminders(settled)",
  ]) {
    assert.ok(
      app.indexOf(consuming) > gate,
      `${consuming} must stay behind the permission gate`,
    );
  }
});

test("the reminder bridge serializes its shared-preference writes", () => {
  const source = readFileSync(
    new URL(
      "../../src-tauri/gen/android/app/src/main/java/com/minlulin/purplememo/Reminders.kt",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(source, /private val prefsLock = Any\(\)/);
  for (const name of ["sync", "deliver", "rearm", "clearAll"]) {
    assert.match(
      source,
      new RegExp(`fun ${name}\\([\\s\\S]{0,300}?synchronized\\(prefsLock\\)`),
      `${name} must hold the prefs lock`,
    );
  }
});

test("reset clear covers alarms, posted cards and every preference key", () => {
  const source = readFileSync(
    new URL(
      "../../src-tauri/gen/android/app/src/main/java/com/minlulin/purplememo/Reminders.kt",
      import.meta.url,
    ),
    "utf8",
  );
  const clear =
    /private fun clearAllLocked[\s\S]*?\n {4}\}/.exec(source)?.[0] ?? "";
  assert.ok(clear.length > 0, "clearAllLocked must exist");
  // Whole-file clear, posted notifications cancelled, and a partial clear
  // (unreadable pending set / no AlarmManager) reported as failed rather
  // than claimed as success.
  assert.match(clear, /store\.edit\(\)\.clear\(\)\.commit\(\)/);
  assert.match(clear, /cancelAll\(\)/);
  assert.match(clear, /pendingUnreadable/);
  assert.match(clear, /failed: armed reminders could not be listed/);
  assert.match(clear, /failed: reminder alarms could not be cancelled/);
});

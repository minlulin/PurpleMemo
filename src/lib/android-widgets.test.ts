// The widgets' webview half: what the mirror carries, what a tap means, and the
// rule that a tap never writes while the app is locked.
//
// The Kotlin files are read here for the same reason `android-share.test.ts`
// reads ShareIntake: the phone and the webview build the same strings, and a
// rename on one side would leave every tap pointing at nothing.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  applyWidgetAction,
  buildWidgetMirror,
  clipWidgetLabel,
  formatWidgetAction,
  MAX_WIDGET_MIRROR_CHARS,
  parseWidgetAction,
  publishWidgetMirror,
  takeWidgetAction,
  WIDGET_HABIT_LIMIT,
  WIDGET_LABEL_CHARS,
  WIDGET_TASK_LIMIT,
  type WidgetMirror,
  type WidgetWords,
} from "./android-widgets.ts";
import type { TodayPlan } from "./today.ts";

const WORDS: WidgetWords = {
  title: "Today",
  date: "12 Dec",
  empty: "Nothing asks for you today",
  capture: "New memo",
};

function plan(overrides: Partial<TodayPlan> = {}): TodayPlan {
  return {
    tasks: [
      {
        id: 7,
        uid: "task-uid-7",
        title: "Pay rent",
        dueDate: "2026-12-08",
        overdue: true,
      },
      {
        id: 9,
        uid: "task-uid-9",
        title: "Call the clinic",
        dueDate: "2026-12-08",
        overdue: false,
      },
    ],
    reminders: [],
    habits: [
      { id: 3, uid: "habit-uid-3", name: "Walk", targetAmount: 0 },
      {
        id: 4,
        uid: "habit-uid-4",
        name: "Water plants",
        targetAmount: 500,
      },
    ],
    waiting: 4,
    empty: false,
    ...overrides,
  };
}

/** The four files the widget code lives in, read from disk. */
function kotlin(name: string): string {
  return readFileSync(
    new URL(
      `../../src-tauri/gen/android/app/src/main/java/com/minlulin/purplememo/${name}.kt`,
      import.meta.url,
    ),
    "utf8",
  );
}

test("the mirror carries today's tasks and the habits still owed a tap", () => {
  const mirror = buildWidgetMirror(plan(), WORDS);
  assert.deepEqual(mirror.tasks, [
    { id: 7, uid: "task-uid-7", title: "Pay rent" },
    { id: 9, uid: "task-uid-9", title: "Call the clinic" },
  ]);
  assert.deepEqual(mirror.habits, [
    { id: 3, uid: "habit-uid-3", name: "Walk" },
    { id: 4, uid: "habit-uid-4", name: "Water plants" },
  ]);
  // The words travel with it, so the widget needs no Android localization.
  assert.equal(mirror.title, "Today");
  assert.equal(mirror.empty, "Nothing asks for you today");
});

test("the mirror keeps a bounded number of rows, tasks before habits", () => {
  const many = plan({
    tasks: Array.from({ length: 9 }, (_, i) => ({
      id: i + 1,
      uid: `task-uid-${i + 1}`,
      title: `Task ${i + 1}`,
      dueDate: "2026-12-08",
      overdue: false,
    })),
    habits: Array.from({ length: 8 }, (_, i) => ({
      id: 100 + i,
      uid: `habit-uid-${i + 1}`,
      name: `Habit ${i + 1}`,
      targetAmount: 0,
    })),
  });
  const mirror = buildWidgetMirror(many, WORDS);
  assert.equal(mirror.tasks.length, WIDGET_TASK_LIMIT);
  assert.equal(mirror.habits.length, WIDGET_HABIT_LIMIT);
  assert.equal(
    mirror.tasks[0]?.id,
    1,
    "the plan's order is kept, not re-sorted",
  );
});

test("a long title is collapsed and clipped rather than wrapped for ever", () => {
  const clipped = clipWidgetLabel(`  Pay\n\n  the   rent ${"x".repeat(80)}  `);
  assert.equal(clipped.length, WIDGET_LABEL_CHARS);
  assert.ok(clipped.startsWith("Pay the rent"), clipped);
  assert.ok(clipped.endsWith("…"), "a cut label says it was cut");
  assert.equal(clipWidgetLabel("Walk"), "Walk");
});

test("an empty day still produces a mirror the widget can draw", () => {
  const mirror = buildWidgetMirror(
    plan({ tasks: [], habits: [], waiting: 0, empty: true }),
    WORDS,
  );
  assert.deepEqual(mirror.tasks, []);
  assert.deepEqual(mirror.habits, []);
  assert.equal(mirror.empty, "Nothing asks for you today");
  assert.ok(JSON.stringify(mirror).length < MAX_WIDGET_MIRROR_CHARS);
});

test("a tap reads back as the task or habit it names, and nothing else", () => {
  assert.deepEqual(parseWidgetAction("epoch-1:task:task-uid-7"), {
    kind: "task",
    uid: "task-uid-7",
    epoch: "epoch-1",
  });
  assert.deepEqual(parseWidgetAction(" epoch-1:habit:habit-uid-4 "), {
    kind: "habit",
    uid: "habit-uid-4",
    epoch: "epoch-1",
  });
  assert.deepEqual(parseWidgetAction("epoch-1:capture"), {
    kind: "capture",
    epoch: "epoch-1",
  });
  for (const bad of [
    null,
    undefined,
    "",
    // Legacy actions without an epoch or with numeric row ids are refused.
    "task:7",
    "habit:4",
    "capture",
    "epoch-1:task:7",
    "epoch-1:habit:4",
    "epoch-1:task:0",
    "epoch-1:task:-1",
    "epoch-1:task:7.5",
    "epoch-1:note:abc",
    "epoch-1:capture:1",
    "epoch-1:task:99999999999999999999",
    ":task:uid",
    "epoch-1:",
  ]) {
    assert.equal(parseWidgetAction(bad), null, `${String(bad)} must not parse`);
  }
});

test("an action round-trips through the string the phone stores", () => {
  assert.equal(
    formatWidgetAction({ kind: "capture", epoch: "epoch-1" }),
    "epoch-1:capture",
  );
  for (const action of [
    { kind: "task", uid: "task-uid-12", epoch: "epoch-1" },
    { kind: "habit", uid: "habit-uid-4", epoch: "epoch-1" },
  ] as const) {
    assert.deepEqual(parseWidgetAction(formatWidgetAction(action)), action);
  }
  assert.throws(() =>
    formatWidgetAction({ kind: "task", uid: "12", epoch: "epoch-1" }),
  );
});

test("a task tap marks the task done, and a habit tap marks today done", async () => {
  const calls: string[] = [];
  const deps = {
    unlocked: true,
    currentEpoch: "epoch-1",
    today: "2026-12-08",
    done: async (uid: string, day: string) => {
      calls.push(`done:${uid}:${day}`);
      return true;
    },
    markHabitDone: async (uid: string, day: string) => {
      calls.push(`done-habit:${uid}:${day}`);
      return true;
    },
  };
  assert.equal(
    await applyWidgetAction(
      { kind: "task", uid: "task-uid-7", epoch: "epoch-1" },
      deps,
    ),
    "done",
  );
  assert.equal(
    await applyWidgetAction(
      { kind: "habit", uid: "habit-uid-3", epoch: "epoch-1" },
      deps,
    ),
    "done",
  );
  assert.deepEqual(calls, [
    "done:task-uid-7:2026-12-08",
    "done-habit:habit-uid-3:2026-12-08",
  ]);
});

test("a tap writes nothing while the app is locked", async () => {
  const calls: string[] = [];
  const deps = {
    unlocked: false,
    currentEpoch: "epoch-1",
    today: "2026-12-08",
    done: async (uid: string) => {
      calls.push(`done:${uid}`);
      return true;
    },
    markHabitDone: async (uid: string) => {
      calls.push(`habit:${uid}`);
      return true;
    },
  };
  assert.equal(
    await applyWidgetAction(
      { kind: "task", uid: "task-uid-7", epoch: "epoch-1" },
      deps,
    ),
    "locked",
  );
  assert.equal(
    await applyWidgetAction(
      { kind: "habit", uid: "habit-uid-3", epoch: "epoch-1" },
      deps,
    ),
    "locked",
  );
  assert.deepEqual(calls, [], "the lock is the whole guarantee, not a warning");
});

test("a pre-reset action is a stale no-op, never a write", async () => {
  const calls: string[] = [];
  const deps = {
    unlocked: true,
    currentEpoch: "epoch-2",
    today: "2026-12-08",
    done: async (uid: string) => {
      calls.push(`done:${uid}`);
      return true;
    },
    markHabitDone: async (uid: string) => {
      calls.push(`habit:${uid}`);
      return true;
    },
  };
  for (const action of [
    { kind: "task", uid: "task-uid-7", epoch: "epoch-1" },
    { kind: "habit", uid: "habit-uid-3", epoch: "epoch-1" },
    { kind: "capture", epoch: "epoch-1" },
  ] as const) {
    assert.equal(await applyWidgetAction(action, deps), "stale");
  }
  assert.deepEqual(calls, []);
});

test("the memo tap asks the caller to open the box instead of writing", async () => {
  const outcome = await applyWidgetAction(
    { kind: "capture", epoch: "epoch-1" },
    {
      unlocked: true,
      currentEpoch: "epoch-1",
      today: "2026-12-08",
      done: async () => assert.fail("a capture must not complete a task"),
      markHabitDone: async () => assert.fail("a capture must not mark a habit"),
    },
  );
  assert.equal(outcome, "capture");
});

test("a write that fails is reported, never swallowed into success", async () => {
  const outcome = await applyWidgetAction(
    { kind: "task", uid: "task-uid-7", epoch: "epoch-1" },
    {
      unlocked: true,
      currentEpoch: "epoch-1",
      today: "2026-12-08",
      done: async () => {
        throw new Error("no");
      },
      markHabitDone: async () => true,
    },
  );
  assert.equal(outcome, "failed");
});

test("a tap on a deleted or moved row is a silent noop, never done", async () => {
  // The repositories answer false when nothing was written (task deleted or
  // moved off today, habit deleted or already answered); the outcome must
  // not be "done", or the shell would toast success for a write that never
  // happened.
  const deps = {
    unlocked: true,
    currentEpoch: "epoch-1",
    today: "2026-12-08",
    done: async () => false,
    markHabitDone: async () => false,
  };
  assert.equal(
    await applyWidgetAction(
      { kind: "task", uid: "task-uid-7", epoch: "epoch-1" },
      deps,
    ),
    "noop",
  );
  assert.equal(
    await applyWidgetAction(
      { kind: "habit", uid: "habit-uid-3", epoch: "epoch-1" },
      deps,
    ),
    "noop",
  );
});

test("an all-digit UUID is a valid token; a numeric row id still is not", () => {
  // A UUID's hex can happen to be all digits. Rejecting it would silently
  // drop that row from the mirror and refuse its tap (and an all-digit
  // epoch would refuse every tap).
  const uid = "12345678-1234-4123-8123-123456789012";
  const epoch = "87654321-4321-4432-8432-210987654321";
  assert.deepEqual(parseWidgetAction(`${epoch}:task:${uid}`), {
    kind: "task",
    uid,
    epoch,
  });
  assert.equal(
    formatWidgetAction({ kind: "habit", uid, epoch }),
    `${epoch}:habit:${uid}`,
  );
  const mirror = buildWidgetMirror(
    plan({
      tasks: [
        { id: 7, uid, title: "Pay rent", dueDate: "2026-12-08", overdue: true },
      ],
      habits: [],
    }),
    WORDS,
    epoch,
  );
  assert.deepEqual(mirror.tasks, [{ id: 7, uid, title: "Pay rent" }]);
  assert.equal(mirror.epoch, epoch, "the mirror carries its workspace epoch");
  assert.equal(parseWidgetAction(`${epoch}:task:12345678`), null);
});

test("off the phone, publishing and taking answer without touching native", async () => {
  // Node is not the Android webview: both calls are inert here, which is what
  // keeps the desktop call sites safe.
  assert.equal(
    await publishWidgetMirror(buildWidgetMirror(plan(), WORDS)),
    false,
  );
  assert.equal(await takeWidgetAction(), null);
});

test("the Kotlin slot keeps the same 8 KiB bound", () => {
  const source = kotlin("WidgetBridge");
  const declared = /MAX_MIRROR_CHARS\s*=\s*(\d+)\s*\*\s*(\d+)/.exec(source);
  assert.ok(declared !== null, "WidgetBridge.MAX_MIRROR_CHARS not found");
  assert.equal(
    Number(declared[1]) * Number(declared[2]),
    MAX_WIDGET_MIRROR_CHARS,
    "the phone slot and the webview must bound the mirror at the same size",
  );
});

test("the providers build exactly the actions this module parses", () => {
  const today = kotlin("TodayWidgetProvider");
  assert.ok(
    today.includes('"task:$uid"') && today.includes('"habit:$uid"'),
    "TodayWidgetProvider must build task:UID and habit:UID actions",
  );
  assert.ok(
    !today.includes("task:$id") && !today.includes("habit:$id"),
    "the widget must never build a numeric-id action",
  );
  assert.ok(today.includes('optString("uid"'), "row actions use the UID");
  const capture = kotlin("CaptureWidgetProvider");
  assert.ok(
    /open\(context, "capture"/.test(capture),
    "CaptureWidgetProvider must leave the capture action this module knows",
  );
  // And the mirror keys both sides read.
  assert.ok(today.includes('optJSONArray("tasks")'));
  assert.ok(today.includes('optJSONArray("habits")'));
});

test("native publish, accept, take and reset-clear are serialized under one lock", () => {
  const bridge = kotlin("WidgetBridge");
  assert.match(bridge, /private val lock = Any\(\)/);
  const publish = /fun publish\([\s\S]*?\n {2}\}/.exec(bridge)?.[0] ?? "";
  const accept = /fun accept\([\s\S]*?\n {2}\}/.exec(bridge)?.[0] ?? "";
  const take = /fun take\(\)[\s\S]*?\n {2}\}/.exec(bridge)?.[0] ?? "";
  const clear = /fun clearAll\([\s\S]*?\n {2}\}/.exec(bridge)?.[0] ?? "";
  for (const [name, body] of [
    ["publish", publish],
    ["accept", accept],
    ["take", take],
    ["clearAll", clear],
  ] as const) {
    assert.ok(
      body.includes("synchronized(lock)"),
      `${name} must hold the action lock`,
    );
  }
  assert.match(
    take,
    /remove\(KEY_ACTION\)\.commit\(\)/,
    "take must remove synchronously while holding the lock",
  );
  assert.ok(
    !take.includes("substring("),
    "take returns the stamped action so the webview checks its epoch",
  );
  // Reset-clear empties the whole prefs file (no legacy key survives) and
  // re-seeds only the rotated epoch.
  assert.match(clear, /\.clear\(\)\s*\.putString\(KEY_EPOCH, fresh\)/);
  // The mirror's embedded epoch is checked inside the lock, so a publish in
  // flight across a reset is refused instead of resurrecting pre-reset
  // titles after clearAll; and no commit() answer is ignored.
  assert.ok(
    publish.includes('optString("epoch"') && publish.includes('"stale"'),
    "publish must refuse a mirror from a previous workspace epoch",
  );
  assert.ok(
    publish.includes("putString(KEY_MIRROR, text).commit()"),
    "publish stores synchronously under the lock, not via apply()",
  );
  for (const checked of [
    "if (!store.edit().putString(KEY_EPOCH, fresh).commit())",
    "if (!prefs(context).edit().putString(KEY_ACTION, text).commit())",
    "if (!store.edit().remove(KEY_ACTION).commit())",
  ]) {
    assert.ok(bridge.includes(checked), `commit() answer checked: ${checked}`);
  }
});

test("the app poller is single-flight and widget writes use idempotent UID paths", () => {
  const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
  assert.ok(app.includes("widgetPollBusyRef"), "one in-flight guard");
  assert.ok(
    app.includes("tasksRepo.completeTaskByUid("),
    "widget tasks go through the repeat-aware complete path by UID",
  );
  assert.ok(
    app.includes("habitsRepo.markDoneByUid("),
    "widget habits use the dedicated mark-done operation",
  );
  assert.ok(!app.includes("habitsRepo.toggleLog("), "never toggle a habit");
  const widgetBlock =
    /useEffect\(\(\) => \{\s*if \(!isAndroidPlatform\(\) \|\| !unlocked\) return;[\s\S]*?\}, \[unlocked, toast, t, openCapture\]\);/.exec(
      app,
    )?.[0] ?? "";
  assert.ok(widgetBlock.length > 0, "widget effect must exist");
  assert.ok(!widgetBlock.includes("tasksRepo.toggleTask("));
  assert.ok(widgetBlock.includes("getWidgetEpoch()"));
  assert.ok(widgetBlock.includes("unlockedRef.current"));
});

test("the widget's words travel in Burmese unharmed", () => {
  // The panel cannot read Android's own string resources for these: the mirror
  // carries them, in the language chosen inside the app. So the JSON round trip
  // is the test — a script that came back mangled would show boxes on a home
  // screen, which is the one surface nobody thinks to check.
  const words: WidgetWords = {
    title: "ယနေ့",
    date: "၈ ဒီဇင်ဘာ",
    empty: "ယနေ့ သင့်ထံ တောင်းဆိုသည့်အရာ မရှိပါ",
    capture: "မှတ်စုအသစ်",
  };
  const mirror = buildWidgetMirror(
    plan({
      tasks: [
        {
          id: 1,
          uid: "task-uid-1",
          title: "ဆေးခန်းကို ဖုန်းဆက်ပါ",
          dueDate: "2026-12-08",
          overdue: false,
        },
      ],
      habits: [
        {
          id: 2,
          uid: "habit-uid-2",
          name: "လမ်းလျှောက်",
          targetAmount: 0,
        },
      ],
    }),
    words,
  );
  const json = JSON.stringify(mirror);
  assert.ok(json.length <= MAX_WIDGET_MIRROR_CHARS);
  const back = JSON.parse(json) as WidgetMirror;
  assert.equal(back.title, words.title);
  assert.equal(back.empty, words.empty);
  assert.equal(back.capture, words.capture);
  assert.equal(back.tasks[0]?.title, "ဆေးခန်းကို ဖုန်းဆက်ပါ");
  assert.equal(back.habits[0]?.name, "လမ်းလျှောက်");
  // Both sides measure the slot in UTF-16 code units (`String.length` in Kotlin,
  // `String.length` here), so the 8 KiB bound compares the same thing and a
  // clipped Burmese label is clipped to the same number of units on both.
  assert.equal(clipWidgetLabel("က".repeat(60)).length, WIDGET_LABEL_CHARS);
});

test("every row of a full Burmese day still fits the phone's slot", () => {
  const words: WidgetWords = {
    title: "ယနေ့",
    date: "၈ ဒီဇင်ဘာ",
    empty: "ယနေ့ သင့်သံ တောင်းဆိုသည့်အရာ မရှိပါ",
    capture: "မှတ်စုအသစ်",
  };
  const mirror = buildWidgetMirror(
    plan({
      tasks: Array.from({ length: 12 }, (_, i) => ({
        id: i + 1,
        uid: `task-uid-${i + 1}`,
        title: `အလုပ်တာ၀န် ${i + 1} ${"က".repeat(60)}`,
        dueDate: "2026-12-08",
        overdue: false,
      })),
      habits: Array.from({ length: 8 }, (_, i) => ({
        id: 100 + i,
        uid: `habit-uid-${i + 1}`,
        name: `အလေ့အထ ${i + 1} ${"က".repeat(60)}`,
        targetAmount: 0,
      })),
    }),
    words,
  );
  // The worst case that can reach the phone: every row at the label cap.
  assert.ok(
    JSON.stringify(mirror).length < MAX_WIDGET_MIRROR_CHARS,
    "a full day of clipped rows must fit the slot, not be refused by it",
  );
});

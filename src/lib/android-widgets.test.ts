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
      { id: 7, title: "Pay rent", dueDate: "2026-12-08", overdue: true },
      {
        id: 9,
        title: "Call the clinic",
        dueDate: "2026-12-08",
        overdue: false,
      },
    ],
    reminders: [],
    habits: [
      { id: 3, name: "Walk", targetAmount: 0 },
      { id: 4, name: "Water plants", targetAmount: 500 },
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
    { id: 7, title: "Pay rent" },
    { id: 9, title: "Call the clinic" },
  ]);
  assert.deepEqual(mirror.habits, [
    { id: 3, name: "Walk" },
    { id: 4, name: "Water plants" },
  ]);
  // The words travel with it, so the widget needs no Android localization.
  assert.equal(mirror.title, "Today");
  assert.equal(mirror.empty, "Nothing asks for you today");
});

test("the mirror keeps a bounded number of rows, tasks before habits", () => {
  const many = plan({
    tasks: Array.from({ length: 9 }, (_, i) => ({
      id: i + 1,
      title: `Task ${i + 1}`,
      dueDate: "2026-12-08",
      overdue: false,
    })),
    habits: Array.from({ length: 8 }, (_, i) => ({
      id: 100 + i,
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
  assert.deepEqual(parseWidgetAction("task:7"), { kind: "task", id: 7 });
  assert.deepEqual(parseWidgetAction(" habit:4 "), { kind: "habit", id: 4 });
  assert.deepEqual(parseWidgetAction("capture"), { kind: "capture" });
  for (const bad of [
    null,
    undefined,
    "",
    "task:0",
    "task:-1",
    "task:abc",
    "task:7.5",
    "note:7",
    "capture:1",
    "task:99999999999999999999",
  ]) {
    assert.equal(parseWidgetAction(bad), null, `${String(bad)} must not parse`);
  }
});

test("an action round-trips through the string the phone stores", () => {
  assert.equal(formatWidgetAction({ kind: "capture" }), "capture");
  for (const action of [
    { kind: "task", id: 12 },
    { kind: "habit", id: 4 },
  ] as const) {
    assert.deepEqual(parseWidgetAction(formatWidgetAction(action)), action);
  }
});

test("a task tap marks the task done, and a habit tap logs today", async () => {
  const calls: string[] = [];
  const deps = {
    unlocked: true,
    today: "2026-12-08",
    done: async (id: number) => {
      calls.push(`done:${id}`);
    },
    log: async (id: number, day: string) => {
      calls.push(`log:${id}:${day}`);
    },
  };
  assert.equal(await applyWidgetAction({ kind: "task", id: 7 }, deps), "done");
  assert.equal(await applyWidgetAction({ kind: "habit", id: 3 }, deps), "done");
  assert.deepEqual(calls, ["done:7", "log:3:2026-12-08"]);
});

test("a tap writes nothing while the app is locked", async () => {
  const calls: string[] = [];
  const deps = {
    unlocked: false,
    today: "2026-12-08",
    done: async (id: number) => {
      calls.push(`done:${id}`);
    },
    log: async (id: number, day: string) => {
      calls.push(`log:${id}:${day}`);
    },
  };
  assert.equal(
    await applyWidgetAction({ kind: "task", id: 7 }, deps),
    "locked",
  );
  assert.equal(
    await applyWidgetAction({ kind: "habit", id: 3 }, deps),
    "locked",
  );
  assert.deepEqual(calls, [], "the lock is the whole guarantee, not a warning");
});

test("the memo tap asks the caller to open the box instead of writing", async () => {
  const outcome = await applyWidgetAction(
    { kind: "capture" },
    {
      unlocked: true,
      today: "2026-12-08",
      done: async () => assert.fail("a capture must not complete a task"),
      log: async () => assert.fail("a capture must not log a habit"),
    },
  );
  assert.equal(outcome, "capture");
});

test("a write that fails is reported, never swallowed into success", async () => {
  const outcome = await applyWidgetAction(
    { kind: "task", id: 7 },
    {
      unlocked: true,
      today: "2026-12-08",
      done: async () => {
        throw new Error("no");
      },
      log: async () => undefined,
    },
  );
  assert.equal(outcome, "failed");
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
    today.includes('"task:$id"') && today.includes('"habit:$id"'),
    "TodayWidgetProvider must build the task:ID and habit:ID actions",
  );
  const capture = kotlin("CaptureWidgetProvider");
  assert.ok(
    /open\(context, "capture"/.test(capture),
    "CaptureWidgetProvider must leave the capture action this module knows",
  );
  // And the mirror keys both sides read.
  assert.ok(today.includes('optJSONArray("tasks")'));
  assert.ok(today.includes('optJSONArray("habits")'));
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
          title: "ဆေးခန်းကို ဖုန်းဆက်ပါ",
          dueDate: "2026-12-08",
          overdue: false,
        },
      ],
      habits: [{ id: 2, name: "လမ်းလျှောက်", targetAmount: 0 }],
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
        title: `အလုပ်တာ၀န် ${i + 1} ${"က".repeat(60)}`,
        dueDate: "2026-12-08",
        overdue: false,
      })),
      habits: Array.from({ length: 8 }, (_, i) => ({
        id: 100 + i,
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

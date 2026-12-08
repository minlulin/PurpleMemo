// The Android home-screen widgets, from the app's side.
//
// Two widgets ship (Batch 7): **Today** — the day's tasks and the habits still
// owed a check-in, one tap each — and **Quick Capture** — one tap, the memo box.
// This module is the whole webview half of them, and it is deliberately three
// small things:
//
// * **A mirror out.** {@link buildWidgetMirror} turns the plan the Dashboard
//   already built into the little summary the widget draws, and
//   {@link publishWidgetMirror} hands it to the phone. The widget cannot read the
//   database — it is encrypted, and only the app's boot path holds the key — so
//   the app publishes what it has instead of letting a launcher process try.
// * **A tap back.** A widget tap stores one action string and opens the app.
//   {@link takeWidgetAction} is how the unlocked webview collects it;
//   {@link applyWidgetAction} is the only thing that writes, and it refuses
//   outright when the workspace is locked. A home screen is not a way past the
//   PIN: the same rule the share sheet follows.
// * **A bounded label.** Everything the widget shows is clipped and counted
//   here, so a 400-character task title cannot turn the widget into a wall of
//   text or push the mirror past the phone's slot.
//
// Nothing here runs on the desktop: there is no home screen to put a widget on,
// and the two commands are no-ops there (Rust: `widgets.rs`).

import { invoke } from "@tauri-apps/api/core";
import { isAndroidPlatform } from "./android-reminders.ts";
import type { TodayPlan } from "./today.ts";

/**
 * The most mirror JSON the phone keeps — 8 KiB.
 *
 * The native slot uses the same number (`WidgetBridge.MAX_MIRROR_CHARS`), and
 * `android-widgets.test.ts` reads that file so the two cannot drift apart.
 */
export const MAX_WIDGET_MIRROR_CHARS = 8 * 1024;

/** Rows the widget shows. Past this it is a list, and a list is the app. */
export const WIDGET_TASK_LIMIT = 4;
export const WIDGET_HABIT_LIMIT = 3;

/** One row's label is clipped to this, so a long title cannot fill the widget. */
export const WIDGET_LABEL_CHARS = 48;

/** The widget's own words, in the language the user chose inside the app. */
export interface WidgetWords {
  title: string;
  /** The day, already formatted (`12 Dec`). */
  date: string;
  /** What the widget says when nothing asks for a tap. */
  empty: string;
  /** The Quick Capture button's label. */
  capture: string;
}

/** What one widget draws. Small on purpose; see the module comment. */
export interface WidgetMirror extends WidgetWords {
  tasks: { id: number; title: string }[];
  habits: { id: number; name: string }[];
}

/** A widget tap, as the app understands it. */
export type WidgetAction =
  | { kind: "task"; id: number }
  | { kind: "habit"; id: number }
  | { kind: "capture" };

/** Collapse whitespace and clip to {@link WIDGET_LABEL_CHARS}. */
export function clipWidgetLabel(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > WIDGET_LABEL_CHARS
    ? `${collapsed.slice(0, WIDGET_LABEL_CHARS - 1).trimEnd()}…`
    : collapsed;
}

/**
 * The day's summary for the widget.
 *
 * The lists come from {@link TodayPlan}, so the widget and the Dashboard's own
 * summary can never disagree about what asks for a tap today: same filter, same
 * order, same day. Tasks that are late come first because the plan already
 * ordered them that way.
 */
export function buildWidgetMirror(
  plan: TodayPlan,
  words: WidgetWords,
): WidgetMirror {
  return {
    title: clipWidgetLabel(words.title),
    date: clipWidgetLabel(words.date),
    empty: clipWidgetLabel(words.empty),
    capture: clipWidgetLabel(words.capture),
    tasks: plan.tasks
      .slice(0, WIDGET_TASK_LIMIT)
      .map((task) => ({ id: task.id, title: clipWidgetLabel(task.title) })),
    habits: plan.habits
      .slice(0, WIDGET_HABIT_LIMIT)
      .map((habit) => ({ id: habit.id, name: clipWidgetLabel(habit.name) })),
  };
}

/**
 * The action string a widget tap leaves — `task:12`, `habit:4`, `capture`.
 *
 * `TodayWidgetProvider` builds the same three shapes from the mirror's ids; the
 * test reads that file so a rename cannot quietly turn every tap into nothing.
 */
export function formatWidgetAction(action: WidgetAction): string {
  return action.kind === "capture" ? "capture" : `${action.kind}:${action.id}`;
}

/**
 * Read an action string, or `null` when it is not one this build knows.
 *
 * The value arrived from the launcher, so it is validated rather than trusted:
 * a positive integer id after a known kind, nothing else. An unknown string is
 * dropped, which is the honest outcome for a tap left by a future version.
 */
export function parseWidgetAction(
  raw: string | null | undefined,
): WidgetAction | null {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text === "capture") return { kind: "capture" };
  const match = /^(task|habit):([1-9]\d*)$/.exec(text);
  if (match === null) return null;
  const id = Number(match[2]);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return match[1] === "task" ? { kind: "task", id } : { kind: "habit", id };
}

/** The Rust shape `take_widget_action` answers with. */
type NativeWidgetAction = string | null;

/**
 * Publish the mirror, and say whether the phone kept it.
 *
 * `false` off Android (no home screen), when the JSON is over the slot's bound
 * (refused rather than truncated), or when the phone refused it. Best-effort at
 * every call site: a widget one refresh behind is not worth an error screen.
 */
export async function publishWidgetMirror(
  mirror: WidgetMirror,
): Promise<boolean> {
  if (!isAndroidPlatform()) return false;
  const json = JSON.stringify(mirror);
  if (json.length === 0 || json.length > MAX_WIDGET_MIRROR_CHARS) return false;
  try {
    await invoke("widget_publish", { mirror: json });
    return true;
  } catch {
    return false;
  }
}

/**
 * Take the pending widget action, or `null` when there is none.
 *
 * Native holds one slot: a second tap before the first is taken replaces it,
 * which is what the user's last tap meant.
 */
export async function takeWidgetAction(): Promise<WidgetAction | null> {
  if (!isAndroidPlatform()) return null;
  try {
    const raw = await invoke<NativeWidgetAction>("take_widget_action");
    return parseWidgetAction(raw);
  } catch {
    return null;
  }
}

/** What a tap did, for the caller to say or stay quiet about. */
export type WidgetActionOutcome = "locked" | "capture" | "done" | "failed";

/** The writes a tap may make, passed in so this module never imports a repo. */
export interface WidgetActionDeps {
  /** The workspace's own lock state. `false` means nothing may be written. */
  unlocked: boolean;
  /** The local day a habit check-in belongs to. */
  today: string;
  /** Mark a task done. */
  done: (id: number) => Promise<void>;
  /** Log a habit's check-in for the day. */
  log: (id: number, day: string) => Promise<void>;
}

/**
 * Carry out a widget tap.
 *
 * The lock is checked FIRST and again before each write path returns: a widget
 * tap that arrives while the app is locked is reported as `locked` and writes
 * nothing, which is the rule the share sheet already follows. `capture` is not a
 * write — the caller opens the memo box — so it is answered without touching the
 * database.
 */
export async function applyWidgetAction(
  action: WidgetAction,
  deps: WidgetActionDeps,
): Promise<WidgetActionOutcome> {
  if (!deps.unlocked) return "locked";
  if (action.kind === "capture") return "capture";
  try {
    if (action.kind === "task") {
      await deps.done(action.id);
    } else {
      await deps.log(action.id, deps.today);
    }
    return "done";
  } catch {
    return "failed";
  }
}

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
import { isUid } from "./uid.ts";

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
  /**
   * The workspace epoch this mirror was built in. The phone checks it under
   * the same lock that clears the mirror on reset, so a publish that was in
   * flight across a reset is refused instead of resurrecting the old
   * workspace's task and habit titles on the home screen.
   */
  epoch: string;
  tasks: { id: number; uid: string; title: string }[];
  habits: { id: number; uid: string; name: string }[];
}

/**
 * A widget tap, as the app understands it.
 *
 * Every action carries the workspace epoch it was minted in and, for a row, the
 * row's stable cross-device UID — never its local integer id. The epoch keeps a
 * tap left before a reset from reaching the next workspace, and the UID keeps
 * the write pointed at the same record even when row numbers change.
 */
export type WidgetAction =
  | { kind: "task"; uid: string; epoch: string }
  | { kind: "habit"; uid: string; epoch: string }
  | { kind: "capture"; epoch: string };

/**
 * One safe token (epoch or UID): no colon, no whitespace, and never a bare
 * numeric row id. A canonical UUID is always a token — its hex can happen to
 * be all digits, and rejecting that one row (or epoch) would silently drop
 * its tap.
 */
const WIDGET_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

function isWidgetToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    WIDGET_TOKEN.test(value) &&
    (/[A-Za-z]/.test(value) || isUid(value))
  );
}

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
  epoch = "",
): WidgetMirror {
  return {
    epoch,
    title: clipWidgetLabel(words.title),
    date: clipWidgetLabel(words.date),
    empty: clipWidgetLabel(words.empty),
    capture: clipWidgetLabel(words.capture),
    tasks: plan.tasks
      .filter((task) => isWidgetToken(task.uid))
      .slice(0, WIDGET_TASK_LIMIT)
      .map((task) => ({
        id: task.id,
        uid: task.uid as string,
        title: clipWidgetLabel(task.title),
      })),
    habits: plan.habits
      .filter((habit) => isWidgetToken(habit.uid))
      .slice(0, WIDGET_HABIT_LIMIT)
      .map((habit) => ({
        id: habit.id,
        uid: habit.uid as string,
        name: clipWidgetLabel(habit.name),
      })),
  };
}

/**
 * The action string a widget tap leaves — `<epoch>:task:<uid>`,
 * `<epoch>:habit:<uid>` or `<epoch>:capture`.
 *
 * `TodayWidgetProvider` builds the same shapes from the mirror's UIDs and
 * `WidgetBridge.stampAction` prefixes the current epoch; the test reads those
 * files so a rename cannot quietly turn every tap into nothing.
 */
export function formatWidgetAction(action: WidgetAction): string {
  if (!isWidgetToken(action.epoch)) {
    throw new Error("a widget action needs a valid workspace epoch");
  }
  if (action.kind === "capture") return `${action.epoch}:capture`;
  if (!isWidgetToken(action.uid)) {
    throw new Error("a widget action needs a stable row UID, not a numeric id");
  }
  return `${action.epoch}:${action.kind}:${action.uid}`;
}

/**
 * Read an action string, or `null` when it is not one this build knows.
 *
 * The value arrived from the launcher, so it is validated rather than trusted:
 * a workspace epoch and a known kind are required. A legacy action without an
 * epoch (`task:12`, `habit:4`, `capture`) or an old numeric id
 * (`<epoch>:task:12`) is refused as a harmless no-op — the workspace may have
 * reset, and row numbers can be reused. An unknown string is dropped, which is
 * the honest outcome for a tap left by a future version.
 */
export function parseWidgetAction(
  raw: string | null | undefined,
): WidgetAction | null {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text.length === 0 || text.length > 256) return null;
  const parts = text.split(":");
  if (parts.length === 2 && parts[1] === "capture") {
    const epoch = parts[0];
    if (!isWidgetToken(epoch)) return null;
    return { kind: "capture", epoch };
  }
  if (parts.length !== 3) return null;
  const [epoch, kind, uid] = parts;
  if (!isWidgetToken(epoch) || !isWidgetToken(uid)) return null;
  if (kind !== "task" && kind !== "habit") return null;
  return { kind, uid, epoch };
}

/** The Rust shape `take_widget_action` and `widget_epoch` answer with. */
type NativeWidgetAction = string | null;
type NativeWidgetEpoch = string | null;

/**
 * Publish the mirror, and say whether the phone kept it.
 *
 * `false` off Android (no home screen), when the mirror carries no valid
 * workspace epoch (the phone would refuse it as pre-reset), when the JSON is
 * over the slot's bound (refused rather than truncated), or when the phone
 * refused it — including a reset that rotated the epoch while this publish
 * was in flight. Best-effort at every call site: a widget one refresh behind
 * is not worth an error screen.
 */
export async function publishWidgetMirror(
  mirror: WidgetMirror,
): Promise<boolean> {
  if (!isAndroidPlatform()) return false;
  if (!isWidgetToken(mirror.epoch)) return false;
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
 * Publish a blank mirror so the home-screen widget shows no task or habit
 * titles while the workspace is locked. The epoch still travels so the native
 * side accepts the publish; an empty mirror replaces whatever was drawn.
 */
export async function clearWidgetMirror(): Promise<boolean> {
  if (!isAndroidPlatform()) return false;
  const epoch = await getWidgetEpoch();
  if (!isWidgetToken(epoch)) return false;
  return publishWidgetMirror({
    epoch,
    title: "",
    date: "",
    empty: "",
    capture: "",
    tasks: [],
    habits: [],
  });
}

/**
 * Take the pending widget action, or `null` when there is none.
 *
 * Native holds one slot: a second tap before the first is taken replaces it,
 * which is what the user's last tap meant. The native take is one atomic
 * read-and-remove, and the returned string still carries its epoch so the
 * caller can check the workspace did not reset while the tap was in hand.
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

/** The current workspace widget epoch, or `""` off Android / on failure. */
export async function getWidgetEpoch(): Promise<string> {
  if (!isAndroidPlatform()) return "";
  try {
    const epoch = await invoke<NativeWidgetEpoch>("widget_epoch");
    return typeof epoch === "string" ? epoch.trim() : "";
  } catch {
    return "";
  }
}

/**
 * What a tap did, for the caller to say or stay quiet about.
 *
 * `stale` means the epoch changed before the write (a reset won): it is a
 * harmless no-op and must never show a success notice. `locked` is the same,
 * and so is `noop` — the row was deleted, moved off today, or already
 * answered, so nothing was written and no "done" notice may claim otherwise.
 */
export type WidgetActionOutcome =
  | "locked"
  | "stale"
  | "capture"
  | "done"
  | "noop"
  | "failed";

/** The writes a tap may make, passed in so this module never imports a repo. */
export interface WidgetActionDeps {
  /** The workspace's own lock state. `false` means nothing may be written. */
  unlocked: boolean;
  /** The workspace's widget epoch at dispatch time; a changed epoch refuses. */
  currentEpoch: string;
  /** The local day a habit check-in belongs to. */
  today: string;
  /**
   * Complete a task by its stable UID (repeat-aware, idempotent). Answers
   * whether anything was completed; `false` is a silent no-op.
   */
  done: (uid: string, day: string) => Promise<boolean>;
  /**
   * Mark a habit's check-in done by UID (never toggles or deletes). Answers
   * whether anything was marked; `false` is a silent no-op.
   */
  markHabitDone: (uid: string, day: string) => Promise<boolean>;
}

/**
 * Carry out a widget tap.
 *
 * The lock and the workspace epoch are checked FIRST: a widget tap that arrives
 * while the app is locked, or minted before a reset rotated the epoch, is
 * reported as `locked`/`stale` and writes nothing. The rows are resolved by
 * stable UID inside the repositories, and the habit operation only marks done:
 * a repeated delivery can never delete an existing check-in, and already
 * done/skipped is a no-op. `capture` is not a write — the caller opens the memo
 * box — so it is answered without touching the database.
 */
export async function applyWidgetAction(
  action: WidgetAction,
  deps: WidgetActionDeps,
): Promise<WidgetActionOutcome> {
  if (!deps.unlocked) return "locked";
  if (!isWidgetToken(action.epoch) || action.epoch !== deps.currentEpoch) {
    return "stale";
  }
  if (action.kind === "capture") return "capture";
  try {
    const applied =
      action.kind === "task"
        ? await deps.done(action.uid, deps.today)
        : await deps.markHabitDone(action.uid, deps.today);
    return applied ? "done" : "noop";
  } catch {
    return "failed";
  }
}

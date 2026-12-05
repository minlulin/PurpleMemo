// Text shared into the app from another app ("Share → Purple Memo").
//
// The native side owns the delivery: `MainActivity` receives `ACTION_SEND` with
// `text/plain` on cold start and on `onNewIntent`, and `ShareIntake` holds the
// newest text until the webview asks for it. This module is the only place the
// webview asks — the text is then written through `inboxRepo.create`, the same
// path Quick Capture uses, so a shared line becomes an ordinary open capture.
//
// Delivery is a pull, not a push: a share that arrives while the notebook is
// locked is not read until the workspace unlocks, so nothing is written behind
// the lock screen.
//
// What arrives is bounded. `ShareIntake` cuts what it keeps to
// `MAX_SHARED_TEXT_CHARS` and says whether it cut; the same bound is applied
// again here, because a slot written by an older build carries no flag. A cut
// share is kept, not dropped — the caller appends a visible note to the
// capture so the writer knows the tail is missing.

import { invoke } from "@tauri-apps/api/core";
import { isAndroidPlatform } from "./android-reminders.ts";

/**
 * The most shared text one capture keeps — 32 KiB.
 *
 * The native slot uses the same number (`ShareIntake.MAX_TEXT_CHARS`), and
 * `android-share.test.ts` reads that file so the two cannot drift apart.
 */
export const MAX_SHARED_TEXT_CHARS = 32 * 1024;

/** One pending share: the text that fits, and whether anything was cut. */
export interface SharedText {
  text: string;
  /** True when native or this side had to cut the share to the bound. */
  truncated: boolean;
}

/**
 * Trim a shared string and cut it to {@link MAX_SHARED_TEXT_CHARS}.
 *
 * `null` for nothing to capture: a missing slot, an empty string or only
 * whitespace. `cutByNative` is what native reported about the same share —
 * native trims to exactly the cap, so the trimmed length alone cannot tell a
 * share that filled the cap from one that was cut at it.
 */
export function boundSharedText(
  raw: string | null | undefined,
  cutByNative = false,
): SharedText | null {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed.length === 0) return null;
  if (trimmed.length <= MAX_SHARED_TEXT_CHARS) {
    return { text: trimmed, truncated: cutByNative };
  }
  return {
    text: trimmed.slice(0, MAX_SHARED_TEXT_CHARS),
    truncated: true,
  };
}

/** The shape `take_shared_text` answers with (Rust: `share_intake.rs`). */
interface NativeSharedText {
  text?: unknown;
  truncated?: unknown;
}

/**
 * Take the pending shared text, or `null` when there is none.
 *
 * Native holds one slot: a second share before the first is taken replaces it.
 * A failure answers `null` — the share is lost rather than the app broken, and
 * there is nothing on this side that could recover it.
 */
export async function takeSharedText(): Promise<SharedText | null> {
  if (!isAndroidPlatform()) return null;
  try {
    const payload = await invoke<NativeSharedText | null>("take_shared_text");
    return boundSharedText(
      typeof payload?.text === "string" ? payload.text : null,
      payload?.truncated === true,
    );
  } catch {
    return null;
  }
}

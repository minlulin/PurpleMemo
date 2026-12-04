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

import { invoke } from "@tauri-apps/api/core";
import { isAndroidPlatform } from "./android-reminders.ts";

/**
 * Take the pending shared text, or `null` when there is none.
 *
 * Native holds one slot: a second share before the first is taken replaces it.
 * A failure answers `null` — the share is lost rather than the app broken, and
 * there is nothing on this side that could recover it.
 */
export async function takeSharedText(): Promise<string | null> {
  if (!isAndroidPlatform()) return null;
  try {
    const text = await invoke<string | null>("take_shared_text");
    const trimmed = typeof text === "string" ? text.trim() : "";
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

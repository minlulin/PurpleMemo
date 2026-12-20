package com.minlulin.purplememo

import android.content.Context
import android.content.SharedPreferences

/**
 * The one pending text another app shared into Purple Memo.
 *
 * Android delivers a share to the activity, not to the webview, and the
 * webview may not be running yet (cold start) or may be locked. So the text
 * waits here: `accept` stores it, `take` returns it once and clears it, and the
 * Rust command `take_shared_text` is the webview's one way to ask.
 *
 * The store is a plain SharedPreferences file. The text is what the writer
 * chose to share and is about to become a capture; it is not a secret at rest,
 * and it lives only until the unlocked webview takes it.
 *
 * What is stored is BOUNDED. A share can be an article or a pasted log; keeping
 * it whole would put it in the capture list and in every later backup. The
 * first [MAX_TEXT_CHARS] characters are kept and `takeTruncated` says whether
 * that cut anything, so the webview can tell the writer instead of pretending
 * the whole text arrived. `src/lib/android-share.ts` enforces the same number.
 */
object ShareIntake {
  private const val PREFS = "purple_memo_share"
  private const val KEY = "pending_text"
  private const val KEY_TRUNCATED = "pending_truncated"

  /**
   * The most text this slot keeps — 32 KiB.
   *
   * The same bound lives in `src/lib/android-share.ts` as
   * `MAX_SHARED_TEXT_CHARS`, and `android-share.test.ts` reads this file to
   * check the two numbers still agree.
   */
  const val MAX_TEXT_CHARS = 32 * 1024

  private var appContext: Context? = null

  /** One lock serializes accept, take and reset-clear. */
  private val lock = Any()

  /** Hand over a context that outlives any single activity. */
  fun install(context: Context) {
    appContext = context.applicationContext
  }

  /**
   * Clear the pending share text and its truncation flag, so a share that
   * arrived before a reset can never land in the new workspace's inbox.
   * Called through JNI by the reset engine; idempotent and reports `removed`,
   * `absent` or `failed: ...`.
   */
  @JvmStatic
  fun clearAll(context: Context): String = synchronized(lock) {
    try {
      val store = prefs(context)
      // The whole file is share state; clear it all so no unknown or
      // legacy key survives into the next workspace.
      val hadState = store.all.isNotEmpty()
      val ok = store.edit().clear().commit()
      if (!ok) {
        "failed: share preferences could not be written"
      } else if (hadState) {
        "removed"
      } else {
        "absent"
      }
    } catch (e: Exception) {
      "failed: share state could not be cleared"
    }
  }

  /**
   * Store the newest share, replacing one that was never taken.
   *
   * `install` has run in `onCreate` before any intent is handled, so the
   * application context is present. Text over the cap is cut and the cut is
   * recorded; the text itself is never dropped.
   */
  fun accept(text: String?) {
    val context = appContext ?: return
    val trimmed = text?.trim().orEmpty()
    if (trimmed.isEmpty()) return
    val truncated = trimmed.length > MAX_TEXT_CHARS
    val bounded = if (truncated) trimmed.substring(0, MAX_TEXT_CHARS) else trimmed
    // Under the clear lock, committed: an accept racing a reset-clear
    // either lands before it (and is erased) or is a genuinely new share
    // after it — its write can never slip in behind the clear.
    synchronized(lock) {
      prefs(context)
        .edit()
        .putString(KEY, bounded)
        .putString(KEY_TRUNCATED, if (truncated) "1" else "0")
        .commit()
    }
  }

  /**
   * Return the pending share once, or "" when there is none.
   *
   * Called from Rust on a JNI thread; `install` has run in `onCreate` before
   * the webview can invoke a command, so the context is present.
   */
  @JvmStatic
  fun take(): String = synchronized(lock) {
    val context = appContext ?: return@synchronized ""
    val store = prefs(context)
    val text = store.getString(KEY, "").orEmpty()
    if (text.isEmpty()) return@synchronized ""
    store.edit().remove(KEY).commit()
    text
  }

  /**
   * "1" when the share just taken was cut to [MAX_TEXT_CHARS], else "0".
   *
   * Read by Rust straight after `take`, and cleared here so a later share
   * cannot inherit the previous answer. `accept` also writes the flag on every
   * share, so a slot left in place by an empty `take` is overwritten.
   */
  @JvmStatic
  fun takeTruncated(): String = synchronized(lock) {
    val context = appContext ?: return@synchronized "0"
    val store = prefs(context)
    val flag = store.getString(KEY_TRUNCATED, "0").orEmpty()
    if (flag.isNotEmpty()) store.edit().remove(KEY_TRUNCATED).commit()
    if (flag == "1") "1" else "0"
  }

  private fun prefs(context: Context): SharedPreferences =
    context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}

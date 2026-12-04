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
 */
object ShareIntake {
  private const val PREFS = "purple_memo_share"
  private const val KEY = "pending_text"

  private var appContext: Context? = null

  /** Hand over a context that outlives any single activity. */
  fun install(context: Context) {
    appContext = context.applicationContext
  }

  /**
   * Store the newest share, replacing one that was never taken.
   *
   * `install` has run in `onCreate` before any intent is handled, so the
   * application context is present.
   */
  fun accept(text: String?) {
    val context = appContext ?: return
    val trimmed = text?.trim().orEmpty()
    if (trimmed.isEmpty()) return
    prefs(context).edit().putString(KEY, trimmed).apply()
  }

  /**
   * Return the pending share once, or "" when there is none.
   *
   * Called from Rust on a JNI thread; `install` has run in `onCreate` before
   * the webview can invoke a command, so the context is present.
   */
  @JvmStatic
  fun take(): String {
    val context = appContext ?: return ""
    val store = prefs(context)
    val text = store.getString(KEY, "").orEmpty()
    if (text.isEmpty()) return ""
    store.edit().remove(KEY).apply()
    return text
  }

  private fun prefs(context: Context): SharedPreferences =
    context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}

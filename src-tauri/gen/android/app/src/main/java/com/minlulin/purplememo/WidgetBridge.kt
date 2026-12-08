package com.minlulin.purplememo

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.util.Log

/**
 * What the home-screen widgets read, and what a widget tap leaves behind.
 *
 * Two things live here, and both are deliberately small:
 *
 * * **The mirror.** The database is encrypted and only the app can open it, so a
 *   widget cannot read it. What the widget shows is therefore a *display
 *   mirror* the app writes whenever it has today's plan in hand: a little JSON
 *   with the day's label, the tasks and habits that ask for a tap, and the words
 *   in the language the user chose. Nothing else — no note content, no numbers
 *   that are not already on the home screen's own card.
 * * **The pending action.** A tap cannot write either: the app may be locked, and
 *   every write in this app happens behind the PIN. So a tap stores one action
 *   string (`task:12`, `habit:4`, `capture`) and opens the app; the unlocked
 *   webview takes it once (Rust: `take_widget_action`). Same shape, and the same
 *   rule, as `ShareIntake`.
 *
 * The slot is BOUNDED. A mirror is a summary of a day, so an unbounded one would
 * mean the app was publishing something wrong; the first [MAX_MIRROR_CHARS]
 * characters would be a truncated JSON that no widget can parse, so an oversized
 * mirror is refused instead of stored, and the widget keeps the copy it had.
 * `src/lib/android-widgets.ts` applies the same bound, and its test reads this
 * file so the two numbers cannot drift apart.
 */
object WidgetBridge {
  private const val TAG = "PurpleMemo"
  private const val PREFS = "purple_memo_widget"
  private const val KEY_MIRROR = "mirror_json"
  private const val KEY_ACTION = "pending_action"

  /**
   * The most mirror JSON this slot keeps — 8 KiB.
   *
   * The same bound lives in `src/lib/android-widgets.ts` as
   * `MAX_WIDGET_MIRROR_CHARS`, and `android-widgets.test.ts` reads this file to
   * check the two numbers still agree.
   */
  const val MAX_MIRROR_CHARS = 8 * 1024

  /** An action string is a kind and an id; 64 characters is already generous. */
  const val MAX_ACTION_CHARS = 64

  /** The intent extra `MainActivity` reads a widget tap out of. */
  const val EXTRA_WIDGET_ACTION = "purple_memo_widget_action"

  private var appContext: Context? = null

  /** Hand over a context that outlives any single activity. */
  fun install(context: Context) {
    appContext = context.applicationContext
  }

  /**
   * Store the mirror and redraw both widgets.
   *
   * Answers `ok`, `empty`, `oversized` or `no-context`, because nothing may be
   * thrown across JNI. Rust refuses anything but `ok`, so a mirror the phone
   * would not keep is reported to the webview instead of looking published.
   */
  @JvmStatic
  fun publish(json: String?): String {
    val context = appContext ?: return "no-context"
    val text = json?.trim().orEmpty()
    if (text.isEmpty()) return "empty"
    if (text.length > MAX_MIRROR_CHARS) return "oversized"
    prefs(context).edit().putString(KEY_MIRROR, text).apply()
    refresh(context)
    return "ok"
  }

  /** The last mirror, or "" when the app has never published one. */
  fun mirror(context: Context): String = prefs(context).getString(KEY_MIRROR, "").orEmpty()

  /**
   * Store the newest tap, replacing one that was never taken.
   *
   * Called from `MainActivity` before the webview can ask; a tap that arrives
   * while the app is open replaces an earlier one, because the user's last tap
   * is the one they meant.
   */
  fun accept(action: String?) {
    val context = appContext ?: return
    val text = action?.trim().orEmpty()
    if (text.isEmpty() || text.length > MAX_ACTION_CHARS) return
    prefs(context).edit().putString(KEY_ACTION, text).apply()
  }

  /**
   * Return the pending action once, or "" when there is none.
   *
   * Called from Rust on a JNI thread; `install` has run in `onCreate` before the
   * webview can invoke a command, so the context is present.
   */
  @JvmStatic
  fun take(): String {
    val context = appContext ?: return ""
    val store = prefs(context)
    val action = store.getString(KEY_ACTION, "").orEmpty()
    if (action.isEmpty()) return ""
    store.edit().remove(KEY_ACTION).apply()
    return action
  }

  /**
   * Ask the launcher to redraw both widgets.
   *
   * Sent as an explicit broadcast to our own two receivers, so it reaches only
   * this app and needs no exported component. A failure is logged, never thrown:
   * a widget that lags one refresh behind is not worth breaking a write for.
   */
  fun refresh(context: Context) {
    val manager = AppWidgetManager.getInstance(context) ?: return
    val providers = listOf(
      TodayWidgetProvider::class.java,
      CaptureWidgetProvider::class.java,
    )
    for (provider in providers) {
      val ids = manager.getAppWidgetIds(ComponentName(context, provider))
      if (ids.isEmpty()) continue
      val intent = Intent(AppWidgetManager.ACTION_APPWIDGET_UPDATE).apply {
        setClass(context, provider)
        putExtra(AppWidgetManager.EXTRA_APPWIDGET_IDS, ids)
      }
      try {
        context.sendBroadcast(intent)
      } catch (e: Exception) {
        Log.w(TAG, "a widget refresh could not be sent", e)
      }
    }
  }

  private fun prefs(context: Context) =
    context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}

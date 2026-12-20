package com.minlulin.purplememo

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.util.Log
import java.util.UUID
import org.json.JSONObject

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
 *   string (`<epoch>:task:<uid>`, `<epoch>:habit:<uid>`, `<epoch>:capture`) and
 *   opens the app; the unlocked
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
  private const val KEY_EPOCH = "workspace_epoch"

  /**
   * The most mirror JSON this slot keeps — 8 KiB.
   *
   * The same bound lives in `src/lib/android-widgets.ts` as
   * `MAX_WIDGET_MIRROR_CHARS`, and `android-widgets.test.ts` reads this file to
   * check the two numbers still agree.
   */
  const val MAX_MIRROR_CHARS = 8 * 1024

  /** An action carries the epoch and a row UID; 256 characters is generous. */
  const val MAX_ACTION_CHARS = 256

  /** The intent extra `MainActivity` reads a widget tap out of. */
  const val EXTRA_WIDGET_ACTION = "purple_memo_widget_action"

  private var appContext: Context? = null

  /** One lock serializes publish, accept, take and reset-clear (and epoch reads). */
  private val lock = Any()

  /** Hand over a context that outlives any single activity. */
  fun install(context: Context) {
    appContext = context.applicationContext
    // A fresh workspace always starts with an epoch, so a legacy action
    // without one is refused from the first launch on.
    synchronized(lock) { ensureEpoch(appContext!!) }
  }

  private fun ensureEpoch(context: Context): String {
    val store = prefs(context)
    val existing = store.getString(KEY_EPOCH, "").orEmpty()
    if (existing.isNotEmpty()) return existing
    val fresh = UUID.randomUUID().toString()
    if (!store.edit().putString(KEY_EPOCH, fresh).commit()) {
      // Unpersisted, the next read mints another epoch and actions stamped
      // with this one are refused as stale — safe, but worth a log line.
      Log.w(TAG, "the widget epoch could not be written")
    }
    return fresh
  }

  /** Current workspace epoch; rotates on every reset. */
  @JvmStatic
  fun epoch(): String {
    val context = appContext ?: return ""
    return synchronized(lock) { ensureEpoch(context) }
  }

  /** Stamp a widget action with the current workspace epoch. */
  fun stampAction(context: Context, action: String): String =
    if (action.isEmpty()) ""
    else synchronized(lock) { "${ensureEpoch(context)}:$action" }

  /**
   * Clear the widget mirror and pending action, rotate the workspace epoch so
   * every launcher PendingIntent minted before the reset is refused, and
   * redraw the widgets to their empty first-run state. Called through JNI by
   * the reset engine with the application Context; idempotent and reports
   * `removed`, `absent` or `failed: ...`.
   */
  @JvmStatic
  fun clearAll(context: Context): String {
    val (answer, redraw) = synchronized(lock) {
      try {
        val store = prefs(context)
        // Every key in this file is widget state; clearing the whole file
        // (then re-seeding only the rotated epoch) leaves no unknown or
        // legacy key behind for the next workspace.
        val hadState = store.all.keys.any { it != KEY_EPOCH }
        val fresh = UUID.randomUUID().toString()
        val ok = store.edit()
          .clear()
          .putString(KEY_EPOCH, fresh)
          .commit()
        if (!ok) {
          Pair("failed: widget preferences could not be written", false)
        } else {
          Pair(if (hadState) "removed" else "absent", true)
        }
      } catch (e: Exception) {
        Log.w(TAG, "the widget state could not be cleared", e)
        Pair("failed: widget state could not be cleared", false)
      }
    }
    if (redraw) refresh(context)
    return answer
  }

  /**
   * Store the mirror and redraw both widgets.
   *
   * The store happens under [lock], against the epoch embedded in the mirror:
   * a publish that was in flight while a reset cleared the widget carries the
   * pre-reset epoch and is refused as `stale`, so the old workspace's task
   * and habit titles cannot reappear on the home screen after the clear.
   *
   * Answers `ok`, `empty`, `oversized`, `stale`, `failed` or `no-context`,
   * because nothing may be thrown across JNI. Rust refuses anything but `ok`,
   * so a mirror the phone would not keep is reported to the webview instead
   * of looking published.
   */
  @JvmStatic
  fun publish(json: String?): String {
    val context = appContext ?: return "no-context"
    val text = json?.trim().orEmpty()
    if (text.isEmpty()) return "empty"
    if (text.length > MAX_MIRROR_CHARS) return "oversized"
    val answer = synchronized(lock) {
      val epoch = try {
        JSONObject(text).optString("epoch", "")
      } catch (e: Exception) {
        ""
      }
      when {
        epoch.isEmpty() || epoch != ensureEpoch(context) -> "stale"
        prefs(context).edit().putString(KEY_MIRROR, text).commit() -> "ok"
        else -> "failed"
      }
    }
    if (answer == "ok") refresh(context)
    return answer
  }

  /** The last mirror, or "" when the app has never published one. */
  fun mirror(context: Context): String =
    synchronized(lock) { prefs(context).getString(KEY_MIRROR, "").orEmpty() }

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
    synchronized(lock) {
      val epoch = ensureEpoch(context)
      // A tap minted before a reset carries the old epoch (or no epoch at all
      // for a legacy action) and must never reach the new workspace, whose
      // row numbers may reuse the ones the old action names.
      if (!text.startsWith("$epoch:")) return
      if (!prefs(context).edit().putString(KEY_ACTION, text).commit()) {
        Log.w(TAG, "the widget action could not be written")
      }
    }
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
    synchronized(lock) {
      val store = prefs(context)
      val action = store.getString(KEY_ACTION, "").orEmpty()
      if (action.isEmpty()) return ""
      // Atomic read-and-remove against accept and clearAll under `lock`.
      // If the removal did not land, delivering the action could replay it
      // on the next take, so it is dropped instead.
      if (!store.edit().remove(KEY_ACTION).commit()) {
        Log.w(TAG, "the widget action could not be cleared")
        return ""
      }
      val prefix = "${ensureEpoch(context)}:"
      if (!action.startsWith(prefix)) return ""
      // Return the whole stamped string: the webview checks its epoch again
      // before dispatch, so a reset between take and write discards it.
      return action
    }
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

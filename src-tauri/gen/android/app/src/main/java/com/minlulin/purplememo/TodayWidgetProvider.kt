package com.minlulin.purplememo

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.Intent
import android.util.Log
import android.widget.RemoteViews
import org.json.JSONArray
import org.json.JSONObject

/**
 * The home screen's Today widget: the day's tasks and the habits still owed a
 * check-in, one tap each.
 *
 * It reads only the mirror the app published (see [WidgetBridge]): the widget
 * process cannot open the encrypted database, and it must not try. Every tap is
 * an intent back into `MainActivity` carrying the action string; the write
 * happens in the app, after the lock screen — never from here.
 *
 * What it deliberately does not show: note text, money, or anything the user did
 * not already have on the day's card. A home screen is visible to whoever picks
 * the phone up.
 */
class TodayWidgetProvider : AppWidgetProvider() {
  override fun onUpdate(
    context: Context,
    manager: AppWidgetManager,
    ids: IntArray,
  ) {
    for (id in ids) {
      try {
        manager.updateAppWidget(id, build(context))
      } catch (e: Exception) {
        // A widget that cannot be drawn keeps its last picture; that is
        // better than a crash in the launcher's own process.
        Log.w(TAG, "the today widget could not be drawn", e)
      }
    }
  }

  companion object {
    private const val TAG = "PurpleMemo"

    /** Rows the widget shows: more than this is a list, and a list is the app. */
    private const val MAX_ROWS = 7

    /** The one line a fresh install shows before the app has published anything. */
    private const val FIRST_RUN = "Open Purple Memo once to fill this in."

    fun build(context: Context): RemoteViews {
      val views = RemoteViews(context.packageName, R.layout.widget_today)
      val mirror = read(context)
      views.setTextViewText(R.id.widget_today_title, mirror.title)
      views.setTextViewText(R.id.widget_today_date, mirror.date)
      views.removeAllViews(R.id.widget_today_rows)
      val rows = if (mirror.rows.isEmpty()) {
        listOf(Row(mirror.empty.ifEmpty { FIRST_RUN }, "", 0))
      } else {
        mirror.rows.take(MAX_ROWS)
      }
      for (row in rows) {
        val child = RemoteViews(context.packageName, R.layout.widget_today_row)
        child.setTextViewText(R.id.widget_row_text, row.label)
        if (row.action.isNotEmpty()) {
          child.setOnClickPendingIntent(
            R.id.widget_row_text,
            open(context, row.action, row.request),
          )
        }
        views.addView(R.id.widget_today_rows, child)
      }
      // The background opens the app itself: the day's card, not a capture.
      views.setOnClickPendingIntent(R.id.widget_today_root, open(context, "", 1))
      return views
    }

    /** One row: what it says, and the action a tap on it leaves for the app. */
    private data class Row(val label: String, val action: String, val request: Int)

    /** Everything the widget draws, read from the mirror in one place. */
    private data class Mirror(
      val title: String,
      val date: String,
      val empty: String,
      val rows: List<Row>,
    )

    /**
     * Read the mirror, or a usable default when there is none.
     *
     * A mirror that cannot be parsed is treated as absent rather than as an
     * error: an older app version's JSON, or a half-written pref after a crash,
     * must leave a tappable widget, not a stack trace on the home screen.
     */
    private fun read(context: Context): Mirror {
      val title = "Purple Memo"
      val raw = WidgetBridge.mirror(context)
      if (raw.isEmpty()) return Mirror(title, "", "", emptyList())
      return try {
        val json = JSONObject(raw)
        val rows = ArrayList<Row>()
        val tasks = json.optJSONArray("tasks") ?: JSONArray()
        for (index in 0 until tasks.length()) {
          val item = tasks.optJSONObject(index) ?: continue
          val uid = item.optString("uid", "")
          val text = item.optString("title", "")
          if (uid.isEmpty() || text.isEmpty()) continue
          rows.add(Row(text, "task:$uid", 1000 + index))
        }
        val habits = json.optJSONArray("habits") ?: JSONArray()
        for (index in 0 until habits.length()) {
          val item = habits.optJSONObject(index) ?: continue
          val uid = item.optString("uid", "")
          val text = item.optString("name", "")
          if (uid.isEmpty() || text.isEmpty()) continue
          rows.add(Row(text, "habit:$uid", 2000 + index))
        }
        Mirror(
          json.optString("title", title),
          json.optString("date", ""),
          json.optString("empty", ""),
          rows,
        )
      } catch (e: Exception) {
        Log.w(TAG, "the widget mirror could not be read", e)
        Mirror(title, "", "", emptyList())
      }
    }

    /**
     * An intent back into the app with one action attached.
     *
     * `singleTask` delivers it to `onNewIntent` on a warm app and to `onCreate`
     * on a cold one, so one code path in `MainActivity` covers both. The
     * request code is stable per action, so two taps on the same row reuse one
     * `PendingIntent` instead of leaking a new one every redraw.
     */
    fun open(context: Context, action: String, request: Int): PendingIntent {
      val stamped = WidgetBridge.stampAction(context, action)
      val intent = Intent(context, MainActivity::class.java).apply {
        putExtra(WidgetBridge.EXTRA_WIDGET_ACTION, stamped)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      val code = if (action.isEmpty()) request else action.hashCode()
      return PendingIntent.getActivity(
        context,
        code,
        intent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
    }
  }
}

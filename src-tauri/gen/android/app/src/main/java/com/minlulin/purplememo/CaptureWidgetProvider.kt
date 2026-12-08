package com.minlulin.purplememo

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.util.Log
import android.widget.RemoteViews
import org.json.JSONObject

/**
 * The home screen's Quick Capture widget: one tap, and the memo box is open.
 *
 * A capture is a text the user is about to type, so the widget cannot finish the
 * job on its own — it opens the app with the `capture` action waiting, and the
 * unlocked webview opens the same dialog Ctrl+Shift+M opens. One inbox, three
 * doors (this widget, the share sheet, the shortcut).
 *
 * The label comes from the mirror, so it is in the language chosen inside the
 * app: a home screen belongs to the person using it, not to the phone's locale.
 */
class CaptureWidgetProvider : AppWidgetProvider() {
  override fun onUpdate(
    context: Context,
    manager: AppWidgetManager,
    ids: IntArray,
  ) {
    for (id in ids) {
      try {
        manager.updateAppWidget(id, build(context))
      } catch (e: Exception) {
        Log.w(TAG, "the capture widget could not be drawn", e)
      }
    }
  }

  companion object {
    private const val TAG = "PurpleMemo"

    /** Shown until the app has published its own word for this button. */
    private const val FIRST_RUN = "Capture"

    fun build(context: Context): RemoteViews {
      val views = RemoteViews(context.packageName, R.layout.widget_capture)
      views.setTextViewText(R.id.widget_capture_label, label(context))
      // One tap: the dialog, behind the lock like every other door.
      views.setOnClickPendingIntent(
        R.id.widget_capture_root,
        TodayWidgetProvider.open(context, "capture", 2),
      )
      return views
    }

    private fun label(context: Context): String {
      val raw = WidgetBridge.mirror(context)
      if (raw.isEmpty()) return FIRST_RUN
      return try {
        JSONObject(raw).optString("capture", FIRST_RUN).ifEmpty { FIRST_RUN }
      } catch (e: Exception) {
        Log.w(TAG, "the capture label could not be read", e)
        FIRST_RUN
      }
    }
  }
}

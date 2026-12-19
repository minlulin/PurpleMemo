package com.minlulin.purplememo

import android.app.Activity
import android.os.Handler
import android.os.Looper
import android.view.Window
import androidx.core.view.WindowCompat
import java.lang.ref.WeakReference

/**
 * System bar icon contrast follows the **in-app** theme, not the phone's
 * system light/dark setting.
 *
 * `enableEdgeToEdge()` picks the bar style once from the system night mode. The
 * app has its own stored theme (dark, light, oled, ember) that can differ from
 * it, so the webview calls [setDarkTheme] whenever the theme is applied and
 * after every change (`src/lib/themeChrome.ts`). The answer is remembered across
 * configuration changes and re-applied by [attach] from `MainActivity`.
 *
 * The bridge is reached over JNI from a Rust worker thread, so the actual
 * window touch is posted to the main thread; nothing may be thrown across JNI,
 * so every call answers a plain string.
 */
object SystemBars {
    @Volatile
    private var attached: WeakReference<Activity>? = null

    /** The last theme the renderer asked for; `null` until it says so. */
    @Volatile
    private var darkTheme: Boolean? = null

    private val main = Handler(Looper.getMainLooper())

    /** Called from `MainActivity` on create and resume. */
    @JvmStatic
    fun attach(activity: Activity) {
        attached = WeakReference(activity)
        val dark = darkTheme ?: return
        apply(activity.window, dark)
    }

    /**
     * `"true"` for a dark in-app theme, `"false"` for light. Returns `"ok"`.
     */
    @JvmStatic
    fun setDarkTheme(dark: String): String {
        val isDark = dark == "true"
        darkTheme = isDark
        main.post {
            val activity = attached?.get()?.takeIf { !it.isFinishing && !it.isDestroyed }
            if (activity != null) apply(activity.window, isDark)
        }
        return "ok"
    }

    private fun apply(window: Window, dark: Boolean) {
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.isAppearanceLightStatusBars = !dark
        controller.isAppearanceLightNavigationBars = !dark
    }
}

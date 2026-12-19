package com.minlulin.purplememo

import android.content.Intent
import android.os.Bundle
import android.view.View
import android.view.WindowManager
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    // Whole-app screenshot block (docs/ANDROID_DESIGN.md decision 6): FLAG_SECURE
    // keeps the workspace out of screenshots, the recents thumbnail and screen
    // recording. Set before the super call so the window is flagged before the
    // webview is attached — there is no frame in which the app could be captured.
    window.setFlags(
      WindowManager.LayoutParams.FLAG_SECURE,
      WindowManager.LayoutParams.FLAG_SECURE,
    )
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    // Keyboard-aware layout. The window is edge-to-edge and Android 15+ ignores
    // `adjustResize` for edge-to-edge apps, so without this the webview keeps its
    // full height when the keyboard opens and the tab bar sits behind the keys.
    // Padding the content host by the IME inset shrinks the webview's viewport
    // instead — the same geometry `adjustResize` used to produce — so the CSS
    // shell measures its height against the space above the keyboard.
    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
      if (view.paddingBottom != ime) {
        view.setPadding(view.paddingLeft, view.paddingTop, view.paddingRight, ime)
      }
      insets
    }
    ViewCompat.requestApplyInsets(content)
    // The reminder scheduler and the sensitive clipboard need an application
    // context that outlives any single activity; hand it over before the
    // webview can invoke a command.
    ReminderBridge.install(applicationContext)
    SensitiveClipboard.install(applicationContext)
    // The biometric prompt is the one surface that cannot take the application
    // context: `BiometricPrompt` attaches to this Activity's FragmentManager.
    // The bridge holds a weak reference, refreshed here and on every resume, so
    // a configuration change hands it the current Activity without keeping a
    // finished one alive.
    BiometricBridge.attach(this)
    // The system bar icon contrast follows the in-app theme, not the phone's
    // system light/dark setting; the webview tells it which on every theme
    // change, and re-attaching here re-applies the last answer after a
    // configuration change.
    SystemBars.attach(this)
    // The backup export picker is the same shape: it needs the live Activity
    // to launch the system save screen.
    BackupExportBridge.attach(this)
    // Another app's "Share" arrives as an intent on the activity, not in the
    // webview. Store it before the webview can ask, and only on a real cold
    // start: a configuration change re-delivers the original intent, and the
    // share is one capture, not one per rotation.
    ShareIntake.install(applicationContext)
    // A home-screen widget's tap is the same shape: one action waiting for the
    // unlocked webview, held here rather than performed by the widget. Neither
    // a share nor a widget tap may write behind the lock screen.
    WidgetBridge.install(applicationContext)
    if (savedInstanceState == null) {
      acceptShare(intent)
      acceptWidgetAction(intent)
    }
  }

  /**
   * A warm start: singleTask routes a second share here instead of a new
   * activity. The text waits in ShareIntake until the unlocked webview takes
   * it — a share never writes past the lock screen.
   */
  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    acceptShare(intent)
    acceptWidgetAction(intent)
  }

  /**
   * A widget tap: store the action it names, once, for the webview to take.
   *
   * The extra is only trusted as a string; what it means (`task:12`, `habit:4`,
   * `capture`) is read and validated on the webview side, which is also the only
   * side that can write. An empty or over-long value is dropped by the store.
   */
  private fun acceptWidgetAction(intent: Intent?) {
    val action = intent?.getStringExtra(WidgetBridge.EXTRA_WIDGET_ACTION) ?: return
    WidgetBridge.accept(action)
  }

  /** Subject and body, each kept whole; either may be absent. */
  private fun acceptShare(intent: Intent?) {
    if (intent?.action != Intent.ACTION_SEND) return
    // Exactly the type the manifest advertises. A broader "text/*" guard would
    // also accept markup a sender addresses to us directly, and the inbox
    // stores a plain string.
    if (intent.type != "text/plain") return
    val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)
    val body = intent.getStringExtra(Intent.EXTRA_TEXT)
    val text = listOfNotNull(subject, body)
      .map { it.trim() }
      .filter { it.isNotEmpty() }
      .joinToString("\n\n")
    ShareIntake.accept(text)
  }

  override fun onResume() {
    super.onResume()
    BiometricBridge.attach(this)
    SystemBars.attach(this)
    BackupExportBridge.attach(this)
  }
}

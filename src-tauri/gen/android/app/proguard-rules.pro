# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile
# Purple Memo: the Rust side reaches these bridge classes by name over JNI
# (src-tauri/src/reminders.rs, src-tauri/src/biometric.rs) — ReminderBridge.sync
# / exactState / openExactAlarmSettings / clearAll, SensitiveClipboard.copy and
# BiometricBridge.status / authenticate. Nothing in Java or Kotlin references
# them, so without these keeps R8 strips or renames them in release builds and
# every reminder, sensitive-copy and biometric call fails at runtime (silently:
# the JS side treats a failed sync as best-effort, and a stripped biometric
# bridge just answers "unavailable"). scripts/check-jni-keeps.mjs fails the gate
# when a class named by a bridge constant in the Rust sources has no rule here.
-keep class com.minlulin.purplememo.ReminderBridge { public static *; }
-keep class com.minlulin.purplememo.SensitiveClipboard { public static *; }
-keep class com.minlulin.purplememo.BiometricBridge { public static *; }
# src-tauri/src/reminders.rs: SystemBars.setDarkTheme, pulled over JNI by
# `system_bars_set_dark` so the system bar icons follow the in-app theme.
-keep class com.minlulin.purplememo.SystemBars { public static *; }
# src-tauri/src/mobile_backup.rs: BackupExportBridge.cacheDir and
# BackupExportBridge.save, pulled over JNI by the mobile backup export commands.
-keep class com.minlulin.purplememo.BackupExportBridge { public static *; }
# src-tauri/src/share_intake.rs: ShareIntake.take, pulled over JNI by the
# `take_shared_text` command.
-keep class com.minlulin.purplememo.ShareIntake { public static *; }
# src-tauri/src/widgets.rs: WidgetBridge.publish and WidgetBridge.take, pulled
# over JNI by `widget_publish` and `take_widget_action`. The two providers are
# named in the manifest (so R8 keeps them), but they are named here too because
# `WidgetBridge.refresh` resolves them by class to find their widget ids.
-keep class com.minlulin.purplememo.WidgetBridge { public static *; }
-keep class com.minlulin.purplememo.TodayWidgetProvider { *; }
-keep class com.minlulin.purplememo.CaptureWidgetProvider { *; }

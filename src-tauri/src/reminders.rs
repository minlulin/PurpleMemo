//! Android platform surfaces for Session 5: **native reminder delivery** and
//! the **sensitive clipboard** copy.
//!
//! Reminders cannot be delivered by the in-app poll once Android backgrounds
//! the process, so scheduling goes through the app's own Kotlin bridge
//! (`gen/android/.../Reminders.kt`), which arms `AlarmManager` alarms: exact
//! when the exact-alarm permission is held, inexact (`setAndAllowWhileIdle`)
//! when it is not, and a `BroadcastReceiver` that posts the notification while
//! Purple Memo is closed. The system stops holding those alarms on a reboot and
//! on an app update, and a timezone change leaves each one at an instant that is
//! no longer the local time the user set, so the bridge keeps the armed set in
//! device-local preferences and re-arms it from a receiver registered for those
//! events and for a new exact-alarm grant.
//!
//! Everything here is **app code calling the Android framework** — there is no
//! simulated scheduler and no fake clipboard on this path. On desktop the same
//! commands exist but refuse with [`DESKTOP_REFUSAL`], because the desktop
//! reminder poll and `navigator.clipboard` are unchanged.

use serde::{Deserialize, Serialize};

/// Returned by every command here when the app is running on a desktop. The
/// frontend only calls these on Android; a refusal is the honest answer if it
/// ever does not.
pub const DESKTOP_REFUSAL: &str =
    "reminder scheduling and the sensitive clipboard are Android-only surfaces";

/// One pending reminder, as the app shell sends it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReminderSyncRow {
    pub id: i64,
    pub title: String,
    pub body: String,
    /// Local `yyyy-MM-ddTHH:mm`, the same shape the database stores.
    pub due: String,
}

/// What the phone did with the rows, and which alarms fired since last sync.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ReminderSyncReport {
    /// True when exact alarms are permitted, false when the inexact fallback is
    /// in use. The UI discloses this.
    pub exact: bool,
    /// Ids whose alarm fired since the previous sync — device-local delivery
    /// state. The app settles those rows without notifying a second time.
    pub delivered: Vec<i64>,
    /// Ids this pass actually armed with the `AlarmManager`. A row that was
    /// skipped (past due) is absent, so the caller can tell "the phone holds
    /// this alarm" from "the row was only sent". Older bridges omit the list,
    /// which deserializes to empty — the conservative answer.
    #[serde(default)]
    pub armed: Vec<i64>,
    pub scheduled: i64,
    pub inexact: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Reconcile the phone's armed alarms with the app's pending reminders.
#[tauri::command]
pub fn reminder_sync(rows: Vec<ReminderSyncRow>) -> Result<ReminderSyncReport, String> {
    #[cfg(target_os = "android")]
    {
        let payload = serde_json::to_string(&rows).map_err(|e| e.to_string())?;
        let raw = android::call_string(android::BRIDGE, "sync", &payload)?;
        let report: ReminderSyncReport =
            serde_json::from_str(&raw).map_err(|e| format!("unreadable reminder report: {e}"))?;
        Ok(report)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = rows;
        Err(DESKTOP_REFUSAL.to_string())
    }
}

/// Clear the phone's Android-owned state after a reset has deleted the
/// database and key-store material: armed reminder alarms and delivery
/// records, the widget mirror / pending action / reset epoch, the pending
/// share text with its truncation flag, and any plaintext backup-export
/// archive in the app cache. All live OUTSIDE the database the reset
/// engine wipes (AlarmManager registrations, the bridges'
/// SharedPreferences, the cache dir), so without this an old reminder
/// could still fire for a record that no longer exists — and an old
/// widget tap, share or export archive could act on (or leak from) the
/// next workspace.
///
/// This is the reset engine's `android_state` component, not a best-effort
/// afterthought: every bridge is called through its static
/// `clearAll(Context)` method with the application object as the Context, so
/// cleanup works during early boot recovery even before `MainActivity` has
/// installed a bridge. Each bridge answers `removed`, `absent`, or
/// `failed: ...`; all three are attempted so one failure cannot hide the
/// others, and any failure or unavailable bridge is an error (`Ok(false)`
/// means every bridge had nothing to remove). Off Android there is no such
/// state, so the component is already absent.
pub fn clear_android_state() -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        let bridges = [
            ("ReminderBridge", android::BRIDGE),
            ("WidgetBridge", android::WIDGET),
            ("ShareIntake", android::SHARE),
            ("SensitiveClipboard", android::CLIPBOARD),
        ];
        let mut removed = false;
        let mut failures: Vec<String> = Vec::new();
        for (label, class) in bridges {
            match android::call_context_string(class, "clearAll") {
                Ok(answer) => match answer.trim() {
                    "removed" => removed = true,
                    "absent" => {}
                    other => {
                        failures.push(format!("{label}: unexpected clearAll answer {other:?}"))
                    }
                },
                Err(error) => failures.push(format!("{label}: {error}")),
            }
        }
        // The export cache is attempted like every bridge: one failure
        // must not hide the others, and any failure blocks `complete`.
        match crate::mobile_backup::clear_export_cache() {
            Ok(true) => removed = true,
            Ok(false) => {}
            Err(error) => failures.push(format!("BackupExport: {error}")),
        }
        if failures.is_empty() {
            Ok(removed)
        } else {
            Err(format!(
                "could not clear Android-owned state ({})",
                failures.join("; ")
            ))
        }
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(false)
    }
}

/// `"exact"`, `"inexact"`, or `"unknown"` — what the reminder UI must say.
#[tauri::command]
pub fn reminder_exact_state() -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        android::call_no_arg_string(android::BRIDGE, "exactState")
    }
    #[cfg(not(target_os = "android"))]
    {
        Err(DESKTOP_REFUSAL.to_string())
    }
}

/// Open the OS screen that grants exact alarms. Never pretends to grant it.
#[tauri::command]
pub fn reminder_open_exact_alarm_settings() -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        android::call_void(android::BRIDGE, "openExactAlarmSettings")
    }
    #[cfg(not(target_os = "android"))]
    {
        Err(DESKTOP_REFUSAL.to_string())
    }
}

/// Copy `text` as a **sensitive** clip and clear it after the bridge's
/// best-effort delay (30 s). Returns the delay used, so the UI can disclose it.
#[tauri::command]
pub fn clipboard_copy_sensitive(text: String) -> Result<u64, String> {
    #[cfg(target_os = "android")]
    {
        let delay = android::call_long(android::CLIPBOARD, "copy", &text)?;
        Ok(delay.max(0) as u64)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = text;
        Err(DESKTOP_REFUSAL.to_string())
    }
}

/// `"software"`, `"TEE"`, `"StrongBox"` or `"unknown"` — the backing that
/// actually wrapped the database key, read from the wrapped blob's header.
/// Diagnostics only; no key material is returned.
#[tauri::command]
pub fn keystore_backing() -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        crate::key_store::backing(crate::key_store::Slot::Database)
            .map(str::to_string)
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        Err(DESKTOP_REFUSAL.to_string())
    }
}

/// Tell the Android window whether the in-app theme is dark, so the status and
/// navigation bar icons stay readable against the app surface instead of
/// following the phone's own light/dark mode. Best-effort from the renderer's
/// point of view: a failure leaves the platform's default contrast in place.
#[tauri::command]
pub fn system_bars_set_dark(dark: bool) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        android::call_string(
            android::SYSTEM_BARS,
            "setDarkTheme",
            if dark { "true" } else { "false" },
        )?;
        Ok(())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = dark;
        Err(DESKTOP_REFUSAL.to_string())
    }
}

/// Debug-only probe: read the current clipboard so a device test can prove the
/// value is gone after the timer. Release builds refuse.
#[tauri::command]
pub fn clipboard_probe_read() -> Result<String, String> {
    #[cfg(all(target_os = "android", debug_assertions))]
    {
        android::call_no_arg_string(android::CLIPBOARD, "read")
    }
    #[cfg(not(all(target_os = "android", debug_assertions)))]
    {
        Err("the clipboard probe exists only in debug Android builds".to_string())
    }
}

#[cfg(target_os = "android")]
pub(crate) mod android {
    use jni::objects::{JClass, JObject, JString, JValue};
    use jni::{JNIEnv, JavaVM};

    /// The app's own bridge classes. Resolved through the *app's* class loader —
    /// `FindClass` from a native thread uses the system loader, which cannot see
    /// app classes.
    pub const BRIDGE: &str = "com.minlulin.purplememo.ReminderBridge";
    pub const CLIPBOARD: &str = "com.minlulin.purplememo.SensitiveClipboard";
    pub const SYSTEM_BARS: &str = "com.minlulin.purplememo.SystemBars";
    pub const WIDGET: &str = "com.minlulin.purplememo.WidgetBridge";
    pub const SHARE: &str = "com.minlulin.purplememo.ShareIntake";

    /// Run `f` on a thread attached to the app's JVM.
    fn with_env<T>(f: impl FnOnce(&mut JNIEnv) -> Result<T, String>) -> Result<T, String> {
        let context = ndk_context::android_context();
        // SAFETY: `vm()` is the process's single JavaVM, created by the Android
        // runtime and valid until the process exits. `from_raw` only wraps the
        // pointer — the `JavaVM` never owns or frees it — so it may be rebuilt
        // from the same pointer on every call, and the thread's attachment is
        // released by the guard below.
        let vm = unsafe { JavaVM::from_raw(context.vm().cast()) }
            .map_err(|e| format!("the Android JVM is not reachable: {e}"))?;
        let mut guard = vm
            .attach_current_thread()
            .map_err(|e| format!("could not attach to the Android JVM: {e}"))?;
        let env: &mut JNIEnv = &mut guard;
        f(env)
    }

    /// The app's class inside its own class loader, plus the application object
    /// itself (which is the `Context` a reset-time bridge cleanup takes).
    struct AppBridge<'a> {
        class: JClass<'a>,
        context: JObject<'a>,
    }

    /// Resolve one of the app's classes through its own class loader.
    fn app_bridge<'a>(env: &mut JNIEnv<'a>, name: &str) -> Result<AppBridge<'a>, String> {
        let thread = env
            .find_class("android/app/ActivityThread")
            .map_err(|e| format!("android.app.ActivityThread is not reachable: {e}"))?;
        let context = env
            .call_static_method(
                thread,
                "currentApplication",
                "()Landroid/app/Application;",
                &[],
            )
            .and_then(|v| v.l())
            .map_err(|e| format!("could not reach the application object: {e}"))?;
        if context.is_null() {
            return Err("the application object is not available yet".to_string());
        }
        let loader = env
            .call_method(&context, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])
            .and_then(|v| v.l())
            .map_err(|e| format!("could not reach the app class loader: {e}"))?;
        let jname = env
            .new_string(name)
            .map_err(|e| format!("could not allocate the class name: {e}"))?;
        let loaded = env
            .call_method(
                &loader,
                "loadClass",
                "(Ljava/lang/String;)Ljava/lang/Class;",
                &[JValue::Object(&jname.into())],
            )
            .and_then(|v| v.l())
            .map_err(|e| format!("{name} is not on the app's class path: {e}"))?;
        Ok(AppBridge {
            class: JClass::from(loaded),
            context,
        })
    }

    /// Resolve one of the app's classes through its own class loader.
    fn app_class<'a>(env: &mut JNIEnv<'a>, name: &str) -> Result<JClass<'a>, String> {
        Ok(app_bridge(env, name)?.class)
    }

    /// Keep the JNI failure visible: the Java exception text is what turns a
    /// generic "method not found" into a fixable bug.
    fn throwable_message(env: &mut JNIEnv, caught: jni::errors::Error) -> String {
        let _ = env.exception_describe();
        let _ = env.exception_clear();
        format!("{caught}")
    }

    /// Call a static `(String) -> String` bridge method.
    pub fn call_string(class: &str, method: &str, argument: &str) -> Result<String, String> {
        with_env(|env| {
            let target = app_class(env, class)?;
            let jarg = env
                .new_string(argument)
                .map_err(|e| format!("could not pass the payload to {method}: {e}"))?;
            let value = env
                .call_static_method(
                    &target,
                    method,
                    "(Ljava/lang/String;)Ljava/lang/String;",
                    &[JValue::Object(&jarg.into())],
                )
                .map_err(|e| throwable_message(env, e))?;
            let object = value
                .l()
                .map_err(|e| format!("{method} did not return a string: {e}"))?;
            let text: String = env
                .get_string(&JString::from(object))
                .map_err(|e| format!("could not read the {method} result: {e}"))?
                .into();
            Ok(text)
        })
    }

    /// Call a static `(String) -> long` bridge method.
    pub fn call_long(class: &str, method: &str, argument: &str) -> Result<i64, String> {
        with_env(|env| {
            let target = app_class(env, class)?;
            let jarg = env
                .new_string(argument)
                .map_err(|e| format!("could not pass the value to {method}: {e}"))?;
            let value = env
                .call_static_method(
                    &target,
                    method,
                    "(Ljava/lang/String;)J",
                    &[JValue::Object(&jarg.into())],
                )
                .map_err(|e| throwable_message(env, e))?;
            value
                .j()
                .map_err(|e| format!("{method} did not return a long: {e}"))
        })
    }

    /// Call a static `() -> String` bridge method.
    pub fn call_no_arg_string(class: &str, method: &str) -> Result<String, String> {
        with_env(|env| {
            let target = app_class(env, class)?;
            let value = env
                .call_static_method(&target, method, "()Ljava/lang/String;", &[])
                .map_err(|e| throwable_message(env, e))?;
            let object = value
                .l()
                .map_err(|e| format!("{method} did not return a string: {e}"))?;
            let text: String = env
                .get_string(&JString::from(object))
                .map_err(|e| format!("could not read the {method} result: {e}"))?
                .into();
            Ok(text)
        })
    }

    /// Call a static `(Context) -> String` bridge method, passing the
    /// application object as the Context so it works before any Activity has
    /// installed the bridge's own context.
    pub fn call_context_string(class: &str, method: &str) -> Result<String, String> {
        with_env(|env| {
            let bridge = app_bridge(env, class)?;
            let value = env
                .call_static_method(
                    &bridge.class,
                    method,
                    "(Landroid/content/Context;)Ljava/lang/String;",
                    &[JValue::Object(&bridge.context)],
                )
                .map_err(|e| throwable_message(env, e))?;
            let object = value
                .l()
                .map_err(|e| format!("{method} did not return a string: {e}"))?;
            if object.is_null() {
                return Err(format!("{method} returned no result"));
            }
            let text: String = env
                .get_string(&JString::from(object))
                .map_err(|e| format!("could not read the {method} result: {e}"))?
                .into();
            Ok(text)
        })
    }

    /// Call a static `() -> void` bridge method.
    pub fn call_void(class: &str, method: &str) -> Result<(), String> {
        with_env(|env| {
            let target = app_class(env, class)?;
            env.call_static_method(&target, method, "()V", &[])
                .map_err(|e| throwable_message(env, e))?;
            Ok(())
        })
    }
}

//! Android home-screen widgets: the display mirror and the one pending tap.
//!
//! Two widgets ship: **Today** (the day's tasks and the habits still owed a
//! check-in, one tap each) and **Quick Capture** (one tap, the memo box). Both
//! live in the launcher's process, and neither can touch the database: it is
//! encrypted with a key only the app's boot path unwraps, so a widget that tried
//! to read it would either fail or — worse — hold a decrypted copy outside the
//! lock. So the split is:
//!
//! * **The mirror goes out.** `widget_publish` hands the app's own summary of
//!   today (already read for the Dashboard) to `WidgetBridge`, which stores it
//!   in device-local preferences and asks the launcher to redraw. It carries the
//!   day's label, the tasks and habits that ask for a tap, and the widget's own
//!   words in the language the user chose — nothing else.
//! * **The tap comes back.** A widget tap stores one action string and opens the
//!   app; `take_widget_action` is how the *unlocked* webview collects it. A
//!   widget tap can therefore never write behind the lock screen, which is the
//!   same rule the share sheet follows.
//!
//! The mirror is bounded here as well as in Kotlin (`MAX_WIDGET_MIRROR_BYTES`,
//! 8 KiB): a summary of one day that needs more than that is a bug in the
//! caller, and truncating it would store JSON no widget can parse.
//!
//! Desktop has no home screen to put a widget on, so both commands exist and do
//! nothing there. The frontend only calls them on Android.

/// The most mirror JSON the phone keeps (8 KiB), matching
/// `WidgetBridge.MAX_MIRROR_CHARS`.
pub const MAX_WIDGET_MIRROR_BYTES: usize = 8 * 1024;

/// The Kotlin class that owns the mirror and the pending action.
#[cfg(target_os = "android")]
const WIDGET_BRIDGE: &str = "com.minlulin.purplememo.WidgetBridge";

/// Check a mirror before it crosses the bridge.
///
/// Empty is refused (a widget would lose the picture it had for nothing) and so
/// is anything over the cap. The text is returned trimmed, so the bytes the
/// phone measures are the bytes the webview meant.
pub fn bounded_mirror(mirror: &str) -> Result<&str, String> {
    let text = mirror.trim();
    if text.is_empty() {
        return Err("a widget mirror cannot be empty".to_string());
    }
    if text.len() > MAX_WIDGET_MIRROR_BYTES {
        return Err(format!(
            "a widget mirror cannot exceed {MAX_WIDGET_MIRROR_BYTES} bytes"
        ));
    }
    Ok(text)
}

/// Publish the display mirror and redraw the widgets.
#[tauri::command]
pub fn widget_publish(mirror: String) -> Result<(), String> {
    let text = bounded_mirror(&mirror)?;
    #[cfg(target_os = "android")]
    {
        let answer = crate::reminders::android::call_string(WIDGET_BRIDGE, "publish", text)?;
        if answer != "ok" {
            return Err(format!(
                "the phone did not keep the widget mirror: {answer}"
            ));
        }
        Ok(())
    }
    #[cfg(not(target_os = "android"))]
    {
        // No home screen, no widget: the caller only publishes on Android, and
        // a desktop call is a no-op rather than a refusal to apologise for.
        let _ = text;
        Ok(())
    }
}

/// The current workspace widget epoch, so the webview can refuse an action
/// whose epoch moved before dispatch. Empty off Android or when unavailable.
#[tauri::command]
pub fn widget_epoch() -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        let epoch = crate::reminders::android::call_no_arg_string(WIDGET_BRIDGE, "epoch")?;
        Ok(epoch.trim().to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(String::new())
    }
}

/// Take the pending widget action, or `None` when there is none.
///
/// Taking clears the slot atomically in `WidgetBridge` under its lock, so a
/// webview reload cannot repeat a tap and a concurrent accept cannot be lost.
/// The returned string keeps its epoch prefix; the webview verifies it again
/// before dispatch.
#[tauri::command]
pub fn take_widget_action() -> Result<Option<String>, String> {
    #[cfg(target_os = "android")]
    {
        let action = crate::reminders::android::call_no_arg_string(WIDGET_BRIDGE, "take")?;
        let trimmed = action.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        Ok(Some(trimmed.to_string()))
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mirror_at_the_cap_is_accepted_and_one_byte_over_is_refused() {
        let at_cap = "x".repeat(MAX_WIDGET_MIRROR_BYTES);
        assert_eq!(
            bounded_mirror(&at_cap).expect("at the cap").len(),
            MAX_WIDGET_MIRROR_BYTES
        );
        let over = "x".repeat(MAX_WIDGET_MIRROR_BYTES + 1);
        assert!(
            bounded_mirror(&over).is_err(),
            "a mirror over the cap must be refused, not truncated into unparseable JSON"
        );
    }

    #[test]
    fn an_empty_or_whitespace_mirror_is_refused() {
        for blank in ["", "   ", "\n\t "] {
            assert!(
                bounded_mirror(blank).is_err(),
                "{blank:?} must not replace a widget's picture with nothing"
            );
        }
    }

    #[test]
    fn the_mirror_is_trimmed_before_it_is_measured() {
        let padded = format!("  {}  ", "x".repeat(MAX_WIDGET_MIRROR_BYTES));
        assert!(
            bounded_mirror(&padded).is_ok(),
            "padding must not count against the cap"
        );
    }
}

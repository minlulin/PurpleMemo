//! Text shared into the app from another app (Android `ACTION_SEND`).
//!
//! The activity stores a shared line in `ShareIntake` (Kotlin); this command is
//! how the webview takes it. The text is not written here: it becomes an
//! ordinary open capture through `inboxRepo.create` on the JS side, which is
//! the same path Quick Capture uses, and only after the workspace is unlocked.

/// The Kotlin class the command pulls the pending share from.
#[cfg(target_os = "android")]
const SHARE: &str = "com.minlulin.purplememo.ShareIntake";

/// Take the pending shared text, or `None` when there is none.
///
/// Pulling clears the slot, so a webview reload cannot duplicate the capture.
/// The text goes back as it was stored; trimming and refusing a blank line are
/// the webview's job, so that rule lives in one place.
#[tauri::command]
pub fn take_shared_text() -> Result<Option<String>, String> {
    #[cfg(target_os = "android")]
    {
        Ok(Some(crate::reminders::android::call_no_arg_string(
            SHARE, "take",
        )?))
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(None)
    }
}

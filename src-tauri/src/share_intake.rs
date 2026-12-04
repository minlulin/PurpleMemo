//! Text shared into the app from another app (Android `ACTION_SEND`).
//!
//! The activity stores a shared line in `ShareIntake` (Kotlin); this command is
//! how the webview takes it. The text is not written here: it becomes an
//! ordinary open capture through `inboxRepo.create` on the JS side, which is
//! the same path Quick Capture uses, and only after the workspace is unlocked.

/// Take the pending shared text, or `None` when there is none.
///
/// Pulling clears the slot, so a webview reload cannot duplicate the capture.
#[tauri::command]
pub fn take_shared_text() -> Result<Option<String>, String> {
    #[cfg(target_os = "android")]
    {
        let text = android::call_no_arg_string(android::SHARE, "take")?;
        let trimmed = text.trim();
        if trimmed.is_empty() {
            Ok(None)
        } else {
            Ok(Some(trimmed.to_string()))
        }
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(None)
    }
}

#[cfg(target_os = "android")]
mod android {
    pub const SHARE: &str = "com.minlulin.purplememo.ShareIntake";

    pub fn call_no_arg_string(class: &str, method: &str) -> Result<String, String> {
        crate::reminders::android::call_no_arg_string(class, method)
    }
}

//! Text shared into the app from another app (Android `ACTION_SEND`).
//!
//! The activity stores a shared line in `ShareIntake` (Kotlin); this command is
//! how the webview takes it. The text is not written here: it becomes an
//! ordinary open capture through `inboxRepo.create` on the JS side, which is
//! the same path Quick Capture uses, and only after the workspace is unlocked.
//!
//! Shared text is bounded at 32 KiB on both sides of the bridge: the Kotlin
//! slot cuts what it keeps (`ShareIntake.MAX_TEXT_CHARS`), and
//! `takeSharedText` in `lib/android-share.ts` applies the same bound again for
//! a slot an older build wrote. The cap is reported back, not just applied, so
//! the webview can append a visible note to a capture that was cut instead of
//! dropping the tail silently.

/// The Kotlin class the command pulls the pending share from.
#[cfg(target_os = "android")]
const SHARE: &str = "com.minlulin.purplememo.ShareIntake";

/// The pending share, and whether native cut it to its size cap.
#[derive(Debug, Clone, serde::Serialize)]
pub struct SharedText {
    pub text: String,
    pub truncated: bool,
}

/// Take the pending shared text, or `None` when there is none.
///
/// Pulling clears the slot, so a webview reload cannot duplicate the capture.
/// The text goes back as it was stored; trimming and refusing a blank line are
/// the webview's job, so that rule lives in one place.
#[tauri::command]
pub fn take_shared_text() -> Result<Option<SharedText>, String> {
    #[cfg(target_os = "android")]
    {
        let text = crate::reminders::android::call_no_arg_string(SHARE, "take")?;
        if text.trim().is_empty() {
            return Ok(None);
        }
        // Read after `take`: the flag is written together with the text it
        // describes, so the two always speak about the same share.
        let truncated =
            crate::reminders::android::call_no_arg_string(SHARE, "takeTruncated")? == "1";
        Ok(Some(SharedText { text, truncated }))
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(None)
    }
}

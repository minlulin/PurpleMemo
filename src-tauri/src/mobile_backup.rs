//! Android backup export: the archive goes to a file the user picks in the
//! system document picker (SAF, `ACTION_CREATE_DOCUMENT`).
//!
//! Raw IPC bodies are not supported on Android (Tauri's Android transport
//! answers with a JSON body there), and the archive can carry a whole photo
//! library, so the bytes travel as base64 chunks in ordinary JSON invokes and
//! are appended to one cache file:
//!
//! * `mobile_backup_export_begin { name, mimeType }` validates the file name
//!   and MIME type and truncates the cache file;
//! * `mobile_backup_export_chunk { data }` decodes one base64 chunk and appends
//!   it;
//! * `mobile_backup_export_finish { name, mimeType }` asks
//!   `BackupExportBridge.kt` to open the save screen, copy the cache file to
//!   the chosen destination and report `saved`, `cancelled`, `failed` or
//!   `unavailable`. The cache file is deleted in every outcome.
//! * `mobile_backup_export_cancel` deletes the cache file after an earlier step
//!   threw, so a failed export never leaves the plaintext archive in the cache.
//!
//! Off Android the three commands answer `unavailable`: the phone Settings
//! screen is the only caller.

/// The one temp name in the app cache directory used for an in-flight export.
#[cfg(target_os = "android")]
const CACHE_FILE: &str = "purple-memo-backup-export.tmp";

/// Result for callers off Android — the JS side never invokes there.
#[cfg(not(target_os = "android"))]
const UNAVAILABLE: &str = "unavailable";

/// The largest chunk base64 string accepted: one 3 MiB raw chunk is 4 MiB.
const MAX_CHUNK_BASE64: usize = 8 * 1024 * 1024;

/// The export cache's total size ceiling, matching the frontend's
/// `MAX_BACKUP_ARCHIVE_BYTES` (128 MiB). An app that appends past it would
/// hold a plain archive it can never restore.
#[cfg(target_os = "android")]
const MAX_CACHE_BYTES: u64 = 128 * 1024 * 1024;

/// Whether one export owns the cache file right now (begin → finish/cancel).
/// The cache has ONE fixed name, so without this a second `begin` — or a
/// boot-retry sweep — deleted the archive an in-flight export was still
/// appending to. `begin` claims it (a second begin is refused, never a
/// sweep of the first), the boot sweep skips while it is claimed, and
/// finish/cancel release it. Reset is the one deliberate exception:
/// [`clear_export_cache`] deletes regardless, because a wiped workspace's
/// plaintext archive must not survive.
struct ExportGate(std::sync::atomic::AtomicBool);

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
impl ExportGate {
    const fn new() -> Self {
        Self(std::sync::atomic::AtomicBool::new(false))
    }

    /// Claim the cache for a new export; false when one is already active.
    fn claim(&self) -> bool {
        self.0
            .compare_exchange(
                false,
                true,
                std::sync::atomic::Ordering::SeqCst,
                std::sync::atomic::Ordering::SeqCst,
            )
            .is_ok()
    }

    fn release(&self) {
        self.0.store(false, std::sync::atomic::Ordering::SeqCst);
    }

    fn is_active(&self) -> bool {
        self.0.load(std::sync::atomic::Ordering::SeqCst)
    }
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
static EXPORT_GATE: ExportGate = ExportGate::new();

/// A plain ASCII file name the picker can show: no path separators, no `..`.
fn valid_file_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 120
        && !name.starts_with('.')
        && !name.contains("..")
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

/// A plain ASCII `type/subtype` MIME type, no parameters.
fn valid_mime_type(mime: &str) -> bool {
    !mime.is_empty()
        && mime.len() <= 80
        && mime.contains('/')
        && mime
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'+' | b'-' | b'.'))
}

/// Decode standard base64 with padding. Strict on purpose: the caller is our
/// own JS encoder, so anything else is a bug, not a file to salvage.
fn base64_decode(text: &str) -> Result<Vec<u8>, String> {
    let bytes = text.as_bytes();
    if !bytes.len().is_multiple_of(4) {
        return Err("chunk is not base64".to_string());
    }
    let value = |c: u8| -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some(u32::from(c - b'A')),
            b'a'..=b'z' => Some(u32::from(c - b'a') + 26),
            b'0'..=b'9' => Some(u32::from(c - b'0') + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };
    let chunks = bytes.len() / 4;
    let mut out = Vec::with_capacity(chunks * 3);
    for (index, chunk) in bytes.chunks(4).enumerate() {
        let last = index + 1 == chunks;
        let pad = chunk.iter().filter(|&&c| c == b'=').count();
        if pad > 2 || (pad > 0 && !last) {
            return Err("chunk is not canonical base64".to_string());
        }
        let data_len = 4 - pad;
        let mut acc = 0u32;
        let mut bits = 0u32;
        for &c in &chunk[..data_len] {
            acc = (acc << 6) | value(c).ok_or_else(|| "chunk is not base64".to_string())?;
            bits += 6;
        }
        while bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
        // Bits left over after the last whole byte are padding and must be zero.
        if acc & ((1u32 << bits) - 1) != 0 {
            return Err("chunk is not canonical base64".to_string());
        }
    }
    Ok(out)
}

#[cfg(target_os = "android")]
fn cache_path() -> Result<std::path::PathBuf, String> {
    let dir = android::cache_dir()?;
    if dir.is_empty() {
        return Err("the app cache directory is not available".to_string());
    }
    Ok(std::path::PathBuf::from(dir).join(CACHE_FILE))
}

/// Truncate the cache file for a new export. Nothing is written to user storage
/// until `finish`, and nothing is trusted from the renderer but the file name.
#[tauri::command]
pub fn mobile_backup_export_begin(name: String, mime_type: String) -> Result<(), String> {
    if !valid_file_name(&name) {
        return Err("the backup file name is not valid".to_string());
    }
    if !valid_mime_type(&mime_type) {
        return Err("the backup MIME type is not valid".to_string());
    }
    #[cfg(target_os = "android")]
    {
        if !EXPORT_GATE.claim() {
            return Err("a backup export is already in progress".to_string());
        }
        let started = (|| {
            let path = cache_path()?;
            // Sweep any leftover from a process that died mid-export, then
            // create a brand-new file. Never append to bytes an earlier
            // export left. The claim above is what makes this sweep safe:
            // no live export can own the file while we hold it.
            sweep_at(&path);
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
                .map(|_| ())
                .map_err(|e| format!("could not start the backup file: {e}"))
        })();
        if started.is_err() {
            EXPORT_GATE.release();
        }
        started
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (name, mime_type);
        Err("backup export through the system file picker is Android-only".to_string())
    }
}

/// Append one base64 chunk to the cache file.
#[tauri::command]
pub fn mobile_backup_export_chunk(data: String) -> Result<(), String> {
    if data.len() > MAX_CHUNK_BASE64 {
        return Err("the backup chunk is too large".to_string());
    }
    let bytes = base64_decode(&data)?;
    #[cfg(target_os = "android")]
    {
        use std::io::Write;
        if !EXPORT_GATE.is_active() {
            return Err("no backup export is in progress".to_string());
        }
        let path = cache_path()?;
        let existing = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        if existing.saturating_add(bytes.len() as u64) > MAX_CACHE_BYTES {
            return Err("the backup archive is larger than the 128 MiB limit".to_string());
        }
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .map_err(|e| format!("could not append to the backup file: {e}"))?;
        file.write_all(&bytes)
            .map_err(|e| format!("could not write the backup file: {e}"))
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = bytes;
        Err("backup export through the system file picker is Android-only".to_string())
    }
}

/// Hand the cache file to the system save picker and return its outcome.
///
/// Asynchronous and on a blocking thread on purpose: the picker waits for a
/// human, and the main thread must never wait. The JNI failure detail is logged
/// and reported to the renderer as `failed` — a plain sentence, not a stack.
#[tauri::command]
pub async fn mobile_backup_export_finish(
    name: String,
    mime_type: String,
) -> Result<String, String> {
    if !valid_file_name(&name) {
        return Err("the backup file name is not valid".to_string());
    }
    if !valid_mime_type(&mime_type) {
        return Err("the backup MIME type is not valid".to_string());
    }
    #[cfg(target_os = "android")]
    {
        let finished = tauri::async_runtime::spawn_blocking(move || {
            let path = cache_path()?;
            let source = path.to_string_lossy().into_owned();
            let outcome = match android::save(&source, &name, &mime_type) {
                Ok(value) => value,
                Err(detail) => {
                    eprintln!("backup export bridge failed: {detail}");
                    "failed".to_string()
                }
            };
            let _ = std::fs::remove_file(&path);
            Ok(outcome)
        })
        .await
        .map_err(|e| format!("the save picker could not be awaited: {e}"));
        // Whatever happened, this export no longer owns the cache file.
        EXPORT_GATE.release();
        finished?
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (name, mime_type);
        Ok(UNAVAILABLE.to_string())
    }
}

/// Remove the fixed temp archive at a plain path (shared by startup sweep and
/// the start of a fresh export). Missing is success.
#[cfg(target_os = "android")]
fn sweep_at(path: &std::path::Path) {
    match std::fs::remove_file(path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            eprintln!("purple-memo: could not remove a leftover backup export file: {error}")
        }
    }
}

/// Startup sweep (Android review A-07): remove a leftover plaintext export
/// archive before any new export can begin. Off Android there is no cache.
/// A retried boot can run this while an export is in flight in the same
/// process, so an active export is excluded — its archive is not a leftover.
pub fn sweep_cache_at_boot() {
    #[cfg(target_os = "android")]
    {
        if EXPORT_GATE.is_active() {
            return;
        }
        if let Ok(path) = cache_path() {
            sweep_at(&path);
        }
    }
}

/// Reset/key-loss clear: the plaintext export archive is Android-owned
/// state outside the database, so a wipe must remove it too — including
/// one an in-flight export owns (the workspace it came from is being
/// erased). `Ok(true)` = a file was removed, `Ok(false)` = absent/off
/// Android, `Err` = it could not be removed and the reset must not claim
/// complete.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub fn clear_export_cache() -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        EXPORT_GATE.release();
        let path = cache_path()?;
        match std::fs::remove_file(&path) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(format!(
                "could not remove the backup export cache file: {error}"
            )),
        }
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(false)
    }
}

/// Delete the in-flight cache file after a failed or abandoned export.
/// Missing is success: the cleanup runs after `begin` or `chunk` threw, and the
/// file may never have been created.
#[tauri::command]
pub fn mobile_backup_export_cancel() -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let removed = (|| {
            let path = cache_path()?;
            match std::fs::remove_file(&path) {
                Ok(()) => Ok(()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(error) => Err(format!("could not remove the backup file: {error}")),
            }
        })();
        EXPORT_GATE.release();
        removed
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(())
    }
}

/// The JNI plumbing for the backup export bridge class.
///
/// A local copy of [`crate::biometric::android`]'s call pattern (that module is
/// private): the same `with_env` / `app_class` shapes, kept here rather than
/// moved so the biometric path does not change to serve this one.
#[cfg(target_os = "android")]
mod android {
    use jni::objects::{JClass, JObject, JString, JValue};
    use jni::{JNIEnv, JavaVM};

    /// The app's own bridge class, resolved through the *app's* class loader.
    pub const BRIDGE: &str = "com.minlulin.purplememo.BackupExportBridge";

    /// Run `f` on a thread attached to the app's JVM.
    fn with_env<T>(f: impl FnOnce(&mut JNIEnv) -> Result<T, String>) -> Result<T, String> {
        let context = ndk_context::android_context();
        // SAFETY: `vm()` is the process's single JavaVM, created by the Android
        // runtime and valid until the process exits. `from_raw` only wraps the
        // pointer, and the guard below releases the thread's attachment.
        let vm = unsafe { JavaVM::from_raw(context.vm().cast()) }
            .map_err(|e| format!("the Android JVM is not reachable: {e}"))?;
        let mut guard = vm
            .attach_current_thread()
            .map_err(|e| format!("could not attach to the Android JVM: {e}"))?;
        let env: &mut JNIEnv = &mut guard;
        f(env)
    }

    /// Resolve the app's bridge class through its own class loader.
    fn app_class<'a>(env: &mut JNIEnv<'a>, name: &str) -> Result<JClass<'a>, String> {
        let thread = env
            .find_class("android/app/ActivityThread")
            .map_err(|e| format!("android.app.ActivityThread is not reachable: {e}"))?;
        let application = env
            .call_static_method(
                thread,
                "currentApplication",
                "()Landroid/app/Application;",
                &[],
            )
            .and_then(|v| v.l())
            .map_err(|e| format!("could not reach the application object: {e}"))?;
        if application.is_null() {
            return Err("the application object is not available yet".to_string());
        }
        let loader = env
            .call_method(
                &application,
                "getClassLoader",
                "()Ljava/lang/ClassLoader;",
                &[],
            )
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
        Ok(JClass::from(loaded))
    }

    /// Keep the JNI failure visible: the Java exception text is what turns a
    /// generic "method not found" into a fixable bug.
    fn throwable_message(env: &mut JNIEnv, caught: jni::errors::Error) -> String {
        let _ = env.exception_describe();
        let _ = env.exception_clear();
        format!("{caught}")
    }

    /// Read a Java `String` out of a call's return value.
    fn string_result(
        env: &mut JNIEnv,
        value: jni::objects::JValueOwned,
        method: &str,
    ) -> Result<String, String> {
        let object = value
            .l()
            .map_err(|e| format!("{method} did not return a string: {e}"))?;
        let text: String = env
            .get_string(&JString::from(object))
            .map_err(|e| format!("could not read the {method} result: {e}"))?
            .into();
        Ok(text)
    }

    /// Call a static `() -> String` bridge method.
    pub fn call_no_arg_string(class: &str, method: &str) -> Result<String, String> {
        with_env(|env| {
            let target = app_class(env, class)?;
            let value = env
                .call_static_method(&target, method, "()Ljava/lang/String;", &[])
                .map_err(|e| throwable_message(env, e))?;
            string_result(env, value, method)
        })
    }

    /// Call a static `(String, String, String) -> String` bridge method.
    pub fn call_three_strings(
        class: &str,
        method: &str,
        first: &str,
        second: &str,
        third: &str,
    ) -> Result<String, String> {
        with_env(|env| {
            let target = app_class(env, class)?;
            let a = env
                .new_string(first)
                .map_err(|e| format!("could not allocate the source path: {e}"))?;
            let b = env
                .new_string(second)
                .map_err(|e| format!("could not allocate the file name: {e}"))?;
            let c = env
                .new_string(third)
                .map_err(|e| format!("could not allocate the MIME type: {e}"))?;
            let a: JObject = a.into();
            let b: JObject = b.into();
            let c: JObject = c.into();
            let value = env
                .call_static_method(
                    &target,
                    method,
                    "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
                    &[JValue::Object(&a), JValue::Object(&b), JValue::Object(&c)],
                )
                .map_err(|e| throwable_message(env, e))?;
            string_result(env, value, method)
        })
    }

    /// The app cache directory, used for the one in-flight export file.
    pub fn cache_dir() -> Result<String, String> {
        call_no_arg_string(BRIDGE, "cacheDir")
    }

    /// Ask the bridge to save the cache file; returns its outcome string.
    pub fn save(source: &str, name: &str, mime_type: &str) -> Result<String, String> {
        call_three_strings(BRIDGE, "save", source, name, mime_type)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_decodes_the_standard_vectors() {
        assert_eq!(base64_decode("").unwrap(), b"");
        assert_eq!(base64_decode("Zg==").unwrap(), b"f");
        assert_eq!(base64_decode("Zm8=").unwrap(), b"fo");
        assert_eq!(base64_decode("Zm9v").unwrap(), b"foo");
        assert_eq!(base64_decode("Zm9vYmFy").unwrap(), b"foobar");
        assert_eq!(base64_decode("/wCA").unwrap(), [0xff, 0x00, 0x80]);
    }

    #[test]
    fn base64_refuses_anything_that_is_not_canonical() {
        for bad in ["Zg", "Zg=", "Z===", "Zm9v=", "Zg==Zg==", "Zm9!", "Zh=="] {
            assert!(base64_decode(bad).is_err(), "{bad} must be refused");
        }
    }

    #[test]
    fn cancel_is_a_noop_off_android() {
        assert!(mobile_backup_export_cancel().is_ok());
    }

    #[test]
    fn only_one_export_owns_the_cache_file_at_a_time() {
        // The sweep/begin exclusion: while one export is active a second
        // claim fails (so its begin refuses instead of sweeping the
        // in-flight archive), and the boot sweep's `is_active` check sees
        // the owner. Release re-opens the cache for the next export.
        let gate = ExportGate::new();
        assert!(!gate.is_active());
        assert!(gate.claim(), "the first export claims the cache");
        assert!(gate.is_active());
        assert!(!gate.claim(), "a second export cannot claim over it");
        gate.release();
        assert!(!gate.is_active());
        assert!(gate.claim(), "after release the next export may begin");
    }

    #[test]
    fn file_names_and_mime_types_stay_plain() {
        assert!(valid_file_name("purple-memo-backup-2026-12-17.zip"));
        assert!(valid_file_name("purple-memo-backup-2026-12-17.pmbk"));
        assert!(!valid_file_name(""));
        assert!(!valid_file_name(".hidden"));
        assert!(!valid_file_name("a/b.zip"));
        assert!(!valid_file_name("a b.zip"));
        assert!(!valid_file_name(".."));
        assert!(valid_mime_type("application/zip"));
        assert!(valid_mime_type("application/vnd.purplememo.backup"));
        assert!(!valid_mime_type("application/zip; charset=x"));
        assert!(!valid_mime_type("zip"));
    }
}

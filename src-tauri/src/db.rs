//! Encrypted DB core: SQLCipher via rusqlite, platform key-store key,
//! one mutex-serialized connection, baseline schema.
//!
//! Connection model: a single SQLCipher connection behind a mutex —
//! every IPC call serializes through it; no pooling. Multi-statement writes
//! go through [`batch`] (committed as a single transaction); manual
//! [`begin_tx`]/[`commit_tx`]/[`rollback_tx`] exist only for short critical
//! sections and are never held across UI awaits.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use rusqlite::types::Value as SqlValue;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{Map as JsonMap, Value as JsonValue};

use crate::bytes_to_hex;
use crate::schema;

/// Database file name inside the app data dir.
pub const DB_FILE_NAME: &str = "purple-memo.db";

const KEY_HEX_LEN: usize = 64;

/// How long a write waits for a lock held elsewhere before giving up.
pub const BUSY_TIMEOUT_SECS: u64 = 5;

/// Result ceilings for one read (audit M5).
///
/// `db_query` is reachable from the webview with any read the repositories use,
/// and a query with no `LIMIT` over a large table built a `Vec` of row objects
/// with no bound. These are far above any real page (the biggest list is a
/// gallery or a full-text scan, tens of thousands of rows), so a refusal here
/// names a pathological query rather than a large library.
pub const MAX_QUERY_ROWS: usize = 200_000;

/// The read path serves the backup export too: `readBackupData` runs
/// `SELECT * FROM <table>` for all 44 tables with no `LIMIT`, and the manifest
/// it builds may hold up to 512 MiB (see `Ember_Fix_Plan.md`, H2). A byte cap
/// below that would refuse the export of a library the backup format accepts.
/// 768 MiB clears 512 MiB of text plus the column names and JSON around it.
pub const MAX_QUERY_BYTES: usize = 768 * 1024 * 1024;

/// Statement ceiling for one `db_batch` (audit M5). Set above the backup
/// importer's 100 000-row batch, because a restore legitimately sends that
/// many statements in one call; anything clearly larger is not a restore.
pub const MAX_BATCH_STATEMENTS: usize = 250_000;

/// Bytes one `key: value` pair costs inside a JSON object.
///
/// The one arithmetic every size estimate shares, so the row, snapshot and
/// outbox ceilings cannot drift apart by a few bytes per field.
pub(crate) fn json_entry_size(key: &str, value: &JsonValue) -> usize {
    key.len() + 4 + json_size(value)
}

/// Approximate the bytes one JSON value costs on the wire, without encoding it.
///
/// A cap only needs the right order of magnitude, and this avoids serialising
/// every row twice on the hot read path.
pub(crate) fn json_size(value: &JsonValue) -> usize {
    match value {
        JsonValue::Null => 4,
        JsonValue::Bool(true) => 4,
        JsonValue::Bool(false) => 5,
        JsonValue::Number(number) => number.to_string().len(),
        JsonValue::String(text) => text.len() + 2,
        JsonValue::Array(items) => 2 + items.iter().map(|item| json_size(item) + 1).sum::<usize>(),
        JsonValue::Object(map) => {
            2 + map
                .iter()
                .map(|(key, item)| json_entry_size(key, item))
                .sum::<usize>()
        }
    }
}

/// A JSON object keyed by column name — one result row.
pub type JsonObj = JsonMap<String, JsonValue>;

/// Shared state managed by Tauri: the single connection behind a mutex,
/// the manual-transaction flag, and the app data dir (photos root base).
///
/// The connection is an `Option` because factory reset takes it:
/// after the WAL checkpoint the connection is closed and dropped **before**
/// any database file is deleted, so the app never holds an open handle over a
/// file that is being removed. From that point on every DB command fails
/// closed with the `rust.error.dbClosed` refusal instead of touching a deleted
/// file — see `commands::lock_conn` and [`close_connection_for_reset`].
pub struct AppState {
    pub conn: Mutex<Option<Connection>>,
    pub txn_open: AtomicBool,
    pub data_dir: PathBuf,
    /// D6: set once a factory-reset engine run finishes. From then on the
    /// session is terminal — the reset result screen — and closing the
    /// window must exit the process instead of hiding to tray, so the
    /// next launch is a genuine fresh start. Set on no other path, and a
    /// fresh boot constructs a fresh `AppState`, so a retried boot starts
    /// with it clear.
    pub reset_terminal: AtomicBool,
}

/// One statement of a [`batch`] write.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BatchStatement {
    pub sql: String,
    #[serde(default)]
    pub params: Vec<JsonValue>,
}

/// Outcome of a single write statement.
///
/// Serialized camelCase: Tauri sends command return values through serde
/// as-is (no renaming), and the JS driver (`src/data/driver.ts`) reads
/// `rowsAffected` / `lastInsertRowid` — this attribute is the IPC contract.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteOutcome {
    pub rows_affected: u64,
    pub last_insert_rowid: i64,
}

// ---------------------------------------------------------------------------
// Key management — mint-once into the platform key store
// ---------------------------------------------------------------------------

/// Mint a fresh random 256-bit key as lowercase hex.
pub fn mint_key_hex() -> Result<String, String> {
    let mut buf = [0u8; 32];
    getrandom::fill(&mut buf).map_err(|e| format!("OS random source unavailable: {e}"))?;
    Ok(bytes_to_hex(&buf))
}

/// Validate a key read back from the credential store. Pure (no keyring
/// I/O) so it is unit-testable: the shape check is the whole contract.
pub fn validate_stored_key(key: &str) -> Result<String, String> {
    if is_key_hex(key) {
        Ok(key.to_string())
    } else {
        Err("stored DB encryption key is malformed".to_string())
    }
}

/// Read the DB key back out of the platform key store for the Settings
/// key-export step. Read-only: unlike [`load_or_mint_db_key`]
/// it never mints — a missing entry is an error, not a fresh key.
pub fn read_db_key() -> Result<String, String> {
    match crate::key_store::read(crate::key_store::Slot::Database) {
        Ok(Some(key)) => validate_stored_key(&key),
        Ok(None) => Err("no DB encryption key stored".to_string()),
        Err(e) => Err(e.to_string()),
    }
}

/// A DB key plus where it came from, so the caller knows whether it may still
/// remove it.
#[derive(Debug, Clone)]
pub struct DbKey {
    pub hex: String,
    /// True when this call minted and stored the key. If the database then
    /// fails to open, the caller MUST call [`discard_minted_key`] so a first
    /// run that never worked does not leave a key that can never open anything
    /// in the one slot the credential store has.
    pub freshly_minted: bool,
}

/// Why loading the DB key failed — with the one *recoverable* class kept
/// distinguishable by type, never by message text: when the
/// database file exists but the credential store holds no key, the boot-failure
/// dialog can offer the exported-key restore path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyLoadError {
    /// The database file exists and the OS credential store has no key. The
    /// user can recover by restoring an exported key file; nothing is ever
    /// minted over the existing database.
    MissingKeyForExistingDb(String),
    /// The platform key that protected an existing database is gone (Android
    /// Keystore removal, rotation, or device key loss). No retry and no other
    /// key can recover it, so the documented outcome is fail closed, wipe the
    /// mobile copy, and re-pair from desktop. Android-only: desktop uses
    /// [`Self::MissingKeyForExistingDb`] instead, because there the key can
    /// also be restored from an exported file.
    KeyLost(String),
    /// Everything else: key store unreachable, stored key malformed, and so on.
    Other(String),
}

impl KeyLoadError {
    /// The user-facing message, whichever class this error is.
    pub fn message(&self) -> &str {
        match self {
            KeyLoadError::MissingKeyForExistingDb(message)
            | KeyLoadError::KeyLost(message)
            | KeyLoadError::Other(message) => message,
        }
    }

    /// True for the class the boot-failure dialog can recover from by
    /// importing an exported key file.
    pub fn is_missing_key_for_existing_db(&self) -> bool {
        matches!(self, KeyLoadError::MissingKeyForExistingDb(_))
    }

    /// True when the key material is unrecoverable, so `boot` must wipe the
    /// local copy rather than offer choices that cannot work.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub fn is_key_lost(&self) -> bool {
        matches!(self, KeyLoadError::KeyLost(_))
    }
}

impl From<String> for KeyLoadError {
    fn from(message: String) -> Self {
        KeyLoadError::Other(message)
    }
}

impl From<crate::key_store::KeyStoreError> for KeyLoadError {
    fn from(error: crate::key_store::KeyStoreError) -> Self {
        use crate::key_store::KeyStoreError;
        match error {
            KeyStoreError::Lost(message) => KeyLoadError::KeyLost(message),
            KeyStoreError::Unavailable(message) | KeyStoreError::Failed(message) => {
                KeyLoadError::Other(message)
            }
        }
    }
}

/// Load the DB key from the OS credential store; mint and store one on first
/// run.
///
/// `db_path` decides what "first run" means. The credential store
/// alone cannot: if it has no entry, this used to mint a fresh 256-bit key,
/// **write it into the store**, and only then fail `open_encrypted_db`'s
/// verify. That left the user with an unopenable database *and* a wrong key
/// occupying the only slot, behind a message that blamed neither the real
/// cause nor the exported-key restore path.
///
/// So minting is allowed only when there is genuinely no database yet. With a
/// database present and no stored key we refuse with the typed
/// [`KeyLoadError::MissingKeyForExistingDb`] class, which the boot-failure
/// dialog turns into the restore offer.
pub fn load_or_mint_db_key(db_path: &Path) -> Result<DbKey, KeyLoadError> {
    match crate::key_store::read(crate::key_store::Slot::Database)? {
        Some(key) => Ok(DbKey {
            hex: validate_stored_key(&key)?,
            freshly_minted: false,
        }),
        None => {
            if db_file_exists(db_path) {
                // A database with no key is never re-keyed. Which class that
                // refusal takes depends on whether this platform can still
                // produce the key at all — see [`separated_db_and_key`].
                return Err(separated_db_and_key(db_path));
            }
            let key = mint_key_hex()?;
            store_db_key(&key)?;
            Ok(DbKey {
                hex: key,
                freshly_minted: true,
            })
        }
    }
}

/// Write `key` into the platform key store's single slot — the same slot
/// [`load_or_mint_db_key`] mints into on first run, and the slot the
/// exported-key restore path fills after a successful open.
pub fn store_db_key(key: &str) -> Result<(), String> {
    // Never store something that is not a key: the slot is one entry deep and
    // a malformed value would block every later run.
    validate_stored_key(key)?;
    crate::key_store::write(crate::key_store::Slot::Database, key).map_err(|e| e.to_string())
}

/// Escape a filesystem path so it is safe to embed in ONE audit-log line
/// (E14).
///
/// On filesystems that allow them, a chosen filename can contain newlines or
/// other control characters; written verbatim, one key path would render as
/// several timestamped-looking lines and make the disclosure history
/// misleading to whoever reads it later. Backslash escapes make the record
/// unambiguous as well as unbreakable: a literal `\n` in a filename renders
/// as `\\n` and can never be confused with an escaped newline, at the cost of
/// showing Windows paths with doubled separators. The path itself is kept —
/// escaped, never truncated — and there is no parameter here through which
/// key material could be threaded.
fn escape_log_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for c in path.chars() {
        match c {
            // Backslash FIRST, for the reason in the doc above.
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            c if c.is_control() => out.push_str(&format!("\\u{{{:x}}}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

/// The audit line for one key restore. Pure, and deliberately
/// takes the key nowhere — same structural property as
/// [`key_export_audit_line`]: the signature has no parameter through which key
/// material could be threaded. The path is escaped (E14) so one chosen file
/// can never split the line it is recorded on.
pub fn key_restore_audit_line(source: &str) -> String {
    format!("key restored from file: {}", escape_log_path(source))
}

/// Read a picked file's contents as an exported key candidate: trim the
/// export's trailing newline (and any surrounding whitespace), then require
/// strict 64-character hex. Pure over the contents so the validation step is
/// pinned without touching a database or a keyring.
pub fn parse_exported_key_file_contents(raw: &str) -> Result<String, String> {
    let key = raw.trim();
    if is_key_hex(key) {
        Ok(key.to_string())
    } else {
        Err("not an exported Purple Memo key file — expected 64 hex characters".to_string())
    }
}

/// Restore the DB key from an exported key file — the missing half of the
/// key-export path.
///
/// Order is the safety property: validate the candidate, re-check that a
/// nonempty database still exists at the target, prove it opens with the
/// NON-CREATING open ([`open_encrypted_db_existing`]; its `sqlite_master`
/// probe makes a wrong key fail safe and can never manufacture the file it
/// is evidence about), and only after a successful open let `store_key`
/// write it into the OS credential store, then record the audit line. A
/// wrong key, a malformed file, or a target that vanished while the dialog
/// was open therefore restores *nothing* — the store is untouched and the
/// mint guard is never involved; nothing is ever minted over an existing
/// database.
///
/// `store_key` is injected: the production caller writes to the real keyring
/// via [`store_db_key`]; tests supply a closure so no test ever touches one.
pub fn restore_db_key_from_file(
    db_path: &Path,
    key_file: &Path,
    store_key: impl FnOnce(&str) -> Result<(), String>,
) -> Result<(), String> {
    let raw = std::fs::read_to_string(key_file)
        .map_err(|e| format!("could not read {}: {e}", key_file.display()))?;
    let key = parse_exported_key_file_contents(&raw)
        .map_err(|e| format!("{}: {e}", key_file.display()))?;
    // E11: the dialog can sit open while the target changes. A missing or
    // zero-length file must REFUSE here — a creating open would otherwise
    // initialize an empty database under the candidate key, the probe would
    // then "prove" a key that opens nothing, and the store would be written
    // with it. Recovery verifies an EXISTING database or nothing at all;
    // first-run creation belongs to `boot` alone.
    if !db_file_exists(db_path) {
        return Err(format!(
            "{} is no longer an existing database (it was moved, deleted, or replaced while this dialog was open) — check it and try again",
            db_path.display()
        ));
    }
    // Prove the key opens the database BEFORE anything is stored — with the
    // NON-CREATING open, so this proof can never manufacture the file it is
    // supposed to be evidence about. A wrong key fails here with the
    // credential store still empty.
    drop(open_encrypted_db_existing(db_path, &key)?);
    store_key(&key)?;
    // Only record a restore that actually happened — never the key itself.
    crate::note_key_restore(&key_file.display().to_string());
    Ok(())
}

/// Remove a key this process just minted, after the database refused it. Best
/// effort: a store that will not delete leaves the same situation the guard
/// above prevents on the next run (a database with no key), which at least
/// fails with an actionable message instead of silently re-keying anything.
///
/// The caller must first undo a database *this attempt created* — see
/// [`remove_abandoned_new_db`]: discarding the key while the freshly created
/// file stays would strand a database whose only key is gone (E9).
pub fn discard_minted_key() {
    let _ = crate::key_store::delete(crate::key_store::Slot::Database);
}

/// Undo a first run that failed after creating its database (E9).
///
/// Called only from the boot failure path, and only when
/// [`db_file_exists`] said no nonempty database existed before this attempt —
/// so every byte this removes was created by the attempt that is now failing.
/// Leaving the file behind would strand it: the freshly minted key is about
/// to be discarded, and a nonempty database with no key refuses every later
/// boot with a key-restore offer for a database the user never had.
///
/// The sidecars are removed first and the main file last, so a partial
/// failure can only mean "the main file is still there" — which is the safe
/// direction: the caller keeps the key when this returns `false` (never
/// discard a key whose database might survive), and the file/key pair stays
/// openable for the retry. Returns true only when all three files are
/// confirmed gone.
pub fn remove_abandoned_new_db(data_dir: &Path) -> bool {
    let paths = db_file_paths(data_dir);
    // `db_file_paths` is [main, wal, shm]; walk it backwards (shm, wal, main).
    for path in paths.iter().rev() {
        if let Err(e) = std::fs::remove_file(path) {
            if e.kind() != std::io::ErrorKind::NotFound {
                return false;
            }
        }
    }
    paths.iter().all(|path| !path.exists())
}

/// The audit line for one key export. Pure, and deliberately takes the
/// key nowhere: the signature has no parameter through which key material could
/// be threaded, so this line *cannot* leak one however it is called. That is
/// the property the test pins, not a promise in a comment.
///
/// The clipboard route was removed rather than logged (a key left on the
/// system clipboard persists after the app closes and is readable by every
/// other program), so a file write is currently the only kind of disclosure —
/// which is why this takes a destination and nothing else.
pub fn key_export_audit_line(destination: &str) -> String {
    format!("key file written: {}", escape_log_path(destination))
}

/// The audit line for a key file that SURVIVED a failed rename (E10).
///
/// The temp holds the complete plaintext master key outside the credential
/// store — a disclosure that really happened, just not the one that was asked
/// for — so it gets its own line naming where the key now sits. Paths only,
/// escaped (E14); the signature has no channel for key material.
pub fn key_export_retained_audit_line(retained: &str, destination: &str) -> String {
    format!(
        "key file retained: {} (the write to {} failed)",
        escape_log_path(retained),
        escape_log_path(destination)
    )
}

/// Write the DB key to `path`, and record that it happened
///
/// The key is read from the credential store, used, and dropped inside this
/// function: it is never returned, so it never crosses into the webview. That is
/// the point of the command existing at all — the previous
/// `db_key_export` handed the plaintext key to the renderer on every call,
/// where it sat in React state and was also pushed onto the system clipboard,
/// which persists after the app closes and is readable by every other program
/// on the machine.
///
/// **Written atomically and without following a symlink** (review P3-5, P3-20).
/// The old form opened the destination with `truncate(true)`, which meant a
/// failure — or a symlink sitting at the path — destroyed whatever was already
/// there. The user picked this path, so the file is expected to be replaceable,
/// but "replaceable" is not "destroy the previous contents before the new ones
/// exist": a disk-full halfway through a write used to leave a truncated key file
/// that looks valid and opens nothing.
///
/// The bytes go to a randomised temp sibling in the same directory (so the
/// rename stays on one filesystem) and are renamed into place. The temp is
/// opened with `create_new` — `O_CREAT | O_EXCL`, atomic on every platform —
/// and on unix also `O_NOFOLLOW | 0o600`, so a symlink planted at a temp name
/// is refused rather than written through, and a collision is retried under a
/// fresh name instead of wedging the export. The final
/// rename replaces the target atomically; it is a rename, not a truncate, so
/// there is no window in which the path is missing or half-written.
pub fn save_db_key_file(path: &Path) -> Result<(), String> {
    // Destination shape first, so an invalid path reports the path rather than
    // a credential-store error.
    key_file_destination(path)?;
    let key = read_db_key()?;
    write_key_file(path, &key)
}

/// [`save_db_key_file`] with the key supplied by the caller.
///
/// The production entry point reads the key from the OS credential store, which
/// a test process cannot assume is populated — and that is why the write path
/// used to have no executable coverage at all. This seam lets the tests pin the
/// bytes, the mode, the replacement and the failure cleanup directly.
///
/// `#[cfg(test)]`: it exists for the suite and nothing else, and a test-only
/// seam that also ships in the binary is one more way to write a key file with
/// a value the run-time path did not produce (the compiler enforces that with
/// `dead_code` once this attribute is removed).
#[cfg(test)]
pub fn save_db_key_file_with_key(path: &Path, key: &str) -> Result<(), String> {
    key_file_destination(path)?;
    // Refuse to write something that is not a key: a malformed value would look
    // like an exported key and open nothing.
    validate_stored_key(key)?;
    write_key_file(path, key)
}

/// [`save_db_key_file_with_key`] with the rename injected as well (E10): the
/// test drives the late-rename failure that leaves the complete key in the
/// retained temp, and pins both the actionable error and the fact that the
/// file really is still there.
#[cfg(test)]
pub fn save_db_key_file_with_rename(
    path: &Path,
    key: &str,
    rename: impl FnOnce(&Path, &Path) -> std::io::Result<()>,
) -> Result<(), String> {
    key_file_destination(path)?;
    validate_stored_key(key)?;
    write_key_file_seamed(path, key, rename)
}

/// Check that `path` can be a key destination, without touching the keyring.
fn key_file_destination(path: &Path) -> Result<(), String> {
    if path.is_dir() {
        return Err(format!(
            "{} is a directory — pick a file name for the key",
            path.display()
        ));
    }
    let parent = match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => return Err(format!("{} has no directory to write into", path.display())),
    };
    if !parent.is_dir() {
        return Err(format!("{} has no directory to write into", path.display()));
    }
    if path.file_name().and_then(|n| n.to_str()).is_none() {
        return Err(format!("invalid destination {}", path.display()));
    }
    Ok(())
}

fn write_key_file(path: &Path, key: &str) -> Result<(), String> {
    write_key_file_seamed(path, key, |from, to| std::fs::rename(from, to))
}

/// [`write_key_file`] with the rename injected so a test can force the LATE
/// failure — after the temp file already holds the complete key — which the
/// filesystem will not reliably produce on demand (the destination is
/// validated as a non-directory up front, so "rename onto a directory" is
/// closed off).
fn write_key_file_seamed(
    path: &Path,
    key: &str,
    rename: impl FnOnce(&Path, &Path) -> std::io::Result<()>,
) -> Result<(), String> {
    use std::io::Write;
    let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) else {
        return Err(format!("{} has no directory to write into", path.display()));
    };
    let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
        return Err(format!("invalid destination {}", path.display()));
    };
    let bytes = format!("{key}\n").into_bytes();

    // A random temp name per attempt: a leftover temp from a previous failed
    // rename can never block this export, and two exports cannot collide.
    let (tmp_path, mut file) = {
        let mut opened = None;
        for _ in 0..8 {
            let mut random = [0u8; 16];
            getrandom::fill(&mut random)
                .map_err(|e| format!("OS random source unavailable: {e}"))?;
            let suffix: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
            let candidate = parent.join(format!(".{file_name}.{suffix}.purple-memo-tmp"));
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                // Owner-only: the file is the master secret for the whole database.
                options.mode(0o600);
                // Never write THROUGH a symlink planted at the temp name.
                options.custom_flags(libc::O_NOFOLLOW);
            }
            match options.open(&candidate) {
                Ok(file) => {
                    opened = Some((candidate, file));
                    break;
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => {
                    return Err(format!(
                        "could not create a key file beside {}: {e}",
                        path.display()
                    ))
                }
            }
        }
        match opened {
            Some(opened) => opened,
            None => {
                return Err(format!(
                    "could not create a temporary key file beside {} after 8 attempts",
                    path.display()
                ))
            }
        }
    };

    let write_result = file.write_all(&bytes).and_then(|()| file.sync_all());
    drop(file);
    if let Err(e) = write_result {
        // Leave no temp file behind on failure, and never touch the real one.
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("could not write {}: {e}", path.display()));
    }
    if let Err(e) = rename(&tmp_path, path) {
        // Keep the temp file: it holds the only copy of a key that is still in
        // the credential store, and deleting it would throw away the user's work.
        //
        // E10: that retained temp IS a completed plaintext key file sitting
        // outside the credential store — a disclosure that really happened,
        // just not the one that was asked for. The error below names it for
        // the user; the audit line records it for everyone who reads
        // `key-export.log` afterwards, because "only record a disclosure that
        // actually happened" must cover this one too. Paths only, escaped
        // (E14) — no key material reaches the line.
        crate::note_key_retained(&tmp_path.display().to_string(), &path.display().to_string());
        return Err(format!(
            "could not write {} ({e}); the key is still at {}",
            path.display(),
            tmp_path.display()
        ));
    }
    // Only record a disclosure that actually happened.
    crate::note_key_export(&path.display().to_string());
    Ok(())
}

/// Whether a database file is already there. Pure over the path (no IO beyond
/// the metadata read) so the mint guard is testable without a keyring.
pub fn db_file_exists(db_path: &Path) -> bool {
    match std::fs::metadata(db_path) {
        Ok(meta) => meta.is_file() && meta.len() > 0,
        Err(_) => false,
    }
}

/// The refusal message for "a database exists but the credential store has no
/// key". Pure, so the wording — which is the only guidance the user gets — is
/// pinned by a test rather than left to drift in the error arm. It names the
/// restore path the boot-failure dialog actually offers now.
pub fn missing_key_for_existing_db(db_path: &Path) -> String {
    format!(
        "the database {} already exists but no encryption key is in the OS credential store. \
         Purple Memo will not generate a new key over existing data. Choose Restore exported \
         key… and pick the key file you exported in Settings (Backup & key), or move the \
         database aside to start fresh — doing so discards the data in it.",
        db_path.display()
    )
}

/// Which failure class "an encrypted database exists but the platform key store
/// holds no key for it" takes on this platform.
///
/// Desktop: recoverable — the user may still have the exported key file, so
/// boot offers the restore path and touches nothing.
///
/// Android: not recoverable — the wrapping key exists only in this device's
/// Keystore, so this is key loss: fail closed, wipe the mobile copy, re-pair
/// from desktop (design decision 6).
fn separated_db_and_key(db_path: &Path) -> KeyLoadError {
    if crate::key_store::MISSING_KEY_IS_RECOVERABLE {
        KeyLoadError::MissingKeyForExistingDb(missing_key_for_existing_db(db_path))
    } else {
        KeyLoadError::KeyLost(key_lost_for_existing_db(db_path))
    }
}

/// The refusal for the key-loss class: the copy on the phone is unrecoverable,
/// so say so and say what fixes it.
pub fn key_lost_for_existing_db(db_path: &Path) -> String {
    format!(
        "the database {} exists but the Android Keystore no longer holds the key that protected \
         its encryption key (the key was removed, rotated, or the device lost it). This copy \
         cannot be opened, and Purple Memo will not mint a replacement key over it. Choose \
         \"wipe and start over\" to erase this phone's copy and pair with the desktop again.",
        db_path.display()
    )
}

fn is_key_hex(s: &str) -> bool {
    s.len() == KEY_HEX_LEN && s.chars().all(|c| c.is_ascii_hexdigit())
}

// ---------------------------------------------------------------------------
// Open + verify + schema
// ---------------------------------------------------------------------------

/// Open the SQLCipher database at `path` and apply the connection pragmas.
///
/// Order matters: set the key first, then **verify before use** by
/// reading `sqlite_master` — a wrong key fails here, before any schema work.
/// Then WAL mode and `foreign_keys = ON`.
pub fn open_encrypted_db(path: &Path, key_hex: &str) -> Result<Connection, String> {
    if !is_key_hex(key_hex) {
        return Err("DB key must be 64 hex characters (256 bits)".to_string());
    }
    let conn = Connection::open(path).map_err(|e| format!("open {}: {e}", path.display()))?;
    set_key_and_verify(&conn, key_hex)?;
    conn.pragma_update(None, "journal_mode", "WAL")
        .map_err(|e| format!("failed to enable WAL: {e}"))?;
    conn.pragma_update(None, "foreign_keys", "ON")
        .map_err(|e| format!("failed to enable foreign keys: {e}"))?;
    // SQLite's busy handler is off by default, which turns any contention
    // into an instant SQLITE_BUSY rather than a short wait. The
    // single in-process connection cannot contend with itself, but anything
    // else holding the file can: a second app instance, an external sqlite3
    // session, or a backup tool reading the exported DB. Five seconds is
    // well past any legitimate hold and still short enough that a genuine
    // conflict surfaces as an error rather than a hang.
    conn.busy_timeout(std::time::Duration::from_secs(BUSY_TIMEOUT_SECS))
        .map_err(|e| format!("failed to set busy timeout: {e}"))?;
    apply_performance_pragmas(&conn)?;
    tune_statement_cache(&conn);
    Ok(conn)
}

/// Prepared statements cached per connection (audit A9).
///
/// `rusqlite` defaults to 16. A page issues more distinct statements than that
/// — a browse list, its counts, the ledger summaries and the FTS query pass 16
/// on their own — so the LRU evicted statements the next call wanted and every
/// call paid parse, plan and the SQLCipher page walk that `prepare_cached`
/// exists to avoid. 64 covers a page's working set with headroom; these are
/// compiled statements (tens of KB), not results.
const PREPARED_STATEMENT_CACHE: usize = 64;

// Below `rusqlite`'s default this change would be a no-op at best, and the
// thrash would come back silently.
const _: () = assert!(PREPARED_STATEMENT_CACHE > 16);

/// Set once, right after the connection is usable: the cache outlives every
/// query on it.
fn tune_statement_cache(conn: &Connection) {
    conn.set_prepared_statement_cache_capacity(PREPARED_STATEMENT_CACHE);
}

/// Connection settings that only affect speed, never durability of a committed
/// write that survives an app crash — apply them after the key, WAL and the
/// busy timeout.
///
/// * `synchronous = NORMAL` — with WAL this is the documented pairing: a
///   commit is durable against an application crash (the WAL is fsynced before
///   a checkpoint) and only an OS-level crash or power loss can lose the last
///   transactions. `FULL` fsyncs on every commit, which is why a batch of
///   small writes on a laptop disk was slow. A local single-user app accepts
///   that trade; a ledger application with a server would not.
/// * `cache_size = -16384` — a 16 MiB page cache (the negative form means
///   KiB). The default 2 MiB is small next to a library with photos, FTS and
///   a decade of journal entries, and every miss is a decrypt + read.
/// * `temp_store = MEMORY` — sorts and temp b-trees (`ORDER BY` on a browse
///   list, the FTS index build) stay in RAM instead of paging through a
///   temporary file on disk.
///
/// Deliberately NOT set: `mmap_size` (SQLCipher reads through its own pager,
/// so a mapped file would bypass decryption) and `locking_mode = EXCLUSIVE`
/// (a second instance must still be able to fail cleanly on the lock).
fn apply_performance_pragmas(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "PRAGMA synchronous = NORMAL;
         PRAGMA cache_size = -16384;
         PRAGMA temp_store = MEMORY;",
    )
    .map_err(|e| format!("failed to apply performance pragmas: {e}"))
}

/// Key first, then **verify before use** by reading `sqlite_master` — the
/// shared core of both opens. A wrong key fails here, before any schema work.
fn set_key_and_verify(conn: &Connection, key_hex: &str) -> Result<(), String> {
    // SQLCipher raw-key form: PRAGMA key = "x'<hex>'".
    conn.execute_batch(&format!("PRAGMA key = \"x'{key_hex}'\";"))
        .map_err(|e| format!("failed to set DB key: {e}"))?;
    conn.query_row("SELECT count(*) FROM sqlite_master", [], |_| Ok(()))
        .map_err(|e| format!("DB key verification failed (wrong key or corrupt file): {e}"))?;
    Ok(())
}

/// [`open_encrypted_db`] for a database that must ALREADY exist (E11).
///
/// The key-restore flow proves a candidate key against the database before
/// storing it — and that proof is worthless if the open itself can
/// *create* the target: if the database was moved, deleted, or replaced with
/// an empty file while the restore dialog sat open, an ordinary creating open
/// initializes an empty SQLCipher database under **any** well-shaped candidate
/// key, the `sqlite_master` probe then happily answers for the empty file, and
/// the flow stores a key that opens nothing. So this variant never creates:
/// the connection is opened read-write but WITHOUT `SQLITE_OPEN_CREATE`, so a
/// missing target is a hard open error instead of a fresh database.
///
/// Callers must additionally re-check [`db_file_exists`] *before* calling, to
/// keep a zero-length file from reaching the probe — SQLite treats an empty
/// file as a legitimate brand-new database, which would pass verification for
/// any key. The pair of checks is what makes recovery verify an existing
/// database or nothing at all; first-run creation stays in `boot`.
pub fn open_encrypted_db_existing(path: &Path, key_hex: &str) -> Result<Connection, String> {
    if !is_key_hex(key_hex) {
        return Err("DB key must be 64 hex characters (256 bits)".to_string());
    }
    let conn = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)
        .map_err(|e| format!("open {}: {e}", path.display()))?;
    set_key_and_verify(&conn, key_hex)?;
    // This connection answers one probe and is dropped today, but a caller that
    // keeps it gets the same cache as the real one.
    tune_statement_cache(&conn);
    Ok(conn)
}

/// The SQL that moves a database from `from` to `from + 1`, or `None` when no
/// such step is defined.
///
/// Generic over [`schema::SCHEMA_VERSION`], deliberately not a two-case match:
/// version 3 adds `2 => Some(schema::MIGRATION_2_3)` here and changes nothing
/// else. `init_schema` treats a `None` in the middle of the range as a hard
/// error before writing anything, so a forgotten step can never leave a
/// database stranded between two versions.
fn migration_step(from: i64) -> Option<&'static str> {
    match from {
        1 => Some(schema::MIGRATION_1_2),
        2 => Some(schema::MIGRATION_2_3),
        3 => Some(schema::MIGRATION_3_4),
        4 => Some(schema::MIGRATION_4_5),
        5 => Some(schema::MIGRATION_5_6),
        6 => Some(schema::migration_6_7()),
        7 => Some(schema::MIGRATION_7_8),
        8 => Some(schema::migration_8_9()),
        9 => Some(schema::MIGRATION_9_10),
        10 => Some(schema::MIGRATION_10_11),
        11 => Some(schema::MIGRATION_11_12),
        12 => Some(schema::MIGRATION_12_13),
        13 => Some(schema::MIGRATION_13_14),
        14 => Some(schema::MIGRATION_14_15),
        15 => Some(schema::MIGRATION_15_16),
        16 => Some(schema::MIGRATION_16_17),
        17 => Some(schema::migration_17_18()),
        18 => Some(schema::MIGRATION_18_19),
        19 => Some(schema::MIGRATION_19_20),
        20 => Some(schema::MIGRATION_20_21),
        21 => Some(schema::MIGRATION_21_22),
        22 => Some(schema::MIGRATION_22_23),
        23 => Some(schema::MIGRATION_23_24),
        24 => Some(schema::MIGRATION_24_25),
        25 => Some(schema::MIGRATION_25_26),
        26 => Some(schema::MIGRATION_26_27),
        27 => Some(schema::MIGRATION_27_28),
        _ => None,
    }
}

/// Run one schema step in its own transaction and stamp the version it reached.
///
/// The stamp is inside the transaction and after the SQL, so `user_version` is
/// the last thing to change and a rolled-back step leaves the old version in
/// place: the database is either fully at `stamp` or exactly as it was.
fn apply_schema_step(conn: &Connection, sql: &str, stamp: i64, what: &str) -> Result<(), String> {
    conn.execute_batch("BEGIN")
        .map_err(|e| format!("failed to start the {what} transaction: {e}"))?;
    if let Err(e) = conn.execute_batch(sql) {
        let _ = conn.execute_batch("ROLLBACK");
        return Err(format!("{what} failed and was rolled back: {e}"));
    }
    conn.execute_batch(&format!("PRAGMA user_version = {stamp};"))
        .and_then(|_| conn.execute_batch("COMMIT"))
        .map_err(|e| {
            let _ = conn.execute_batch("ROLLBACK");
            format!("failed to stamp user_version {stamp}: {e}")
        })
}

/// The database's stored schema version (`PRAGMA user_version`).
pub fn schema_version(conn: &Connection) -> Result<i64, String> {
    conn.pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(|e| format!("failed to read user_version: {e}"))
}

/// Bring a database up to [`schema::SCHEMA_VERSION`]
///
/// * a fresh database (`user_version = 0`) gets the whole baseline in one
///   transaction, stamped with the CURRENT version — a new install never walks
///   the step list;
/// * an older database gets one transaction per step, in order;
/// * a database already at this version is left untouched;
/// * anything else — newer, or older with a missing step — fails closed
///   without writing a byte. An older binary pointed at a migrated database
///   lands here, and the honest outcome is a refusal the user can act on, not
///   a half-written database.
pub fn init_schema(conn: &Connection) -> Result<(), String> {
    let version: i64 = conn
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(|e| format!("failed to read user_version: {e}"))?;
    if version > schema::SCHEMA_VERSION {
        return Err(format!(
            "this database uses schema version {version}, but this build of Purple Memo understands at most {}. Update the app, then open it again — an older app cannot safely open a newer database, and downgrading across a schema change is not supported.",
            schema::SCHEMA_VERSION
        ));
    }
    if version == schema::SCHEMA_VERSION {
        return Ok(());
    }
    if version == 0 {
        return apply_schema_step(
            conn,
            schema::BASELINE_SQL,
            schema::SCHEMA_VERSION,
            "baseline schema",
        );
    }
    // Refuse BEFORE the first write if the range contains a step this build
    // does not have, so a gap can never be discovered halfway through.
    for step in version..schema::SCHEMA_VERSION {
        if migration_step(step).is_none() {
            return Err(format!(
                "this database uses schema version {step}, but this build has no migration from {step} to {} — refusing to touch it",
                step + 1
            ));
        }
    }
    let mut current = version;
    while current < schema::SCHEMA_VERSION {
        let Some(sql) = migration_step(current) else {
            // Unreachable: the range was checked above. Kept so the loop can
            // never spin on a `None`.
            return Err(format!("no migration from schema version {current}"));
        };
        apply_schema_step(
            conn,
            sql,
            current + 1,
            &format!("schema migration {current}"),
        )?;
        current += 1;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Factory reset — the connection and keyring seams
// ---------------------------------------------------------------------------

/// Checkpoint the WAL and then close and drop the managed connection, leaving
/// the app holding **no open database handle**.
///
/// This is the step that makes deleting the database files safe: after it
/// returns `Ok`, every DB command fails closed with `rust.error.dbClosed`
/// rather than running against a file that is about to be removed. An open
/// manual transaction is rolled back first — an uncommitted transaction would
/// make the checkpoint fail, and its rows are about to be deleted anyway.
///
/// Closing removes no files; deletion is the reset engine's job. Idempotent:
/// once the connection is taken, a re-run of a partial reset finds it already
/// closed and proceeds.
pub fn close_connection_for_reset(state: &AppState) -> Result<(), String> {
    let mut guard = state.conn.lock().unwrap_or_else(|e| e.into_inner());
    let Some(conn) = guard.as_ref() else {
        // Already closed — a safe re-run, never an error.
        return Ok(());
    };
    if state.txn_open.swap(false, Ordering::SeqCst) {
        // Best effort: an abandoned manual transaction must not survive into
        // the checkpoint (its rows are discarded by the reset regardless).
        let _ = conn.execute_batch("ROLLBACK;");
    }
    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
        .map_err(|e| format!("could not checkpoint the WAL before the reset: {e}"))?;
    // Take the connection out of the state and drop it: the file handle is
    // released here, which is the whole point of this step.
    *guard = None;
    Ok(())
}

/// The database file plus its WAL and SHM siblings — the three files factory
/// reset removes as one component.
pub fn db_file_paths(data_dir: &Path) -> Vec<PathBuf> {
    let main = data_dir.join(DB_FILE_NAME);
    let wal = main.with_file_name(format!("{DB_FILE_NAME}-wal"));
    let shm = main.with_file_name(format!("{DB_FILE_NAME}-shm"));
    vec![main, wal, shm]
}

/// Reconcile the break-glass transaction reset with SQLite's REAL state (E12).
///
/// `db_reset_txn` is the last resort after COMMIT and ROLLBACK both failed.
/// Clearing the app's `txn_open` flag alone left SQLite's transaction open:
/// later batches then failed to BEGIN, and single writes joined the
/// abandoned transaction despite the flag saying otherwise — uncommitted
/// rows silently lost when the connection closed while the app reported a
/// clean state.
///
/// So this asks SQLite (`is_autocommit`) instead of trusting the flag, under
/// the connection lock the caller holds:
///
/// * no real transaction → the flag was merely stale, safe to clear;
/// * a real transaction → an explicit `ROLLBACK`, which is the break-glass
///   step the flag-clearing pretended to be;
/// * rollback fails → an error naming a restart, and the caller must NOT
///   clear the flag: every later write keeps refusing instead of entering a
///   transaction the app pretends is over.
pub fn reconcile_open_txn(conn: &Connection) -> Result<(), String> {
    if conn.is_autocommit() {
        return Ok(());
    }
    conn.execute_batch("ROLLBACK;").map_err(|e| {
        format!(
            "could not roll back the open transaction: {e} — the transaction \
             state was NOT cleared; restart the app before writing again"
        )
    })?;
    Ok(())
}

/// Delete the DB encryption key from the platform key store — factory reset
/// only.
///
/// Returns `Ok(true)` when a key was removed and `Ok(false)` when there was
/// none: "already absent" is success for a reset, not an error (the same rule
/// as a missing file). **The reset engine must not call this until the
/// database files are confirmed gone** — never orphan a live database from
/// its key. This is deliberately not used anywhere else; nothing but a reset
/// may remove the key.
pub fn delete_db_key() -> Result<bool, String> {
    // `Ok(false)` means "no key stored": already absent, which a reset reports
    // as success. On Android the same call also removes the wrapped key blob.
    let database =
        crate::key_store::delete(crate::key_store::Slot::Database).map_err(|e| e.to_string())?;
    // The reset's key component removes the pairing identity too (§10.3): a
    // fresh install mints a new keypair and a new device id, and a reset that
    // left the old pairing secret behind could resume a pairing the user
    // believes was erased. Losing it is safe — pairing then fails closed and the
    // device re-pairs with a new key.
    let pairing = crate::key_store::delete(crate::key_store::Slot::PairingIdentity)
        .map_err(|e| e.to_string())?;
    Ok(database || pairing)
}

// ---------------------------------------------------------------------------
// JSON <-> SQLite value mapping
//
// Params: null / bool / number / string / array-of-bytes (blob).
// Rows:   column name -> JSON value (blob -> array of byte numbers).
// ---------------------------------------------------------------------------

fn json_to_sql(value: &JsonValue) -> Result<SqlValue, String> {
    Ok(match value {
        JsonValue::Null => SqlValue::Null,
        JsonValue::Bool(b) => SqlValue::Integer(i64::from(*b)),
        JsonValue::Number(n) => {
            if let Some(i) = n.as_i64() {
                SqlValue::Integer(i)
            } else if let Some(f) = n.as_f64() {
                SqlValue::Real(f)
            } else {
                return Err(format!("unsupported JSON number {n}"));
            }
        }
        JsonValue::String(s) => SqlValue::Text(s.clone()),
        JsonValue::Array(items) => {
            let mut bytes = Vec::with_capacity(items.len());
            for item in items {
                match item.as_u64() {
                    Some(b) if b <= u64::from(u8::MAX) => bytes.push(b as u8),
                    _ => {
                        return Err(
                            "only arrays of byte values (0-255) are supported as BLOB parameters"
                                .to_string(),
                        );
                    }
                }
            }
            SqlValue::Blob(bytes)
        }
        JsonValue::Object(_) => {
            return Err("JSON objects are not supported as SQL parameters".to_string());
        }
    })
}

fn json_params(params: &[JsonValue]) -> Result<Vec<SqlValue>, String> {
    params.iter().map(json_to_sql).collect()
}

fn sql_to_json(value: SqlValue) -> JsonValue {
    match value {
        SqlValue::Null => JsonValue::Null,
        SqlValue::Integer(i) => JsonValue::from(i),
        SqlValue::Real(f) => {
            serde_json::Number::from_f64(f).map_or(JsonValue::Null, JsonValue::Number)
        }
        SqlValue::Text(s) => JsonValue::String(s),
        SqlValue::Blob(b) => JsonValue::Array(b.into_iter().map(JsonValue::from).collect()),
    }
}

// ---------------------------------------------------------------------------
// Query / write primitives (used by the IPC commands in `commands.rs`)
// ---------------------------------------------------------------------------

/// The first `n` SQL keywords of `sql`, with leading whitespace **and
/// comments** skipped.
///
/// Stripping comments is the point: a check that only reads the first
/// whitespace-separated token sees `--` for `-- x\nCOMMIT` and `/*c*/` for
/// `/*c*/COMMIT`, while SQLite happily prepares the `COMMIT` underneath.
fn leading_keywords(sql: &str, n: usize) -> Vec<String> {
    let rest = strip_leading_noise(sql).unwrap_or("");
    rest.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .filter(|token| !token.is_empty())
        .take(n)
        .map(|k| k.to_ascii_uppercase())
        .collect()
}

/// The name of the pragma `sql` sets, or `None` when it is not a pragma.
///
/// Scanned from the raw text rather than from keyword tokens because a pragma
/// name may be dotted (`PRAGMA main.rekey`) or quoted — and SQLite accepts
/// **three** quoting forms for an identifier, not one:
///
/// * `"rekey"` — the SQL standard form,
/// * `` `rekey` `` — MySQL compatibility,
/// * `[rekey]` — MS-SQL compatibility.
///
/// All three name the same pragma, so all three must reach the guard. This
/// accepted only `"` (review P3-2), which made `PRAGMA [rekey]` scan as an
/// *empty* name: the take-while stopped at `[`, `None` became `""` via
/// `unwrap_or_default`, and neither `KEY` nor `REKEY` matched — so the one
/// statement that must never run was the one spelling the guard did not
/// recognise, while SQLite happily executed it.
fn pragma_name_of(sql: &str) -> Option<(String, String)> {
    let rest = strip_leading_noise(sql)?;
    let rest = strip_keyword(rest, "PRAGMA")?;
    let trimmed = rest.trim_start();
    let name: String = trimmed
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '"' | '[' | ']' | '`'))
        .collect();
    // Whatever follows the name — `= OFF`, `(notes)`, nothing. Kept so a caller
    // can tell a read from a write: `PRAGMA user_version` is a fact, `PRAGMA
    // user_version = 0` is a lie the migration runner would believe.
    let args = trimmed
        .get(name.len()..)
        .unwrap_or("")
        .trim_start()
        .to_string();
    // Take the part after any schema prefix, then drop whichever quoting form
    // wrapped it: `main.[rekey]` -> `[rekey]` -> `rekey`. Repeated, because the
    // trim has to see through a nested spelling too — `["rekey"]` is not valid
    // SQLite, but a scanner that mangles it into `"rekey"` (quotes still
    // attached) would stop matching REKEY, and the fail-closed default below
    // would never see an unparseable name to catch it.
    let last = name.rsplit('.').next().unwrap_or("");
    let mut name = last.to_string();
    loop {
        let trimmed = name
            .trim_matches('"')
            .trim_matches('`')
            .trim_matches(['[', ']']);
        if trimmed.len() == name.len() {
            break;
        }
        name = trimmed.to_string();
    }
    let name = name.as_str();
    if name.is_empty() {
        None
    } else {
        Some((name.to_ascii_uppercase(), args))
    }
}

/// Drop leading whitespace and comments, returning the remainder.
fn strip_leading_noise(mut sql: &str) -> Option<&str> {
    loop {
        sql = sql.trim_start();
        if let Some(after) = sql.strip_prefix("--") {
            sql = match after.find('\n') {
                Some(i) => &after[i + 1..],
                None => "",
            };
        } else if let Some(after) = sql.strip_prefix("/*") {
            sql = match after.find("*/") {
                Some(i) => &after[i + 2..],
                None => "",
            };
        } else {
            return Some(sql);
        }
    }
}

/// Consume `keyword` (case-insensitively) from the front of `sql`, returning
/// what follows it. `split_at_checked` refuses a split that would land inside a
/// character, which is the whole guard this needs (stable since 1.80, available
/// at the toolchain the crate declares).
fn strip_keyword<'a>(sql: &'a str, keyword: &str) -> Option<&'a str> {
    let (head, tail) = sql.split_at_checked(keyword.len())?;
    head.eq_ignore_ascii_case(keyword).then_some(tail)
}

/// Transaction-control statements. `batch` wraps its statements in
/// BEGIN/COMMIT itself, and a COMMIT/ROLLBACK smuggled through any other
/// command would commit or abort a manual transaction behind the `txn_open`
/// flag's back — silently breaking the atomicity the feature layer relies on.
const TXN_CONTROL: [&str; 6] = ["BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE"];

/// Statements the renderer may run, by leading keyword (audit A5).
///
/// An **allowlist**, not the denylist this used to be. The docstring below
/// promised that a TypeSQL bug cannot destroy data or escape the file, while
/// `DROP TABLE notes` and `VACUUM INTO '<any path>'` both ran — the two
/// statements that do exactly those two things. Every statement the guarded
/// layer issues (the TypeSQL repositories and `backup.ts`) starts with one of
/// these; schema DDL is not in the vocabulary on purpose, because the migration
/// runner applies it over the raw connection (`execute_batch`), never here.
const ALLOWED_KEYWORDS: [&str; 5] = ["SELECT", "INSERT", "UPDATE", "DELETE", "WITH"];

/// The only pragmas the renderer may name (audit A5).
///
/// `journal_mode`, `synchronous`, `writable_schema`, `auto_vacuum` and every
/// `cipher_*` tunable were reachable and are not rejected for tidiness: they
/// change how the file is written or encrypted, which is the difference between
/// a TypeSQL bug and a database nobody can open. These three are the app's whole
/// pragma vocabulary — `foreign_keys` (the backup import toggles it), plus the
/// two schema facts the mobile diagnostics screen reads.
const ALLOWED_PRAGMAS: [&str; 3] = ["FOREIGN_KEYS", "FOREIGN_KEY_CHECK", "USER_VERSION"];

/// Refuse statements outside the vocabulary the renderer is allowed to use.
///
/// This is defence in depth, not a sandbox: the renderer is still trusted
/// with the app's own data — its driver runs the statements it builds over
/// this connection. It no longer holds the database key: `db_key_export` is
/// gone, so no command returns it, and `db_key_save` writes the key file inside
/// Rust, which keeps the key from crossing IPC at all (docs/RELEASE.md,
/// "Renderer trust boundary").
/// What it buys is that a bug in the TypeSQL layer — which builds some
/// statements by interpolating a validated identifier — cannot escalate beyond
/// the app's own vocabulary: no schema destruction (`DROP`, `ALTER`), no file
/// escape (`ATTACH`, `VACUUM INTO`), no change to how the file is encrypted or
/// synced (`PRAGMA key/rekey`, `journal_mode`, `synchronous`, `cipher_*`).
/// A wrong `DELETE` is still a wrong `DELETE` — deleting records *is* the
/// vocabulary — but it cannot become a wrong `DROP TABLE`.
///
/// That is now a property of the check rather than an aspiration: a statement is
/// allowed only if its leading keyword is SELECT/INSERT/UPDATE/DELETE/WITH or it
/// is one of [`ALLOWED_PRAGMAS`], so everything above is refused by not being on
/// the list, not by being remembered (audit A5).
///
/// Fails closed on the unknown: an empty or unreadable statement, and a `PRAGMA`
/// whose name the scanner cannot parse, are refused rather than allowed.
fn reject_dangerous_statement(sql: &str) -> Result<(), String> {
    let keywords = leading_keywords(sql, 1);
    let first = keywords.first().map(String::as_str).unwrap_or("");

    if TXN_CONTROL.contains(&first) {
        return Err(format!(
            "transaction-control statements are not allowed here: {first}"
        ));
    }
    // ATTACH/DETACH read and write SQLite files outside this database: after an
    // ATTACH, `CREATE TABLE other.t` creates or overwrites a file anywhere the
    // process can write, and `SELECT * FROM other.t` reads any of them.
    if first == "ATTACH" || first == "DETACH" {
        return Err(format!(
            "{first} is not allowed: it reaches outside this database file"
        ));
    }
    // `PRAGMA key` replaces the key for the connection and `PRAGMA rekey`
    // re-encrypts the whole file. Either one leaves the database encrypted
    // under a key that never reaches the credential store: total data loss.
    //
    // **An unidentifiable pragma is refused rather than allowed** (review P3-2).
    // This used to read `unwrap_or_default()`, so a `PRAGMA` whose name the
    // scanner could not parse became the empty string, matched neither KEY nor
    // REKEY, and sailed through — a fail-*open* default on the one guard whose
    // failure destroys data. That exact case shipped once: `pragma_name_of`
    // accepted SQLite's `"…"` quoting but not its `` `…` `` or `[…]` forms, so
    // `PRAGMA [rekey]` scanned as empty and was allowed, while SQLite executed
    // it. The three quoting forms are now handled, and anything still
    // unparseable is refused: a spelling this scanner has never seen must not
    // be the spelling that gets through.
    if first == "PRAGMA" {
        let (name, args) = pragma_name_of(sql)
            .ok_or_else(|| "PRAGMA could not be identified and is not allowed here".to_string())?;
        if name == "KEY" || name == "REKEY" {
            return Err(
                "PRAGMA key/rekey is not allowed: it would leave the database \
                 encrypted under a key that is not in the credential store"
                    .to_string(),
            );
        }
        if !ALLOWED_PRAGMAS.contains(&name.as_str()) {
            return Err(format!(
                "PRAGMA {name} is not allowed here: only foreign_keys, \
                 foreign_key_check and user_version may be named by the renderer"
            ));
        }
        // `user_version` is a fact about the file, not a knob. Writing it makes
        // the stored version disagree with the tables underneath, and the next
        // launch re-runs (or skips) migrations on that lie — the migration
        // runner is the only writer, over the raw connection.
        // Any argument at all is a write: SQLite's grammar lets a comment sit
        // between the name and `=`, so `user_version/*x*/=98` and
        // `user_version--x\n=99` passed the old first-character check. A read
        // is the bare pragma and has no argument.
        if name == "USER_VERSION" && !args.trim().is_empty() {
            return Err(
                "PRAGMA user_version is read-only here: the migration runner owns it".to_string(),
            );
        }
        return Ok(());
    }
    if first.is_empty() {
        return Err("this statement could not be identified and is not allowed here".to_string());
    }
    if !ALLOWED_KEYWORDS.contains(&first) {
        return Err(format!(
            "{first} statements are not allowed here: only SELECT, INSERT, UPDATE, \
             DELETE, WITH and the three allowed pragmas reach this database"
        ));
    }
    Ok(())
}

/// Run a query and return rows as JSON objects keyed by column name.
pub fn query_rows(
    conn: &Connection,
    sql: &str,
    params: &[JsonValue],
) -> Result<Vec<JsonObj>, String> {
    // Reads get the same guard as writes. Without it
    // `db_query("COMMIT")` committed an open manual transaction while
    // `txn_open` stayed true, and `db_query("BEGIN")` opened a transaction
    // the flag did not know about — after which every `db_batch` failed with
    // "cannot start a transaction within a transaction" for the life of the
    // process.
    reject_dangerous_statement(sql)?;
    let params = json_params(params)?;
    // `prepare_cached`: the repository runs the same few dozen statements over
    // and over, and compiling one is not free (SQLite parses, plans, and
    // SQLCipher walks it). A cached statement is re-planned automatically if
    // the schema changes under it.
    let mut stmt = conn
        .prepare_cached(sql)
        .map_err(|e| format!("prepare failed: {e}"))?;
    // D3: the allowlist above admits INSERT, UPDATE, DELETE and WITH, and this
    // read path takes no lifecycle ticket — so `WITH … DELETE` sent here wrote
    // without admitting through the barrier: it could land inside an import's
    // exclusion window, or while a reset drained writers. The keyword list
    // cannot separate reads from writes (`WITH` is both) and it must keep
    // serving `execute`, whose whole vocabulary is the writers, so ask SQLite
    // what the compiled statement actually does: `sqlite3_stmt_readonly` is
    // false for anything that changes the database, which closes every
    // spelling of a write rather than the ones we thought to enumerate.
    if !stmt.readonly() {
        return Err(
            "db_query is the read path: send writes through db_execute or \
                    db_batch, which admit through the lifecycle barrier"
                .to_string(),
        );
    }
    // Collected before `query`: the rows borrow `stmt` mutably from here on.
    let columns: Vec<String> = stmt.column_names().map(String::from).collect();
    let mut rows = stmt
        .query(rusqlite::params_from_iter(params.iter()))
        .map_err(|e| format!("query failed: {e}"))?;
    let mut out = Vec::new();
    let mut bytes = 0usize;
    while let Some(row) = rows.next().map_err(|e| format!("row fetch failed: {e}"))? {
        let mut obj = JsonObj::new();
        for (idx, col) in columns.iter().enumerate() {
            let value: SqlValue = row
                .get(idx)
                .map_err(|e| format!("column {col} read failed: {e}"))?;
            let value = sql_to_json(value);
            bytes += json_entry_size(col, &value);
            obj.insert(col.clone(), value);
        }
        bytes += 2;
        out.push(obj);
        if let Some(refusal) = query_limit_error(out.len(), bytes) {
            return Err(refusal);
        }
    }
    Ok(out)
}

/// The read ceiling as one rule, so the boundary has one place to test.
fn query_limit_error(rows: usize, bytes: usize) -> Option<String> {
    if rows > MAX_QUERY_ROWS {
        return Some(format!(
            "this query returns more than {MAX_QUERY_ROWS} rows; add a LIMIT or a narrower filter"
        ));
    }
    if bytes > MAX_QUERY_BYTES {
        return Some(format!(
            "this query returns more than {MAX_QUERY_BYTES} bytes of rows; add a LIMIT or a narrower filter"
        ));
    }
    None
}

/// Run a single write statement **without** the statement guard.
///
/// Only `batch` (which pre-validates the whole list before opening the
/// transaction) and tests may use this; every other caller goes through
/// [`execute`], which is the guarded public entry point (the guard
/// must never be silently skipped by a change to `execute` — `batch` is
/// the one place that deliberately runs it up front instead).
fn execute_inner(
    conn: &Connection,
    sql: &str,
    params: &[JsonValue],
) -> Result<ExecuteOutcome, String> {
    let params = json_params(params)?;
    let mut stmt = conn
        .prepare_cached(sql)
        .map_err(|e| format!("prepare failed: {e}"))?;
    let rows_affected = stmt
        .execute(rusqlite::params_from_iter(params.iter()))
        .map_err(|e| format!("execute failed: {e}"))?;
    Ok(ExecuteOutcome {
        rows_affected: rows_affected as u64,
        last_insert_rowid: conn.last_insert_rowid(),
    })
}

/// Run a single write statement (guarded); returns affected-row count +
/// rowid. The public API — the statement guard lives here.
pub fn execute(
    conn: &Connection,
    sql: &str,
    params: &[JsonValue],
) -> Result<ExecuteOutcome, String> {
    reject_dangerous_statement(sql)?;
    execute_inner(conn, sql, params)
}

/// Undo the transaction `batch` opened, and report honestly.
///
/// A failed ROLLBACK used to be discarded with `let _`, which left the
/// connection *inside* a transaction while `txn_open` stayed false. Every
/// later `db_batch` then failed at BEGIN and every `db_execute` failed with
/// "cannot start a transaction within a transaction" — a permanent wedge with
/// no message explaining it and no path out but a restart. The
/// error text asserted a rollback that may not have happened, so the caller
/// could not even tell this case from an ordinary statement failure.
fn rollback_after_failure(conn: &Connection, what: &str) -> String {
    match conn.execute_batch("ROLLBACK") {
        Ok(()) => format!("batch {what} failed and was rolled back"),
        Err(rollback_err) => format!(
            "batch {what} failed AND the rollback failed ({rollback_err}); \
             the connection is left mid-transaction and every later write will \
             fail until Purple Memo is restarted"
        ),
    }
}

/// Run several writes as a single transaction — all-or-nothing
pub fn batch(conn: &Connection, statements: &[BatchStatement]) -> Result<(), String> {
    if let Some(refusal) = batch_limit_error(statements.len()) {
        return Err(refusal);
    }
    for (idx, stmt) in statements.iter().enumerate() {
        reject_dangerous_statement(&stmt.sql)
            .map_err(|e| format!("batch statement {idx} rejected: {e}"))?;
    }
    conn.execute_batch("BEGIN")
        .map_err(|e| format!("batch begin failed: {e}"))?;
    for (idx, stmt) in statements.iter().enumerate() {
        // `execute_inner`, not `execute`: the guard already ran above, over
        // the whole list, before BEGIN — running it again per statement would
        // duplicate the check and obscure which guard is load-bearing.
        if let Err(e) = execute_inner(conn, &stmt.sql, &stmt.params) {
            return Err(format!(
                "{rollback_note}: {e}",
                rollback_note = rollback_after_failure(conn, &format!("statement {idx}"))
            ));
        }
    }
    if let Err(e) = conn.execute_batch("COMMIT") {
        return Err(format!(
            "{rollback_note}: {e}",
            rollback_note = rollback_after_failure(conn, "commit")
        ));
    }
    Ok(())
}

/// The batch ceiling as one rule; `None` means the batch may run.
fn batch_limit_error(count: usize) -> Option<String> {
    (count > MAX_BATCH_STATEMENTS).then(|| {
        format!("a batch holds at most {MAX_BATCH_STATEMENTS} statements; this one has {count}")
    })
}

/// Start a manual transaction (short critical sections only — never held across UI awaits).
pub fn begin_tx(conn: &Connection) -> Result<(), String> {
    conn.execute_batch("BEGIN")
        .map_err(|e| format!("begin failed: {e}"))
}

/// Commit the manual transaction.
pub fn commit_tx(conn: &Connection) -> Result<(), String> {
    conn.execute_batch("COMMIT")
        .map_err(|e| format!("commit failed: {e}"))
}

/// Roll back the manual transaction.
pub fn rollback_tx(conn: &Connection) -> Result<(), String> {
    conn.execute_batch("ROLLBACK")
        .map_err(|e| format!("rollback failed: {e}"))
}

// ---------------------------------------------------------------------------
// Tests — run with `cargo test` (P1 gate)
// ---------------------------------------------------------------------------

// The suite lives in `db/tests.rs` (review #32): this file is the code.
#[cfg(test)]
mod tests;

#[cfg(test)]
mod factory_reset_seam_tests {
    use super::{close_connection_for_reset, db_file_paths, AppState, DB_FILE_NAME};
    use std::path::PathBuf;
    use std::sync::atomic::AtomicBool;
    use std::sync::Mutex;

    /// Self-cleaning temp dir (the `mod tests` helper is private to it).
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir()
                .join(format!("purple-memo-p9-db-{tag}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("create temp dir");
            Self(dir)
        }

        fn db_path(&self) -> PathBuf {
            self.0.join(DB_FILE_NAME)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// Pins the three file names factory reset removes as one component. A
    /// renamed sidecar that this list did not follow would survive a "reset
    /// complete" as leftover user data.
    #[test]
    fn db_file_paths_names_the_database_and_both_sidecars() {
        let paths = db_file_paths(std::path::Path::new("/data"));
        let names: Vec<String> = paths
            .iter()
            .map(|p| {
                p.file_name()
                    .expect("file name")
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        assert_eq!(
            names,
            vec![
                DB_FILE_NAME.to_string(),
                format!("{DB_FILE_NAME}-wal"),
                format!("{DB_FILE_NAME}-shm"),
            ]
        );
    }

    /// The whole point : after `close_connection_for_reset`
    /// the app holds no open handle over the database, so the files can be
    /// deleted safely and every later DB command fails closed. Files are NOT
    /// removed here — deletion belongs to the reset engine. Closing twice is
    /// a no-op, because a partial reset must be safe to re-run.
    #[test]
    fn closing_the_connection_for_reset_takes_the_handle_without_touching_files() {
        let dir = TempDir::new("reset-close");
        let key = super::mint_key_hex().expect("mint key");
        let conn = super::open_encrypted_db(&dir.db_path(), &key).expect("open");
        super::init_schema(&conn).expect("schema");
        let state = AppState {
            conn: Mutex::new(Some(conn)),
            txn_open: AtomicBool::new(false),
            reset_terminal: AtomicBool::new(false),
            data_dir: dir.0.clone(),
        };

        close_connection_for_reset(&state).expect("close");
        assert!(
            state.conn.lock().expect("lock").is_none(),
            "the managed connection must be gone after the reset closes it"
        );
        assert!(
            dir.db_path().exists(),
            "closing removes no files — that is the reset engine's job"
        );

        close_connection_for_reset(&state).expect("a re-run must find it already closed");
    }

    /// A manual transaction left open must not survive into the checkpoint
    /// (it would make the checkpoint fail, and its rows are discarded by the
    /// reset anyway). The flag is cleared with it.
    #[test]
    fn closing_the_connection_rolls_back_an_open_manual_transaction() {
        let dir = TempDir::new("reset-close-txn");
        let key = super::mint_key_hex().expect("mint key");
        let conn = super::open_encrypted_db(&dir.db_path(), &key).expect("open");
        super::init_schema(&conn).expect("schema");
        let state = AppState {
            conn: Mutex::new(Some(conn)),
            txn_open: AtomicBool::new(true),
            reset_terminal: AtomicBool::new(false),
            data_dir: dir.0.clone(),
        };
        // Open a real manual transaction behind the flag's back, exactly like
        // a UI that ignored the "never across awaits" rule.
        state
            .conn
            .lock()
            .expect("lock")
            .as_ref()
            .expect("connection")
            .execute_batch("BEGIN;")
            .expect("begin");

        close_connection_for_reset(&state).expect("close");
        assert!(
            !state.txn_open.load(super::Ordering::SeqCst),
            "the flag must be cleared"
        );
        assert!(state.conn.lock().expect("lock").is_none());
    }
}

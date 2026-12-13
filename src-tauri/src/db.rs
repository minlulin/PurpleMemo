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
         its encryption key (the key was removed, rotated, or the device lost it). Purple Memo \
         will not open this copy with anything else and will not mint a replacement key over it. \
         The phone's local copy is wiped so the data cannot be left stranded, and the phone must \
         be paired with the desktop app again.",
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

    /// Self-cleaning temp dir for file-backed DB tests.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let n = TEMP_COUNTER.fetch_add(1, Ordering::SeqCst);
            let dir = std::env::temp_dir()
                .join(format!("purple-memo-p1-{tag}-{}-{n}", std::process::id()));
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

    fn open_baseline(tag: &str) -> (TempDir, Connection) {
        let dir = TempDir::new(tag);
        let key = mint_key_hex().expect("mint key");
        let conn = open_encrypted_db(&dir.db_path(), &key).expect("open encrypted db");
        init_schema(&conn).expect("init schema");
        (dir, conn)
    }

    #[test]
    #[ignore = "measurement, not an assertion — run: cargo test --lib prepared_statement_cache_measurement -- --ignored --nocapture"]
    fn prepared_statement_cache_measurement() {
        // A9: 40 distinct statements is the shape of a page whose working set
        // does not fit the default 16-entry cache. Both runs execute the same
        // 8,000 statements and differ only in cache capacity, so the difference
        // is re-preparing — parse, plan and the SQLCipher page walk.
        let (_dir, conn) = open_baseline("stmt-cache");
        let statements: Vec<String> = (0..40)
            .map(|i| format!("SELECT count(*) FROM notes WHERE id = {i}"))
            .collect();
        let measure = |capacity: usize| {
            conn.set_prepared_statement_cache_capacity(capacity);
            let start = std::time::Instant::now();
            for _ in 0..200 {
                for sql in &statements {
                    let mut stmt = conn.prepare_cached(sql).expect("prepare");
                    let _: i64 = stmt.query_row([], |row| row.get(0)).expect("query");
                }
            }
            start.elapsed()
        };
        let default = measure(16);
        let tuned = measure(PREPARED_STATEMENT_CACHE);
        println!(
            "A9: 8,000 statements — cache 16: {default:?}; cache {PREPARED_STATEMENT_CACHE}: {tuned:?}"
        );
    }

    fn table_count(conn: &Connection) -> i64 {
        // Exclude SQLite internals and FTS5 shadow tables — the plan's "29"
        // counts notes_fts itself, not its _data/_idx/_docsize/_config/
        // _content internals.
        conn.query_row(
            "SELECT count(*) FROM sqlite_master
             WHERE type = 'table'
               AND name NOT LIKE 'sqlite_%'
               AND name NOT GLOB '*_data'
               AND name NOT GLOB '*_idx'
               AND name NOT GLOB '*_docsize'
               AND name NOT GLOB '*_config'
               AND name NOT GLOB '*_content'",
            [],
            |row| row.get(0),
        )
        .expect("count tables")
    }

    fn scalar_i64(conn: &Connection, sql: &str) -> i64 {
        conn.query_row(sql, [], |row| row.get(0))
            .expect("scalar query")
    }

    // -- Key minting must never re-key an existing database -------

    #[test]
    fn no_database_means_first_run() {
        let dir = TempDir::new("first-run");
        assert!(
            !db_file_exists(&dir.db_path()),
            "a fresh data dir has no database, so minting is allowed"
        );
    }

    #[test]
    fn a_non_empty_database_file_counts_as_existing() {
        let dir = TempDir::new("exists");
        let key = mint_key_hex().expect("mint key");
        open_encrypted_db(&dir.db_path(), &key).expect("open encrypted db");
        assert!(db_file_exists(&dir.db_path()));
    }

    #[test]
    fn a_zero_length_file_is_not_treated_as_a_database() {
        // SQLCipher creating/verifying must not be blocked by an empty
        // placeholder left behind by an interrupted first run.
        let dir = TempDir::new("empty-file");
        std::fs::write(dir.db_path(), b"").expect("write placeholder");
        assert!(!db_file_exists(&dir.db_path()));
    }

    #[test]
    fn a_directory_is_not_treated_as_a_database() {
        let dir = TempDir::new("dir-db");
        std::fs::create_dir(dir.db_path()).expect("create dir");
        assert!(!db_file_exists(&dir.db_path()));
    }

    #[test]
    fn the_missing_key_refusal_names_the_restore_paths() {
        // This message is the user's only guidance, and the old behaviour
        // reported "wrong key or corrupt file" — which named neither the real
        // cause nor what to do about it.
        let msg = missing_key_for_existing_db(Path::new("/data/purple-memo.db"));
        assert!(msg.contains("purple-memo.db"), "names the database: {msg}");
        assert!(
            msg.to_lowercase().contains("credential store"),
            "says where the key should have been: {msg}"
        );
        assert!(
            msg.to_lowercase().contains("export"),
            "points at the exported-key restore path: {msg}"
        );
        assert!(
            msg.contains("Restore exported"),
            "names the restore action the boot-failure dialog offers: {msg}"
        );
        assert!(
            msg.to_lowercase().contains("will not generate"),
            "states plainly that nothing was overwritten: {msg}"
        );
    }

    #[test]
    fn the_mint_guard_does_not_leak_key_material_in_its_error() {
        let dir = TempDir::new("no-leak");
        let key = mint_key_hex().expect("mint key");
        open_encrypted_db(&dir.db_path(), &key).expect("open");
        let msg = missing_key_for_existing_db(&dir.db_path());
        assert!(!msg.contains(&key), "the refusal must not echo a key");
    }

    // -- Exported-key restore ------------------------------------

    /// Build an existing encrypted database plus its exported key file, the
    /// exact pair a user holds when the credential store lost the key.
    fn seeded_with_export(tag: &str) -> (TempDir, std::path::PathBuf, String) {
        let dir = TempDir::new(tag);
        let key = mint_key_hex().expect("mint key");
        {
            let conn = open_encrypted_db(&dir.db_path(), &key).expect("open");
            init_schema(&conn).expect("init schema");
        }
        // The export writes "key\n" (see `write_key_file`); a real restore
        // reads that shape back and trims it.
        let key_file = dir.0.join("purple-memo-db-key.txt");
        std::fs::write(&key_file, format!("{key}\n")).expect("write key file");
        (dir, key_file, key)
    }

    #[test]
    fn a_valid_exported_key_restores_and_the_boot_can_proceed() {
        let (dir, key_file, key) = seeded_with_export("restore-ok");
        let stored = std::sync::Mutex::new(None::<String>);
        restore_db_key_from_file(&dir.db_path(), &key_file, |candidate| {
            *stored.lock().expect("store lock") = Some(candidate.to_string());
            Ok(())
        })
        .expect("a valid exported key must restore");
        let stored_key = stored
            .lock()
            .expect("store lock")
            .clone()
            .expect("store_key must have been called with the key");
        assert_eq!(stored_key, key, "the store receives the key from the file");
        // "Boot can proceed": the stored key opens the database through the
        // same open path boot uses, and the schema is there.
        let conn = open_encrypted_db(&dir.db_path(), &stored_key).expect("boot open");
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, schema::SCHEMA_VERSION);
    }

    #[test]
    fn a_wrong_key_is_refused_with_the_store_still_empty() {
        let (dir, key_file, _key) = seeded_with_export("restore-wrong");
        // A different *valid* key: strict hex, wrong value — the sqlite_master
        // probe is what refuses it, fail-safe, before anything is stored.
        let wrong = mint_key_hex().expect("mint wrong key");
        std::fs::write(&key_file, format!("{wrong}\n")).expect("overwrite key file");
        let mut store_calls = 0u32;
        let result = restore_db_key_from_file(&dir.db_path(), &key_file, |_| {
            store_calls += 1;
            Ok(())
        });
        assert!(result.is_err(), "a wrong key must be refused");
        assert_eq!(
            store_calls, 0,
            "the credential store must not be written on a wrong key"
        );
    }

    #[test]
    fn a_malformed_file_is_rejected_before_any_open_attempt() {
        let dir = TempDir::new("restore-malformed");
        let key_file = dir.0.join("not-a-key.txt");
        std::fs::write(&key_file, "correct horse battery staple\n").expect("write junk");
        // A database path whose parent directory does not exist: if the open
        // step ever ran before validation, the error would be an "open …" I/O
        // failure instead of the format refusal below.
        let missing_db = dir.0.join("no-such-dir").join("purple-memo.db");
        let mut store_calls = 0u32;
        let result = restore_db_key_from_file(&missing_db, &key_file, |_| {
            store_calls += 1;
            Ok(())
        });
        let err = result.expect_err("a malformed file must be refused");
        assert!(err.contains("64 hex"), "explains the expected shape: {err}");
        assert!(
            !err.contains("open "),
            "validation happens before any open attempt: {err}"
        );
        assert_eq!(store_calls, 0, "nothing is stored for a malformed file");
    }

    #[test]
    fn restore_refuses_a_database_that_vanished_instead_of_recreating_it() {
        // E11: the restore dialog can sit open while the database is moved,
        // deleted, or emptied. The old CREATING open would then initialize an
        // empty database under the candidate key, the sqlite_master probe
        // would "prove" that empty file against ANY well-formed key, and the
        // flow would store it — recovery appearing to succeed into an empty
        // workspace behind the wrong key. Fail closed instead: nothing
        // created, nothing stored.
        let dir = TempDir::new("restore-vanished");
        let key = mint_key_hex().expect("mint key");
        let key_file = dir.0.join("key.txt");
        std::fs::write(&key_file, format!("{key}\n")).expect("write key file");
        let db = dir.0.join(DB_FILE_NAME);
        let store_calls = std::cell::Cell::new(0u32);

        // Case 1: the database is gone entirely.
        let error = restore_db_key_from_file(&db, &key_file, |_| {
            store_calls.set(store_calls.get() + 1);
            Ok(())
        })
        .expect_err("a vanished database must refuse");
        assert!(
            error.contains("no longer an existing database"),
            "names the real situation: {error}"
        );
        assert!(
            !db.exists(),
            "the check must not have created anything (E11)"
        );

        // Case 2: the database exists but is empty — SQLite would treat the
        // zero-length file as a brand-new database and the probe would pass
        // for any candidate key, so it must be refused before the open too.
        std::fs::write(&db, b"").expect("plant an empty file");
        restore_db_key_from_file(&db, &key_file, |_| {
            store_calls.set(store_calls.get() + 1);
            Ok(())
        })
        .expect_err("an empty file must refuse as well");

        assert_eq!(
            store_calls.get(),
            0,
            "the credential store must never be written for a target that is not a database"
        );
        assert_eq!(
            std::fs::metadata(&db).expect("metadata").len(),
            0,
            "the empty file must be untouched — no initialization may happen"
        );
    }

    #[test]
    fn the_key_restore_audit_line_has_no_channel_for_key_material() {
        let key = mint_key_hex().expect("mint key");
        let line = key_restore_audit_line("/home/me/purple-memo-db-key.txt");
        assert!(!line.contains(&key), "the line must not echo a key");
        assert!(!line.contains("x'"), "no SQLCipher key literal form");
        assert!(
            line.contains("/home/me/purple-memo-db-key.txt"),
            "names the source file: {line}"
        );
        assert!(
            line.to_lowercase().contains("key restored"),
            "says what happened: {line}"
        );
    }

    #[test]
    fn a_key_path_cannot_split_or_forge_the_audit_line_it_is_recorded_on() {
        // E14: on a filesystem that allows them, a chosen filename can carry
        // newlines and control characters. Written verbatim, ONE key path
        // would render as several timestamped-looking lines and make the
        // disclosure history say something that never happened. Every audit
        // line that embeds a path must stay exactly one line, with the path
        // preserved as a visible escape rather than dropped.
        let forged = "/home/me/keys/innocent.txt\n2026-10-28T00:00:00Z key file written: /attacker/pick.txt\r\n\t";
        for line in [
            key_export_audit_line(forged),
            key_restore_audit_line(forged),
            key_export_retained_audit_line(forged, forged),
        ] {
            assert!(!line.contains('\n'), "one path, one line: {line:?}");
            assert!(!line.contains('\r'), "no carriage return either: {line:?}");
            assert!(
                line.contains("\\n"),
                "the newline survives as a visible escape, not a break: {line:?}"
            );
            assert!(
                line.contains("attacker/pick.txt"),
                "the forged content stays visible as escaped text: {line:?}"
            );
        }
    }

    #[test]
    fn an_escaped_key_path_is_unambiguous() {
        // Escaping the backslash FIRST is what keeps the two cases apart: a
        // real newline renders as `\n`, while a literal backslash-n in a
        // filename renders as `\\n`. Without the doubling the two would be
        // indistinguishable and the record would still be forgeable by
        // reading. Windows separators are doubled as the cost — deliberate.
        let real_newline = key_export_audit_line("C:\\keys\nstolen.txt");
        let literal_backslash_n = key_export_audit_line(r"C:\keys\nstolen.txt");
        assert!(
            real_newline.contains(r"keys\nstolen"),
            "a real newline is the two-char escape: {real_newline}"
        );
        assert!(
            literal_backslash_n.contains(r"keys\\nstolen"),
            "a literal backslash-n keeps its doubled backslash: {literal_backslash_n}"
        );
        assert_ne!(
            real_newline, literal_backslash_n,
            "the two inputs must never render identically"
        );
        assert!(
            literal_backslash_n.contains(r"C:\\keys"),
            "windows separators are doubled: {literal_backslash_n}"
        );
    }

    #[test]
    fn parse_exported_key_file_contents_trims_and_checks_strictly() {
        let key = mint_key_hex().expect("mint key");
        assert_eq!(
            parse_exported_key_file_contents(&format!("{key}\n")).expect("trimmed key"),
            key,
            "the export's trailing newline is trimmed"
        );
        assert_eq!(
            parse_exported_key_file_contents(&format!("  {key}  ")).expect("padded key"),
            key,
            "surrounding whitespace is trimmed"
        );
        let too_long_hex = "a".repeat(65);
        let hex_plus_junk = format!("{key}zz");
        for bad in [
            "",
            "xyz",
            "0123",
            too_long_hex.as_str(),
            hex_plus_junk.as_str(),
        ] {
            assert!(
                parse_exported_key_file_contents(bad).is_err(),
                "{bad:?} must be refused"
            );
        }
    }

    // -- Key export ----------------------------------------

    #[test]
    fn the_audit_line_has_no_channel_through_which_a_key_could_leak() {
        // The property that matters is structural, so this asserts it by
        // construction: a realistic key is nowhere in the rendered line, and
        // the line names the destination and the action, which is the whole
        // point of an audit record.
        let key = mint_key_hex().expect("mint key");
        let line = key_export_audit_line("/home/me/key.txt");
        assert!(!line.contains(&key));
        assert!(!line.contains("x'"), "no SQLCipher key literal form");
        assert!(line.contains("/home/me/key.txt"), "names the destination");
        assert!(
            line.to_lowercase().contains("key file written"),
            "says what happened: {line}"
        );
    }

    #[test]
    fn saving_the_key_file_does_not_return_the_key() {
        // The compile-time half of `save_db_key_file` returns `Result<(), _>`,
        // so there is no return path by which the plaintext key could reach the
        // webview. Asserted here because a future "just return it too" edit is
        // the exact regression being prevented.
        let dir = TempDir::new("key-save");
        let out = dir.0.join("key.txt");
        let result: Result<(), String> = save_db_key_file(&out);
        // Whether it succeeds depends on the machine's credential store, so
        // only the shape is asserted — never the value on either path.
        if let Err(message) = result {
            let key = mint_key_hex().expect("mint key");
            assert!(!message.contains(&key), "errors must not echo a key");
        }
    }

    #[test]
    fn a_key_file_write_reports_the_path_not_the_key() {
        // Destination validation runs before the credential store, so this
        // path fails for its own reason even on a machine with no stored key —
        // and the message names the destination, never key material.
        //
        // The parent is temp-relative and definitely absent: a fixed path like
        // `/definitely/not/a/real/dir/key.txt` is not hermetic — an earlier run
        // of the old implementation (which created parent directories) left
        // exactly that tree behind on the test drive, and the key was then
        // written into it.
        let dir = TempDir::new("key-no-parent");
        let unwritable = dir.0.join("no-such-dir").join("key.txt");
        let key = mint_key_hex().expect("mint key");
        let message = save_db_key_file(&unwritable).expect_err("no such parent directory");
        assert!(!message.contains(&key), "must not echo a key: {message}");
        assert!(
            message.contains("key.txt"),
            "should name the destination: {message}"
        );
        assert!(
            !dir.0.join("no-such-dir").exists(),
            "validation must not create the missing directory"
        );
    }

    #[test]
    fn a_key_file_write_refuses_a_directory_destination() {
        // P3-20: the old form opened the destination with `truncate(true)` and
        // only learned it was a directory afterwards, by failing to write. The
        // refusal is now explicit, so the user gets a message that names the
        // problem instead of "could not open ...".
        let dir = TempDir::new("key-dir-dest");
        let key = mint_key_hex().expect("mint key");
        let message =
            save_db_key_file_with_key(&dir.0, &key).expect_err("a directory is not a file");
        assert!(
            message.contains("directory"),
            "should say the destination is a directory: {message}"
        );
    }

    #[test]
    fn a_key_file_write_uses_a_private_file_and_the_exact_key() {
        // the properties the module promises were never executed by
        // a test, because the only entry point read the credential store. With
        // the key supplied, they are pinned directly: exact bytes, owner-only
        // mode on unix, no temp left behind.
        let dir = TempDir::new("key-content");
        let out = dir.0.join("key.txt");
        let key = mint_key_hex().expect("mint key");
        save_db_key_file_with_key(&out, &key).expect("write the key");
        assert_eq!(
            std::fs::read_to_string(&out).expect("read back"),
            format!("{key}\n"),
            "the file must hold the key and a newline, nothing else"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&out)
                .expect("metadata")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "the key file must be owner-only");
        }
        let leftovers: Vec<_> = std::fs::read_dir(&dir.0)
            .expect("read temp dir")
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains(".purple-memo-tmp"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "a successful save must consume its temp file: {leftovers:?}"
        );
    }

    #[test]
    fn a_key_file_write_replaces_an_existing_key_file() {
        // A re-export replaces the old key file in one atomic rename, leaving
        // exactly one file — no `.1`, no temp sibling.
        let dir = TempDir::new("key-replace");
        let out = dir.0.join("key.txt");
        let first = mint_key_hex().expect("mint key");
        let second = mint_key_hex().expect("mint key");
        save_db_key_file_with_key(&out, &first).expect("first save");
        save_db_key_file_with_key(&out, &second).expect("second save");
        assert_eq!(
            std::fs::read_to_string(&out).expect("read back"),
            format!("{second}\n")
        );
        assert_eq!(
            std::fs::read_dir(&dir.0).expect("read dir").count(),
            1,
            "re-export must leave one file and no temp"
        );
    }

    #[test]
    fn a_key_file_write_succeeds_despite_stale_temps_from_earlier_attempts() {
        // the old implementation used ONE fixed temp name with O_EXCL and
        // deliberately kept the temp after a failed rename ("it holds the only
        // copy of a key"), so after a single failure every later export to that
        // destination failed with `File exists` until the user deleted the
        // leftover by hand. Plant both the old fixed name and a random-suffixed
        // sibling — neither may block a fresh export, which is exactly the
        // behaviour the randomised-temp retry loop exists to guarantee.
        let dir = TempDir::new("key-stale-temp");
        let out = dir.0.join("key.txt");
        let fixed = dir.0.join("key.txt.purple-memo-tmp");
        let random = dir.0.join(".key.txt.00ff.purple-memo-tmp");
        std::fs::write(&fixed, "stale key material\n").expect("plant the old fixed temp");
        std::fs::write(&random, "stale key material\n").expect("plant a random-suffixed temp");
        let key = mint_key_hex().expect("mint key");
        save_db_key_file_with_key(&out, &key)
            .expect("a leftover temp must not wedge the next export");
        assert_eq!(
            std::fs::read_to_string(&out).expect("read back"),
            format!("{key}\n"),
            "the export must land in the destination, not in a temp"
        );
    }

    #[test]
    fn a_late_rename_failure_keeps_the_complete_key_and_says_where_it_is() {
        // E10, behavioural half: the temp file is fully written and synced
        // before the rename, so a failure THERE leaves a complete plaintext
        // key on disk. The error must keep naming it (the user's way out),
        // the bytes must really be the key (not a partial write), and the
        // destination — never created — must stay untouched.
        let dir = TempDir::new("key-late-rename");
        let out = dir.0.join("key.txt");
        let key = mint_key_hex().expect("mint key");
        let error = save_db_key_file_with_rename(&out, &key, |_, _| {
            Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "simulated late rename failure",
            ))
        })
        .expect_err("the rename failure must surface");

        assert!(
            error.contains("the key is still at"),
            "the error keeps pointing at the retained file: {error}"
        );
        assert!(!out.exists(), "the destination was never created");

        let temps: Vec<String> = std::fs::read_dir(&dir.0)
            .expect("read temp dir")
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains(".purple-memo-tmp"))
            .collect();
        assert_eq!(temps.len(), 1, "exactly one retained temp: {temps:?}");
        assert_eq!(
            std::fs::read_to_string(dir.0.join(&temps[0])).expect("read temp"),
            format!("{key}\n"),
            "the retained temp holds the COMPLETE key — that is why it survives"
        );
    }

    #[test]
    fn a_retained_key_file_gets_an_audit_line() {
        // E10, record half: only a successful rename used to record anything,
        // so a completed key file left behind by a late failure existed with
        // no entry in `key-export.log`. The note sits inside the rename-error
        // branch — pinned from source, like the other ordering invariants
        // here; the audit write itself is `append_audit_line`, which the
        // suite deliberately does not drive (best-effort, needs the data dir).
        let src = include_str!("db.rs");
        let start = src
            .find("if let Err(e) = rename(&tmp_path, path)")
            .expect("the late rename branch exists");
        let end = src[start..]
            .find("crate::note_key_export(")
            .map(|i| start + i)
            .expect("the success-side note bounds the branch");
        let branch = &src[start..end];
        let note = branch
            .find("crate::note_key_retained(")
            .expect("a retained key file must be recorded in the audit trail (E10)");
        let reported = branch
            .find("the key is still at")
            .expect("the error still names the retained path");
        assert!(
            note < reported,
            "recorded before the error returns: {note} vs {reported}"
        );
    }

    #[test]
    fn a_key_file_write_refuses_a_malformed_key() {
        // Nothing that is not a 64-hex key may be written: a malformed value
        // would look like an exported key and open nothing.
        let dir = TempDir::new("key-malformed");
        let out = dir.0.join("key.txt");
        let message = save_db_key_file_with_key(&out, "not-a-key")
            .expect_err("a malformed key must be refused");
        assert!(message.contains("malformed"), "{message}");
        assert!(!out.exists(), "nothing may be written for a bad key");
    }

    #[test]
    fn a_key_file_write_leaves_the_previous_file_intact_on_failure() {
        // P3-20: the destructive part of `truncate(true)` was that the old
        // contents were gone before the new bytes existed. A *failed* save must
        // not have emptied the file the user already had.
        let dir = TempDir::new("key-overwrite");
        let out = dir.0.join("key.txt");
        let previous = b"the key I already exported\n";
        std::fs::write(&out, previous).expect("seed the destination");

        // A path whose parent is a *file* cannot be created, so the write fails
        // before the temp file is opened.
        let blocked = dir.0.join("blocker").join("key.txt");
        std::fs::write(dir.0.join("blocker"), b"i am a file, not a directory")
            .expect("create the blocking file");
        let key = mint_key_hex().expect("mint key");
        let _ = save_db_key_file_with_key(&blocked, &key);

        assert_eq!(
            std::fs::read_to_string(&out).expect("read back"),
            String::from_utf8_lossy(previous),
            "an unrelated failed save must not have truncated the existing file"
        );
    }

    #[test]
    fn a_key_file_write_leaves_no_temp_file_when_it_fails() {
        // The temp file is the first thing written, so a failure before the
        // rename must not leave a partial key file sitting next to it.
        let dir = TempDir::new("key-temp-cleanup");
        let blocked = dir.0.join("blocker").join("key.txt");
        std::fs::write(dir.0.join("blocker"), b"not a directory").expect("blocking file");
        let key = mint_key_hex().expect("mint key");
        let _ = save_db_key_file_with_key(&blocked, &key);

        let leftovers: Vec<_> = std::fs::read_dir(&dir.0)
            .expect("read temp dir")
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains(".purple-memo-tmp"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "failed save left temp files behind: {leftovers:?}"
        );
    }

    // -- FTS5-under-SQLCipher spike (P1 scope) ------------------------------

    #[test]
    fn fts5_available_under_sqlcipher() {
        let conn = Connection::open_in_memory().expect("in-memory sqlcipher");
        conn.execute_batch("CREATE VIRTUAL TABLE docs USING fts5(title, body);")
            .expect("FTS5 must be compiled into SQLCipher");
        conn.execute(
            "INSERT INTO docs(title, body) VALUES (?1, ?2)",
            ["Purple Memo", "offline first notebook"],
        )
        .expect("insert into fts5");
        let hits = scalar_i64(
            &conn,
            "SELECT count(*) FROM docs WHERE docs MATCH 'notebook'",
        );
        assert_eq!(hits, 1);
        let misses = scalar_i64(
            &conn,
            "SELECT count(*) FROM docs WHERE docs MATCH 'nonexistentterm'",
        );
        assert_eq!(misses, 0);
    }

    // -- Encryption: mint-once, verify-before-use, wrong key rejected ------

    #[test]
    fn minted_key_is_64_hex_chars() {
        let key = mint_key_hex().expect("mint");
        assert!(is_key_hex(&key), "key must be 64 hex chars: {key}");
        let key2 = mint_key_hex().expect("mint");
        assert_ne!(key, key2, "distinct mints must be distinct keys");
    }

    #[test]
    fn validate_stored_key_accepts_64_hex_and_rejects_garbage() {
        let good = mint_key_hex().expect("mint");
        assert_eq!(validate_stored_key(&good).expect("valid key"), good);
        for bad in [
            "",
            "short",
            &"zz".repeat(32),
            &"0".repeat(63),
            &"0".repeat(65),
        ] {
            assert!(
                validate_stored_key(bad).is_err(),
                "must reject malformed key: {bad}"
            );
        }
    }

    #[test]
    fn encrypted_db_roundtrip_and_wrong_key_rejected() {
        let dir = TempDir::new("crypto");
        let key = mint_key_hex().expect("mint");
        {
            let conn = open_encrypted_db(&dir.db_path(), &key).expect("open + verify");
            conn.execute_batch("CREATE TABLE probe (v TEXT NOT NULL);")
                .expect("create table");
            conn.execute("INSERT INTO probe(v) VALUES ('secret')", [])
                .expect("insert");
        }
        // Right key: data comes back.
        let conn = open_encrypted_db(&dir.db_path(), &key).expect("reopen + verify");
        let value: String = conn
            .query_row("SELECT v FROM probe", [], |row| row.get(0))
            .expect("read probe");
        assert_eq!(value, "secret");
        drop(conn);

        // Wrong key: verification fails before any schema/data access.
        let wrong = "0".repeat(KEY_HEX_LEN);
        let err =
            open_encrypted_db(&dir.db_path(), &wrong).expect_err("wrong key must be rejected");
        assert!(
            err.contains("verification failed"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn malformed_keys_are_rejected_before_open() {
        let dir = TempDir::new("badkey");
        for bad in ["", "short", &"zz".repeat(32)] {
            assert!(open_encrypted_db(&dir.db_path(), bad).is_err());
        }
    }

    // -- Baseline schema: 52 tables, user_version = SCHEMA_VERSION, seeds, FK on

    #[test]
    fn baseline_schema_has_53_tables_and_the_declared_user_version() {
        // The number lives in schema::SCHEMA_VERSION; the old name hard-coded
        // `user_version 4` and went stale when v5 landed.
        let (_dir, conn) = open_baseline("schema");
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, schema::SCHEMA_VERSION);
        assert_eq!(table_count(&conn), 54);
    }

    /// The index the search reads: `unicode61` with the mark class included.
    ///
    /// The failure this pins is not cosmetic. With the default classes the
    /// tokenizer split `မြို့` into `မ`/`ရ`/…, so a search for a short Burmese
    /// word matched unrelated notes. Adding `M*` makes the syllable one token;
    /// prefix MATCH then behaves like it does for English.
    #[test]
    fn the_notes_index_keeps_burmese_words_whole() {
        let (_dir, conn) = open_baseline("burmese-fts");
        let ddl: String = conn
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type='table' AND name='notes_fts'",
                [],
                |row| row.get(0),
            )
            .expect("notes_fts DDL");
        assert!(
            ddl.contains("categories 'L* N* Co M*'"),
            "the notes index must include the combining-mark class: {ddl}"
        );

        conn.execute_batch(
            "INSERT INTO notes (id, title, content, created_at, updated_at) VALUES
               (1, 'ရန်ကုန်မြို့', '', '2026-01-01', '2026-01-01'),
               (2, 'မြို့ ဈေး', '', '2026-01-01', '2026-01-01'),
               (3, 'မြန်မာနိုင်ငံ', '', '2026-01-01', '2026-01-01'),
               (4, 'မြန်မာ စာ', '', '2026-01-01', '2026-01-01'),
               (5, 'ကျွန်တော်မြန်မာစကားပြောတယ်', '', '2026-01-01', '2026-01-01');",
        )
        .expect("seed Burmese notes");

        let hits = |term: &str| -> Vec<i64> {
            let mut statement = conn
                .prepare("SELECT rowid FROM notes_fts WHERE notes_fts MATCH ? ORDER BY rowid")
                .expect("prepare FTS query");
            statement
                .query_map([format!("\"{term}\"*")], |row| row.get(0))
                .expect("run FTS query")
                .collect::<Result<Vec<_>, _>>()
                .expect("read FTS hits")
        };

        // A whole word, not a suffix inside `ရန်ကုန်မြို့`.
        assert_eq!(hits("မြို့"), vec![2]);
        // A standalone word and the prefix of a longer word, but never the
        // same syllable buried mid-compound.
        assert_eq!(hits("မြန်မာ"), vec![3, 4]);
        assert_eq!(hits("မြန်မာ စာ"), vec![4]);
        assert_eq!(hits("ရန်ကုန်မြို့"), vec![1]);
        assert!(hits("စကား").is_empty(), "mid-compound words must not match");
        // Numerals and Latin text keep working.
        conn.execute(
            "INSERT INTO notes (id, title, content, created_at, updated_at)
             VALUES (6, '၂၀၂၆ ခုနှစ်', 'Café', '2026-01-01', '2026-01-01')",
            [],
        )
        .expect("seed numerals");
        assert_eq!(hits("၂၀၂၆"), vec![6]);
        assert_eq!(hits("cafe"), vec![6]);
    }

    #[test]
    fn migration_18_19_reindexes_existing_notes_for_burmese() {
        // Build a real v18 shape: the baseline's tables, but the notes index
        // still uses the default character classes, and no saved_filters yet.
        let (_dir, conn) = open_baseline("migrate-18-19");
        conn.execute_batch(
            r#"
            DROP TRIGGER IF EXISTS notes_fts_ai;
            DROP TRIGGER IF EXISTS notes_fts_ad;
            DROP TRIGGER IF EXISTS notes_fts_au;
            DROP TABLE notes_fts;
            CREATE VIRTUAL TABLE notes_fts USING fts5(title, content, tags, folder);
            CREATE TRIGGER notes_fts_ai AFTER INSERT ON notes BEGIN
              INSERT INTO notes_fts(rowid, title, content, tags, folder)
              VALUES (new.id, new.title, new.content, new.tags,
                      COALESCE((SELECT name FROM collections WHERE id = new.collection_id), ''));
            END;
            CREATE TRIGGER notes_fts_ad AFTER DELETE ON notes BEGIN
              DELETE FROM notes_fts WHERE rowid = old.id;
            END;
            CREATE TRIGGER notes_fts_au AFTER UPDATE OF title, content, tags, collection_id ON notes BEGIN
              UPDATE notes_fts SET title = new.title, content = new.content, tags = new.tags,
                folder = COALESCE((SELECT name FROM collections WHERE id = new.collection_id), '')
              WHERE rowid = new.id;
            END;
            DROP TABLE saved_filters;
            PRAGMA user_version = 18;"#,
        )
        .expect("build a v18 fixture with the old tokenizer");
        strip_v20_schema_additions(&conn);
        conn.execute_batch(
            "INSERT INTO notes (id, title, content, created_at, updated_at) VALUES
               (2, 'မြို့ ဈေး', '', '2026-01-01', '2026-01-01'),
               (3, 'မန္တလေးမြို့', '', '2026-01-01', '2026-01-01');",
        )
        .expect("seed the v18 notes");

        let old_hits: Vec<i64> = {
            let mut statement = conn
                .prepare("SELECT rowid FROM notes_fts WHERE notes_fts MATCH ? ORDER BY rowid")
                .expect("prepare FTS query");
            statement
                .query_map([r#""မြို့"*"#], |row| row.get(0))
                .expect("run FTS query")
                .collect::<Result<Vec<_>, _>>()
                .expect("read FTS hits")
        };
        assert_eq!(
            old_hits,
            vec![2, 3],
            "the fixture must start broken: the fragment matches both notes"
        );

        init_schema(&conn).expect("migrate 18 -> 19");

        let mut statement = conn
            .prepare("SELECT rowid FROM notes_fts WHERE notes_fts MATCH ? ORDER BY rowid")
            .expect("prepare FTS query");
        let hits: Vec<i64> = statement
            .query_map([r#""မြို့"*"#], |row| row.get(0))
            .expect("run FTS query")
            .collect::<Result<Vec<_>, _>>()
            .expect("read FTS hits");
        assert_eq!(
            hits,
            vec![2],
            "the rebuild must re-index rows the old tokenizer split"
        );

        let saved: i64 = conn
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='saved_filters'",
                [],
                |row| row.get(0),
            )
            .expect("saved_filters lookup");
        assert_eq!(saved, 1, "v19 adds the saved_filters table");
    }

    #[test]
    fn migration_22_23_adds_one_plan_per_category() {
        // A v22 database really lacks the table: the fixture is the current
        // baseline with it stripped, stamped 22.
        let dir = TempDir::new("migrate-22-23");
        let key = mint_key_hex().expect("mint key");
        let conn = open_encrypted_db(&dir.db_path(), &key).expect("open encrypted db");
        conn.execute_batch(schema::BASELINE_SQL)
            .expect("apply baseline");
        conn.execute_batch(
            "DROP INDEX IF EXISTS idx_category_targets_uid;
             DROP TABLE IF EXISTS category_targets;
             DROP INDEX IF EXISTS idx_mood_logs_date;
             DROP INDEX IF EXISTS idx_medication_doses_due;
             DROP INDEX IF EXISTS idx_health_logs_date;
             DROP TABLE IF EXISTS medication_doses;
             DROP TABLE IF EXISTS mood_logs;
             DROP TABLE IF EXISTS medications;
             DROP TABLE IF EXISTS health_logs;",
        )
        .expect("strip the v23 table and the v24 health tables");
        strip_v25_notes_text(&conn);
        strip_v26_tables(&conn);
        conn.pragma_update(None, "user_version", 22i64)
            .expect("stamp v22");
        // The baseline seeds Food (1) and Transport (2); a pre-v23 expense
        // is the only row this fixture needs to add.
        conn.execute_batch(
            "INSERT INTO expense_entries (uid, amount_cents, category_id, wallet_id, entry_date, note, created_at)
             VALUES ('pre-v23-entry', 12000, 1, 1, '2026-12-02', 'lunch', '2026-12-02');",
        )
        .expect("seed a pre-v23 expense");
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='category_targets'"
            ),
            0,
            "the fixture must start without v23"
        );

        init_schema(&conn).expect("migrate 22 -> 23");

        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM category_targets"),
            0
        );
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM expense_entries"),
            1,
            "the pre-v23 row survives"
        );

        conn.execute_batch(
            "INSERT INTO category_targets (uid, category_id, target_cents, rollover, created_at)
             VALUES ('t-food', 1, 50000, 1, '2026-12-02');",
        )
        .expect("seed a monthly target");
        assert!(
            conn.execute(
                "INSERT INTO category_targets (uid, category_id, target_cents, created_at)
                 VALUES ('t-food-2', 1, 40000, '2026-12-02')",
                []
            )
            .is_err(),
            "one category has one plan"
        );
        assert!(
            conn.execute(
                "INSERT INTO category_targets (uid, category_id, target_cents, goal_cents, goal_date, created_at)
                 VALUES ('t-both', 1, 50000, 300000, '2027-03-01', '2026-12-02')",
                []
            )
            .is_err(),
            "a row is a monthly target or a goal, never both"
        );
        assert!(
            conn.execute(
                "INSERT INTO category_targets (uid, category_id, created_at)
                 VALUES ('t-empty', 1, '2026-12-02')",
                []
            )
            .is_err(),
            "a row with neither shape is refused"
        );
        conn.execute_batch(
            "INSERT INTO category_targets (uid, category_id, goal_cents, goal_date, created_at)
             VALUES ('t-trip', 2, 300000, '2027-03-01', '2026-12-02');",
        )
        .expect("seed a goal-by-date");
        // The seeded expense names category 1, so it goes first — then only
        // the target still references the category.
        conn.execute_batch(
            "DELETE FROM expense_entries WHERE uid = 'pre-v23-entry';
             DELETE FROM expense_categories WHERE id = 1;",
        )
        .expect("delete the category");
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM category_targets WHERE category_id = 1"
            ),
            0,
            "a target goes away with its category"
        );
    }

    #[test]
    fn migration_23_24_adds_the_four_health_tables_and_keeps_every_row() {
        // A v23 database really lacks all four tables: the fixture is the
        // current baseline with them stripped, stamped 23.
        let dir = TempDir::new("migrate-23-24");
        let key = mint_key_hex().expect("mint key");
        let conn = open_encrypted_db(&dir.db_path(), &key).expect("open encrypted db");
        conn.execute_batch(schema::BASELINE_SQL)
            .expect("apply baseline");
        strip_v24_tables(&conn);
        strip_v25_notes_text(&conn);
        strip_v26_tables(&conn);
        conn.pragma_update(None, "user_version", 23i64)
            .expect("stamp v23");
        for table in [
            "mood_logs",
            "medications",
            "medication_doses",
            "health_logs",
        ] {
            assert_eq!(
                scalar_i64(
                    &conn,
                    &format!(
                        "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='{table}'"
                    )
                ),
                0,
                "the fixture must start without v24"
            );
        }
        conn.execute_batch(
            "INSERT INTO expense_entries (uid, amount_cents, category_id, wallet_id, entry_date, note, created_at)
             VALUES ('pre-v24-entry', 8000, 1, 1, '2026-12-02', 'tea', '2026-12-02');",
        )
        .expect("seed a pre-v24 expense");

        init_schema(&conn).expect("migrate 23 -> 24");

        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='mood_logs'"
            ),
            1,
            "v24 creates the daily check-in table"
        );
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='medications'"
            ),
            1,
            "v24 creates the medicine list"
        );
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='medication_doses'"
            ),
            1,
            "v24 creates the dose log"
        );
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='health_logs'"
            ),
            1,
            "v24 creates the health-notes table"
        );
        // Empty, all four: the step adds tables, it does not invent rows.
        for table in [
            "mood_logs",
            "medications",
            "medication_doses",
            "health_logs",
        ] {
            assert_eq!(
                scalar_i64(&conn, &format!("SELECT count(*) FROM {table}")),
                0,
                "{table} arrives empty"
            );
        }
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM expense_entries WHERE uid = 'pre-v24-entry'"
            ),
            1,
            "the pre-v24 row survives"
        );
    }

    #[test]
    fn migration_21_22_adds_rules_and_the_parts_of_one_payment() {
        // A v21 database really lacks the two tables: the fixture is the
        // current baseline with them stripped, stamped 21.
        let dir = TempDir::new("migrate-21-22");
        let key = mint_key_hex().expect("mint key");
        let conn = open_encrypted_db(&dir.db_path(), &key).expect("open encrypted db");
        conn.execute_batch(schema::BASELINE_SQL)
            .expect("apply baseline");
        conn.execute_batch(
            "DROP INDEX IF EXISTS idx_category_targets_uid;
             DROP TABLE IF EXISTS category_targets;
             DROP INDEX IF EXISTS idx_entry_splits_category;
             DROP INDEX IF EXISTS idx_entry_splits_entry;
             DROP INDEX IF EXISTS idx_entry_splits_uid;
             DROP INDEX IF EXISTS idx_entry_rules_match;
             DROP INDEX IF EXISTS idx_entry_rules_uid;
             DROP TABLE IF EXISTS entry_splits;
             DROP TABLE IF EXISTS entry_rules;
             DROP INDEX IF EXISTS idx_mood_logs_date;
             DROP INDEX IF EXISTS idx_medication_doses_due;
             DROP INDEX IF EXISTS idx_health_logs_date;
             DROP TABLE IF EXISTS medication_doses;
             DROP TABLE IF EXISTS mood_logs;
             DROP TABLE IF EXISTS medications;
             DROP TABLE IF EXISTS health_logs;",
        )
        .expect("strip the v22 tables and the v24 health tables");
        strip_v25_notes_text(&conn);
        strip_v26_tables(&conn);
        conn.pragma_update(None, "user_version", 21i64)
            .expect("stamp v21");
        conn.execute_batch(
            "INSERT INTO expense_entries (uid, amount_cents, category_id, wallet_id, entry_date, note, created_at)
             VALUES ('pre-v22-entry', 60000, 1, 1, '2026-12-02', 'lunch', '2026-12-02');",
        )
        .expect("seed a pre-v22 expense");
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN ('entry_rules', 'entry_splits')"
            ),
            0,
            "the fixture must start without v22"
        );

        init_schema(&conn).expect("migrate 21 -> 22");

        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM entry_rules"), 0);
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM entry_splits"), 0);
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM expense_entries"),
            1,
            "the pre-v22 row survives"
        );

        // A rule is a phrase and where the form should start; two rules with
        // the same phrase are the same suggestion, and the second is refused.
        conn.execute_batch(
            "INSERT INTO entry_rules (uid, match_text, category_id, wallet_id, created_at)
             VALUES ('rule-rent', 'rent', 1, 1, '2026-12-02');",
        )
        .expect("seed a rule");
        assert!(
            conn.execute(
                "INSERT INTO entry_rules (uid, match_text, category_id, wallet_id, created_at)
                 VALUES ('rule-rent-2', 'rent', 1, NULL, '2026-12-02')",
                []
            )
            .is_err(),
            "one phrase is one suggestion"
        );

        // A part belongs to a real entry, is a positive share, and goes away
        // with its entry.
        assert!(
            conn.execute(
                "INSERT INTO entry_splits (uid, entry_id, category_id, amount_cents, created_at)
                 VALUES ('split-orphan', 999, 1, 100, '2026-12-02')",
                []
            )
            .is_err(),
            "a part of no entry cannot exist"
        );
        assert!(
            conn.execute(
                "INSERT INTO entry_splits (uid, entry_id, category_id, amount_cents, created_at)
                 VALUES ('split-zero', 1, 1, 0, '2026-12-02')",
                []
            )
            .is_err(),
            "a part is a positive share"
        );
        conn.execute_batch(
            "INSERT INTO entry_splits (uid, entry_id, category_id, amount_cents, created_at)
             VALUES ('split-half', 1, 1, 30000, '2026-12-02');",
        )
        .expect("seed a part");
        conn.execute_batch("DELETE FROM expense_entries WHERE id = 1;")
            .expect("delete the entry");
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM entry_splits"),
            0,
            "the parts cascade away with their entry"
        );
    }

    #[test]
    fn migration_20_21_adds_schedules_that_draft_and_never_post() {
        // A v20 database really lacks the two tables: the fixture is the
        // current baseline with them stripped, stamped 20. The rows are the
        // point — the migration must add the tables and touch nothing.
        let dir = TempDir::new("migrate-20-21");
        let key = mint_key_hex().expect("mint key");
        let conn = open_encrypted_db(&dir.db_path(), &key).expect("open encrypted db");
        conn.execute_batch(schema::BASELINE_SQL)
            .expect("apply baseline");
        // The v22 tables are newer too, so a fixture stamped 21 must not
        // already hold them: the step that comes after would create them.
        conn.execute_batch(
            "DROP INDEX IF EXISTS idx_category_targets_uid;
             DROP TABLE IF EXISTS category_targets;
             DROP INDEX IF EXISTS idx_entry_splits_category;
             DROP INDEX IF EXISTS idx_entry_splits_entry;
             DROP INDEX IF EXISTS idx_entry_splits_uid;
             DROP INDEX IF EXISTS idx_entry_rules_match;
             DROP INDEX IF EXISTS idx_entry_rules_uid;
             DROP TABLE IF EXISTS entry_splits;
             DROP TABLE IF EXISTS entry_rules;
             DROP INDEX IF EXISTS idx_schedule_drafts_status;
             DROP INDEX IF EXISTS idx_schedule_drafts_uid;
             DROP INDEX IF EXISTS idx_schedules_uid;
             DROP TABLE IF EXISTS schedule_drafts;
             DROP TABLE IF EXISTS schedules;
             DROP INDEX IF EXISTS idx_mood_logs_date;
             DROP INDEX IF EXISTS idx_medication_doses_due;
             DROP INDEX IF EXISTS idx_health_logs_date;
             DROP TABLE IF EXISTS medication_doses;
             DROP TABLE IF EXISTS mood_logs;
             DROP TABLE IF EXISTS medications;
             DROP TABLE IF EXISTS health_logs;",
        )
        .expect("strip the v21 and v22 tables and the v24 health tables");
        strip_v25_notes_text(&conn);
        strip_v26_tables(&conn);
        conn.pragma_update(None, "user_version", 20i64)
            .expect("stamp v20");
        conn.execute_batch(
            "INSERT INTO expense_entries (uid, amount_cents, category_id, wallet_id, entry_date, note, created_at)
             VALUES ('pre-v21-entry', 12500, 1, 1, '2026-12-01', 'lunch', '2026-12-01');",
        )
        .expect("seed a pre-v21 expense");
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN ('schedules', 'schedule_drafts')"
            ),
            0,
            "the fixture must start without v21"
        );

        init_schema(&conn).expect("migrate 20 -> 21");

        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM schedules"), 0);
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM schedule_drafts"), 0);
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM expense_entries"),
            1,
            "the pre-v21 row survives"
        );

        // A schedule and its draft: the draft is money that has NOT been
        // written, and the two CHECKs are what make that true.
        conn.execute_batch(
            "INSERT INTO schedules
               (uid, name, amount_cents, category_id, wallet_id, day_kind, day_of_month,
                start_date, next_due_date, created_at)
             VALUES ('rent', 'Rent', 250000, 1, 1, 'monthly', 1, '2026-12-01', '2026-12-01', '2026-12-01');",
        )
        .expect("seed a monthly schedule");
        assert!(
            conn.execute(
                "INSERT INTO schedules
                   (uid, name, amount_cents, category_id, wallet_id, day_kind, day_of_month, weekday,
                    start_date, next_due_date, created_at)
                 VALUES ('both', 'Both', 1000, 1, 1, 'weekly', 12, 3,
                         '2026-12-01', '2026-12-01', '2026-12-01')",
                []
            )
            .is_err(),
            "a monthly schedule cannot also name a weekday"
        );
        conn.execute_batch(
            "INSERT INTO schedule_drafts
               (uid, schedule_id, due_date, amount_cents, category_id, wallet_id, created_at)
             VALUES ('rent-2026-12-01', 1, '2026-12-01', 250000, 1, 1, '2026-12-01');",
        )
        .expect("seed a pending draft");
        assert!(
            conn.execute(
                "INSERT INTO schedule_drafts
                   (uid, schedule_id, due_date, amount_cents, category_id, wallet_id, created_at)
                 VALUES ('rent-again', 1, '2026-12-01', 250000, 1, 1, '2026-12-01')",
                []
            )
            .is_err(),
            "one cycle is one draft"
        );
        assert!(
            conn.execute(
                "INSERT INTO schedule_drafts
                   (uid, schedule_id, due_date, amount_cents, category_id, wallet_id, status, created_at)
                 VALUES ('skipped-with-entry', 1, '2027-01-01', 250000, 1, 1, 'skipped', '2026-12-01')",
                []
            )
            .is_ok(),
            "a skipped draft writes no entry"
        );
        assert!(
            conn.execute(
                "INSERT INTO schedule_drafts
                   (uid, schedule_id, due_date, amount_cents, category_id, wallet_id, status, created_at)
                 VALUES ('approved-without-entry', 1, '2027-02-01', 250000, 1, 1, 'approved', '2026-12-01')",
                []
            )
            .is_err(),
            "an approved draft must name the entry it wrote"
        );
    }

    #[test]
    fn migration_19_20_gives_every_wallet_a_kind_and_keeps_its_money() {
        // A v19 database really lacks the v20 columns: the fixture is the
        // current baseline stepped back, so this exercises the migration rather
        // than the baseline. The rows are the point — a migration test against
        // an empty table proves nothing about the money it preserved.
        let dir = TempDir::new("migrate-19-20");
        let key = mint_key_hex().expect("mint key");
        let conn = open_encrypted_db(&dir.db_path(), &key).expect("open encrypted db");
        conn.execute_batch(schema::BASELINE_SQL)
            .expect("apply baseline");
        // Both v20 and v21 are newer than this fixture, so both go: a
        // database stamped 19 must not already hold a table a later step
        // creates.
        strip_v20_schema_additions(&conn);
        conn.pragma_update(None, "user_version", 19i64)
            .expect("stamp v19");
        conn.execute_batch(
            "INSERT INTO expense_entries (uid, amount_cents, category_id, wallet_id, entry_date, note, created_at)
             VALUES ('pre-v20-entry', 12500, 1, 1, '2026-12-01', 'lunch', '2026-12-01');",
        )
        .expect("seed a pre-v20 expense");
        let columns: i64 = conn
            .query_row(
                "SELECT count(*) FROM pragma_table_info('wallets') WHERE name IN ('kind', 'opening_balance_cents')",
                [],
                |row| row.get(0),
            )
            .expect("probe the wallet columns");
        assert_eq!(columns, 0, "the fixture must start without v20");

        init_schema(&conn).expect("migrate 19 -> 20");

        // Every wallet gained the defaults, and the money is untouched.
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM wallets WHERE opening_balance_cents = 0"
            ),
            5,
            "an existing wallet opens at zero"
        );
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM wallets WHERE kind = 'cash'"),
            1,
            "only Cash (and no seeded name it does not know) stays cash"
        );
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM wallets WHERE kind = 'mobile'"),
            3,
            "Kpay, Wave Money and CB Pay are mobile-money wallets"
        );
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM wallets WHERE kind = 'bank'"),
            1,
            "Banking is the bank"
        );
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM expense_entries"),
            1,
            "the pre-v20 row survives"
        );

        // The transfer table and its indexes are there, empty and quiet.
        for name in [
            "transfers",
            "idx_transfers_uid",
            "idx_transfers_from",
            "idx_transfers_to",
        ] {
            assert_eq!(
                scalar_i64(
                    &conn,
                    &format!("SELECT count(*) FROM sqlite_master WHERE name = '{name}'")
                ),
                1,
                "{name} must exist after v20"
            );
        }
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM transfers"), 0);

        // A transfer out of the wallet and a fee expense are what the two
        // halves of the CHECK are for: one wallet is never both ends.
        assert!(
            conn.execute(
                "INSERT INTO transfers (uid, from_wallet_id, to_wallet_id, amount_cents, transfer_date, created_at)
                 VALUES ('self-transfer', 1, 1, 1000, '2026-12-02', '2026-12-02')",
                []
            )
            .is_err(),
            "a transfer to the same wallet must be refused"
        );
        assert!(
            conn.execute(
                "INSERT INTO transfers (uid, from_wallet_id, to_wallet_id, amount_cents, fee_cents, transfer_date, created_at)
                 VALUES ('fee-without-category', 1, 2, 1000, 500, '2026-12-02', '2026-12-02')",
                []
            )
            .is_err(),
            "a fee needs the category that explains it"
        );
    }

    // -- Hot foreign-key columns are indexed ---------------------

    #[test]
    fn expected_indexes_exist() {
        // Both the baseline and every migration carry these, so a fresh install
        // and an upgraded one are pinned against silent removal.
        let (_dir, conn) = open_baseline("indexes");
        for name in [
            "idx_notes_collection",
            "idx_contact_channels_contact",
            "idx_inbox_items_status",
            "idx_trash_items_entity",
            "idx_trash_items_deleted",
            "idx_notes_browse",
            "idx_photos_created",
            "idx_memories_date",
            "idx_habit_logs_date",
            "idx_income_cat_date",
            "idx_expense_cat_date",
            "idx_jobs_shop",
            "idx_payables_paid_due",
            "idx_shopping_order",
            "idx_income_wallet_date",
            "idx_expense_wallet_date",
            "idx_memories_month_day",
        ] {
            let count: i64 = conn
                .query_row(
                    "SELECT count(*) FROM sqlite_master WHERE type='index' AND name=?",
                    [name],
                    |r| r.get(0),
                )
                .expect("index query");
            assert_eq!(count, 1, "index {name} must exist in the baseline schema");
        }
    }

    #[test]
    fn settings_value_is_still_not_null_for_the_import_canary() {
        // The backup import commits a deliberate
        // constraint violation (`INSERT ... VALUES ('import-fk-check', NULL)`)
        // so a dangling foreign key rolls the whole import back. The failure
        // only happens because `settings.value` is NOT NULL — a default or a
        // relaxed flag would leave the canary inserting a junk row instead.
        let (_dir, conn) = open_baseline("settings-not-null");
        let mut stmt = conn
            .prepare("PRAGMA table_info(settings)")
            .expect("table_info");
        let columns: Vec<(String, i64)> = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(1)?, row.get::<_, i64>(3)?))
            })
            .expect("rows")
            .collect::<Result<_, _>>()
            .expect("read columns");
        let value = columns
            .into_iter()
            .find(|(name, _)| name == "value")
            .expect("settings.value must exist");
        assert_eq!(
            value.1, 1,
            "settings.value must stay NOT NULL (import canary)"
        );
        // And the canary must actually fail on this connection.
        assert!(
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('import-fk-check', NULL)",
                []
            )
            .is_err(),
            "the import canary relies on this INSERT failing"
        );
    }

    #[test]
    fn baseline_schema_seeds_wallets_and_categories() {
        let (_dir, conn) = open_baseline("seeds");
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM wallets"), 5);
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM expense_categories"),
            7
        );
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM income_categories"),
            4
        );
        // Business income category is required by the paid-in-full flow.
        let business = scalar_i64(
            &conn,
            "SELECT count(*) FROM income_categories WHERE name = 'Business'",
        );
        assert_eq!(business, 1);
    }

    #[test]
    fn init_schema_is_idempotent_and_fresh_only() {
        let (_dir, conn) = open_baseline("idempotent");
        init_schema(&conn).expect("second init is a no-op");
        assert_eq!(table_count(&conn), 54);
    }

    // -- Sequential, forward-only migrations --------

    /// Remove the v7 identity columns so a fixture can be an honest pre-v7
    /// database. The indexes go first: SQLite refuses to drop an indexed
    /// column, and the fixture's job is to look like an older install.
    fn strip_uid_columns(conn: &Connection) {
        let mut sql = String::new();
        for table in schema::UID_TABLES {
            sql.push_str(&format!("DROP INDEX idx_{table}_uid;\n"));
        }
        for table in schema::UID_TABLES {
            sql.push_str(&format!("ALTER TABLE {table} DROP COLUMN uid;\n"));
        }
        conn.execute_batch(&sql).expect("strip v7 uid columns");
    }

    /// A database that looks exactly like a version-1 install: the current
    /// baseline with everything version 2 and later added removed again, stamped
    /// 1.
    ///
    /// Built by subtraction because `BASELINE_SQL` is one string that cannot be
    /// split by version — and "the baseline minus what came later" IS what a v1
    /// database is. The seeded rows are the point: a migration test against an
    /// empty database proves nothing about what it preserved.
    fn seeded_v1(tag: &str) -> (TempDir, Connection) {
        let dir = TempDir::new(tag);
        let key = mint_key_hex().expect("mint key");
        let conn = open_encrypted_db(&dir.db_path(), &key).expect("open encrypted db");
        conn.execute_batch(schema::BASELINE_SQL)
            .expect("apply baseline");
        conn.execute_batch(
            "DROP INDEX idx_links_a;
             DROP INDEX idx_links_b;
             DROP TABLE links;
             DROP INDEX idx_trash_items_entity;
             DROP INDEX idx_trash_items_deleted;
             DROP TABLE trash_items;
             DROP INDEX idx_inbox_items_status;
             DROP TABLE inbox_items;
             DROP INDEX idx_photo_refs_unique;
             DROP INDEX idx_reminders_fired_at;
             DROP INDEX idx_notes_browse;
             DROP INDEX idx_photos_created;
             DROP INDEX idx_memories_date;
             DROP INDEX idx_habit_logs_date;
             DROP INDEX idx_income_cat_date;
             DROP INDEX idx_expense_cat_date;
             DROP INDEX idx_jobs_shop;
             DROP INDEX idx_payables_paid_due;
             DROP INDEX idx_shopping_order;
             DROP TRIGGER notes_fts_au;
             CREATE TRIGGER notes_fts_au AFTER UPDATE ON notes BEGIN
               UPDATE notes_fts
               SET title = new.title,
                   content = new.content,
                   tags = new.tags,
                   folder = COALESCE((SELECT name FROM collections WHERE id = new.collection_id), '')
               WHERE rowid = new.id;
             END;",
        )
        .expect("strip v2+ additions");
        strip_uid_columns(&conn);
        // A pre-v8 fixture must not keep the v8 tables the baseline now
        // carries, or the real 7 -> 8 step collides with them.
        strip_sync_storage(&conn);
        strip_wallet_indexes(&conn);
        strip_newest_schema_additions(&conn);
        strip_v17_columns(&conn);
        conn.pragma_update(None, "user_version", 1i64)
            .expect("stamp v1");
        conn.execute_batch(
            "INSERT INTO collections (id, name, created_at) VALUES (1, 'Work', '2026-01-01');
             INSERT INTO notes (id, title, content, tags, collection_id, pinned, archived, created_at, updated_at)
               VALUES (1, 'Kept', 'body that fts must still find', 'a,b', 1, 0, 0, '2026-01-01', '2026-01-02');
             INSERT INTO settings (key, value) VALUES ('theme', 'dark');
             INSERT INTO tasks (id, title, due_date, done, repeat, note, created_at)
               VALUES (1, 'Existing task', NULL, 0, 'none', '', '2026-01-01');
             INSERT INTO journal_entries (id, entry_date, content, created_at, updated_at)
               VALUES (1, '2026-01-01', 'existing journal text', '2026-01-01', '2026-01-01');
             INSERT INTO contacts (id, name, address, birthday, notes, created_at)
               VALUES (1, 'A Contact', '', NULL, '', '2026-01-01');
             INSERT INTO contact_channels (id, contact_id, kind, value, is_primary, sort_order)
               VALUES (1, 1, 'phone', '123', 1, 0);",
        )
        .expect("seed representative v1 rows");
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, 1, "the fixture must be a v1 database");
        (dir, conn)
    }

    #[test]
    fn the_step_list_covers_every_version_gap() {
        // The framework is generic, so this is derived from SCHEMA_VERSION
        // rather than hard-coded: version 3 adds a migration and nothing here
        // changes. The upper bound matters as much as the gaps — a step past
        // the current version would never run, and would hide a typo.
        for step in 1..schema::SCHEMA_VERSION {
            assert!(
                migration_step(step).is_some(),
                "no migration defined from version {step}"
            );
        }
        assert_eq!(migration_step(schema::SCHEMA_VERSION), None);
        assert_eq!(
            migration_step(0),
            None,
            "a fresh database uses the baseline"
        );
    }

    #[test]
    fn a_v1_database_migrates_to_the_current_version_and_keeps_everything() {
        let (_dir, conn) = seeded_v1("migrate");
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='inbox_items'"
            ),
            0,
            "the fixture starts without the inbox"
        );

        init_schema(&conn).expect("migrate 1 -> current");

        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, schema::SCHEMA_VERSION);
        assert_eq!(table_count(&conn), 54);
        // Data, FTS content, settings and foreign-key rows all survived.
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM notes"), 1);
        let collection: i64 = conn
            .query_row("SELECT collection_id FROM notes WHERE id = 1", [], |r| {
                r.get(0)
            })
            .expect("note row");
        assert_eq!(collection, 1, "the note still points at its collection");
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM notes_fts WHERE notes_fts MATCH 'fts'"
            ),
            1,
            "the FTS index still answers"
        );
        assert_eq!(
            conn.query_row("SELECT value FROM settings WHERE key = 'theme'", [], |r| {
                r.get::<_, String>(0)
            })
            .expect("settings row"),
            "dark"
        );
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM tasks"), 1);
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM journal_entries"), 1);
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM contact_channels WHERE contact_id = 1"
            ),
            1
        );
        // Seeds from the baseline are still there — a migration must not
        // re-seed a database that already had them.
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM wallets"), 5);
    }

    #[test]
    fn a_migrated_database_has_the_same_inbox_structure_as_a_fresh_baseline() {
        // The baseline and MIGRATION_1_2 repeat this DDL in two places (one raw
        // string cannot reference a const), so the agreement is pinned here
        // instead of trusted to a comment.
        let (_fresh_dir, fresh) = open_baseline("structure-fresh");
        let (_v1_dir, migrated) = seeded_v1("structure-migrated");
        init_schema(&migrated).expect("migrate");
        for name in [
            "inbox_items",
            "idx_inbox_items_status",
            "idx_inbox_items_uid",
        ] {
            let a: String = fresh
                .query_row(
                    "SELECT ifnull(sql, '') FROM sqlite_master WHERE name = ?",
                    [name],
                    |r| r.get(0),
                )
                .expect("fresh structure");
            let b: String = migrated
                .query_row(
                    "SELECT ifnull(sql, '') FROM sqlite_master WHERE name = ?",
                    [name],
                    |r| r.get(0),
                )
                .expect("migrated structure");
            assert_eq!(
                normalize_sql(&a),
                normalize_sql(&b),
                "{name} differs between a fresh baseline and a migrated database"
            );
        }
    }

    #[test]
    fn migration_5_6_adds_the_hot_path_indexes_and_narrows_the_fts_trigger() {
        // A v1 fixture really lacks the
        // v6 additions, so this exercises the migration rather than the
        // baseline.
        let (_dir, conn) = seeded_v1("migrate-5-6");
        let had_trigger: String = conn
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='notes_fts_au'",
                [],
                |r| r.get(0),
            )
            .expect("v1 must have the wide trigger");
        assert!(
            !normalize_sql(&had_trigger).contains("UPDATE OF"),
            "the fixture must start with the old wide trigger"
        );

        init_schema(&conn).expect("migrate 1 -> current");

        for name in [
            "idx_notes_browse",
            "idx_photos_created",
            "idx_memories_date",
            "idx_habit_logs_date",
            "idx_income_cat_date",
            "idx_expense_cat_date",
            "idx_jobs_shop",
            "idx_payables_paid_due",
            "idx_shopping_order",
        ] {
            let count: i64 = conn
                .query_row(
                    "SELECT count(*) FROM sqlite_master WHERE type='index' AND name=?",
                    [name],
                    |r| r.get(0),
                )
                .expect("index query");
            assert_eq!(count, 1, "{name} must exist after the migration");
        }

        let trigger: String = conn
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='notes_fts_au'",
                [],
                |r| r.get(0),
            )
            .expect("trigger survives the migration");
        let normalized = normalize_sql(&trigger);
        assert!(
            normalized
                .to_ascii_lowercase()
                .contains("after update of title, content, tags, collection_id, ocr_text on notes"),
            "the recreated trigger must only fire for the indexed columns: {trigger}"
        );

        // Prove the narrowed trigger, rather than trusting its text: take
        // note 1's index row away and pin the note. The old trigger's body is
        // an UPDATE, so a fired trigger would have written (and the row would
        // still be gone) — but with `UPDATE OF` it never runs at all. What can
        // be observed directly is that the index is left exactly as it was.
        conn.execute("DELETE FROM notes_fts WHERE rowid = 1", [])
            .expect("clear one index row");
        conn.execute("UPDATE notes SET pinned = 1 WHERE id = 1", [])
            .expect("pin a note");
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM notes_fts"),
            0,
            "pinning a note must not rewrite its index row"
        );

        // ...while a real content edit still reaches the index: a second note
        // is edited and becomes searchable under the new text.
        conn.execute(
            "INSERT INTO notes (id, title, content, tags, collection_id, pinned, archived, created_at, updated_at)
             VALUES (2, 'Second', 'old body', '', 1, 0, 0, '2026-01-01', '2026-01-01')",
            [],
        )
        .expect("insert a second note");
        conn.execute(
            "UPDATE notes SET content = 'brand new text' WHERE id = 2",
            [],
        )
        .expect("edit the second note");
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM notes_fts WHERE notes_fts MATCH 'brand'"
            ),
            1,
            "a content edit must still update the index"
        );
    }

    /// A version-6 database: the baseline with the v7 identity columns stripped
    /// again, stamped 6, holding rows in the tables Phase A writes so the
    /// backfill has something real to stamp.
    fn seeded_v6(tag: &str) -> (TempDir, Connection) {
        let dir = TempDir::new(tag);
        let key = mint_key_hex().expect("mint key");
        let conn = open_encrypted_db(&dir.db_path(), &key).expect("open encrypted db");
        conn.execute_batch(schema::BASELINE_SQL)
            .expect("apply baseline");
        strip_uid_columns(&conn);
        // A pre-v8 fixture must not keep the v8 tables the baseline now
        // carries, or the real 7 -> 8 step collides with them.
        strip_sync_storage(&conn);
        strip_wallet_indexes(&conn);
        strip_newest_schema_additions(&conn);
        strip_v17_columns(&conn);
        conn.pragma_update(None, "user_version", 6i64)
            .expect("stamp v6");
        conn.execute_batch(
            "INSERT INTO notes (title, content, tags, created_at, updated_at)
               VALUES ('Pre-v7 note', 'body', 'a', '2026-01-01', '2026-01-02');
             INSERT INTO collections (name, created_at) VALUES ('Work', '2026-01-01');
             INSERT INTO tasks (title, due_date, done, repeat, note, created_at)
               VALUES ('Pre-v7 task', '2026-01-05', 0, 'none', '', '2026-01-01');
             INSERT INTO shopping_lists (name, created_at) VALUES ('Groceries', '2026-01-01');
             INSERT INTO shopping_items (list_id, text, done, sort_order)
               VALUES (1, 'milk', 0, 0);",
        )
        .expect("seed pre-v7 rows");
        (dir, conn)
    }

    /// Canonical UUID v4 text: 36 lowercase chars, the version and variant
    /// nibbles in the right places. Hand-checked rather than regexed because the
    /// crate would be a dependency for one assertion.
    fn is_uuid_v4(value: &str) -> bool {
        let chars: Vec<char> = value.chars().collect();
        if chars.len() != 36 {
            return false;
        }
        for (index, ch) in chars.iter().enumerate() {
            let hyphen = matches!(index, 8 | 13 | 18 | 23);
            if hyphen {
                if *ch != '-' {
                    return false;
                }
                continue;
            }
            if !(*ch).is_ascii_hexdigit() || (*ch).is_ascii_uppercase() {
                return false;
            }
        }
        chars[14] == '4' && matches!(chars[19], '8' | '9' | 'a' | 'b')
    }

    #[test]
    fn migration_6_7_stamps_uid_v4_on_every_synced_row_and_matches_the_baseline() {
        let (_dir, migrated) = seeded_v6("uid-migration");
        init_schema(&migrated).expect("migrate 6 -> 7");
        let version: i64 = migrated
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, schema::SCHEMA_VERSION);
        // One expression, two callers: the migration backfills with it and the
        // baseline seeds mint with it, so a seed row is stamped exactly like a
        // migrated one instead of being left NULL.
        assert!(
            schema::BASELINE_SQL.contains(schema::UID_V4_SQL),
            "the baseline seeds must use the same UUID expression as the migration"
        );

        for table in schema::UID_TABLES {
            let missing = scalar_i64(
                &migrated,
                &format!("SELECT count(*) FROM {table} WHERE uid IS NULL"),
            );
            assert_eq!(missing, 0, "{table}: a pre-v7 row was left without a uid");
            let sql = format!("SELECT uid FROM {table}");
            let mut statement = migrated.prepare(&sql).expect("prepare uid read");
            let uids: Vec<String> = statement
                .query_map([], |row| row.get::<_, Option<String>>(0))
                .expect("query uids")
                .map(|row| row.expect("uid read").expect("uid present"))
                .collect();
            for uid in &uids {
                assert!(is_uuid_v4(uid), "{table}: {uid} is not a UUID v4");
            }
        }

        // Not vacuous: the seeded Phase A rows are among the stamped rows.
        assert_eq!(
            scalar_i64(
                &migrated,
                "SELECT count(*) FROM notes WHERE uid IS NOT NULL"
            ),
            1,
            "the pre-v7 note must have been backfilled"
        );
        assert_eq!(
            scalar_i64(
                &migrated,
                "SELECT count(*) FROM shopping_items WHERE uid IS NOT NULL"
            ),
            1,
            "the pre-v7 shopping item must have been backfilled"
        );

        // The identity is unique: reusing a minted uid is refused by the index.
        let duplicate = migrated.execute(
            "INSERT INTO notes (title, content, tags, created_at, updated_at, uid)
             VALUES ('clone', '', '', '2026-01-01', '2026-01-01', (SELECT uid FROM notes LIMIT 1))",
            [],
        );
        assert!(duplicate.is_err(), "a duplicate uid must be refused");

        // And the migrated indexes are exactly the fresh baseline's.
        let (_fresh_dir, fresh) = open_baseline("uid-baseline");
        for table in schema::UID_TABLES {
            let name = format!("idx_{table}_uid");
            let fresh_sql: String = fresh
                .query_row(
                    "SELECT ifnull(sql, '') FROM sqlite_master WHERE name = ?",
                    [&name],
                    |row| row.get(0),
                )
                .expect("fresh structure");
            let migrated_sql: String = migrated
                .query_row(
                    "SELECT ifnull(sql, '') FROM sqlite_master WHERE name = ?",
                    [&name],
                    |row| row.get(0),
                )
                .expect("migrated structure");
            assert_eq!(
                normalize_sql(&fresh_sql),
                normalize_sql(&migrated_sql),
                "{name} differs between fresh baseline and migration"
            );
        }
    }

    /// Remove the v8 sync-storage tables and the reminders marker so a fixture
    /// can be an honest pre-v8 database. Children go before parents: with
    /// foreign keys on, dropping `sync_outbox` while `sync_outbox_delivery`
    /// still references it is refused.
    fn strip_sync_storage(conn: &Connection) {
        let has_marker = scalar_i64(
            conn,
            "SELECT count(*) FROM pragma_table_info('reminders') WHERE name = 'created_by_device_id'",
        ) > 0;
        let mut sql = String::new();
        for index in [
            "idx_sync_outbox_seq",
            "idx_sync_outbox_entity",
            "idx_sync_tombstones_entity",
        ] {
            sql.push_str(&format!("DROP INDEX IF EXISTS {index};\n"));
        }
        for table in schema::SYNC_STORAGE_TABLES.iter().rev() {
            sql.push_str(&format!("DROP TABLE IF EXISTS {table};\n"));
        }
        // `ADD COLUMN` has no IF NOT EXISTS, so the guard is explicit.
        if has_marker {
            sql.push_str("ALTER TABLE reminders DROP COLUMN created_by_device_id;\n");
        }
        conn.execute_batch(&sql).expect("strip v8 sync storage");
    }

    /// A version-7 database: the baseline with the v8 storage stripped again,
    /// stamped 7, holding one row in every synced table so the migration has
    /// real data to preserve — an empty database would pass that check
    /// vacuously.
    fn seeded_v7(tag: &str) -> (TempDir, Connection) {
        let dir = TempDir::new(tag);
        let key = mint_key_hex().expect("mint key");
        let conn = open_encrypted_db(&dir.db_path(), &key).expect("open encrypted db");
        conn.execute_batch(schema::BASELINE_SQL)
            .expect("apply baseline");
        strip_sync_storage(&conn);
        strip_wallet_indexes(&conn);
        strip_newest_schema_additions(&conn);
        strip_v17_columns(&conn);
        conn.pragma_update(None, "user_version", 7i64)
            .expect("stamp v7");
        conn.execute_batch(
            "INSERT INTO collections (uid, name, created_at)
               VALUES ('11111111-1111-4111-8111-111111111112', 'Work', '2026-01-01');
             INSERT INTO notes (uid, title, content, tags, collection_id, created_at, updated_at)
               VALUES ('11111111-1111-4111-8111-111111111111', 'Pre-v8 note', 'body', 'a', 1, '2026-01-01', '2026-01-02');
             INSERT INTO tasks (uid, title, due_date, done, repeat, note, created_at)
               VALUES ('11111111-1111-4111-8111-111111111113', 'Pre-v8 task', '2026-01-05', 0, 'none', '', '2026-01-01');
             INSERT INTO reminders (uid, title, remind_at, repeat, note, fired, created_at)
               VALUES ('11111111-1111-4111-8111-111111111114', 'Pre-v8 reminder', '2026-01-05T09:00', 'none', '', 0, '2026-01-01');
             INSERT INTO shops (uid, name, created_at)
               VALUES ('11111111-1111-4111-8111-111111111115', 'Shop', '2026-01-01');
             INSERT INTO jobs (uid, title, total_cents, job_date, created_at)
               VALUES ('11111111-1111-4111-8111-111111111116', 'Job', 1000, '2026-01-01', '2026-01-01');
             INSERT INTO loans (uid, counterparty, direction, amount_cents, created_at)
               VALUES ('11111111-1111-4111-8111-111111111117', 'Ko Aung', 'lent', 1000, '2026-01-01');
             INSERT INTO habits (uid, name, created_at)
               VALUES ('11111111-1111-4111-8111-111111111118', 'Walk', '2026-01-01');
             INSERT INTO habit_logs (uid, habit_id, log_date, done)
               VALUES ('11111111-1111-4111-8111-111111111119', 1, '2026-01-01', 1);
             INSERT INTO shopping_lists (uid, name, created_at)
               VALUES ('11111111-1111-4111-8111-11111111111a', 'Groceries', '2026-01-01');
             INSERT INTO shopping_items (uid, list_id, text, done, sort_order)
               VALUES ('11111111-1111-4111-8111-11111111111b', 1, 'milk', 0, 0);
             INSERT INTO vault_items (uid, title, ciphertext, salt, iv, created_at, updated_at)
               VALUES ('11111111-1111-4111-8111-11111111111c', 'Email', 'c', 's', 'i', '2026-01-01', '2026-01-01');
             INSERT INTO income_entries (uid, amount_cents, category_id, wallet_id, entry_date, note, created_at)
               VALUES ('11111111-1111-4111-8111-11111111111d', 500, 1, 1, '2026-01-01', '', '2026-01-01');
             INSERT INTO expense_entries (uid, amount_cents, category_id, wallet_id, entry_date, note, created_at)
               VALUES ('11111111-1111-4111-8111-11111111111e', 200, 1, 1, '2026-01-01', '', '2026-01-01');",
        )
        .expect("seed pre-v8 rows");
        (dir, conn)
    }

    #[test]
    fn migration_7_8_adds_sync_storage_and_keeps_every_row() {
        let (_dir, conn) = seeded_v7("sync-migration");
        // The fixture really is pre-v8: no outbox, no marker column.
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='sync_outbox'"
            ),
            0
        );
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM pragma_table_info('reminders') WHERE name = 'created_by_device_id'"
            ),
            0
        );

        init_schema(&conn).expect("migrate 7 -> current");

        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, schema::SCHEMA_VERSION);
        assert_eq!(table_count(&conn), 54);

        // Exactly one state row, minted with the SAME uuid expression as every
        // synced row (one expression, two callers — as for v7).
        assert!(
            schema::MIGRATION_7_8.contains(schema::UID_V4_SQL),
            "the device id must be minted with the shared UUID expression"
        );
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM sync_state"), 1);
        let device_id: String = conn
            .query_row("SELECT device_id FROM sync_state WHERE id = 1", [], |r| {
                r.get(0)
            })
            .expect("device id");
        assert!(is_uuid_v4(&device_id), "{device_id} is not a UUID v4");
        assert_eq!(
            scalar_i64(&conn, "SELECT data_generation FROM sync_state WHERE id = 1"),
            1,
            "a fresh line starts at generation 1"
        );
        assert_eq!(
            scalar_i64(&conn, "SELECT lamport FROM sync_state WHERE id = 1"),
            0
        );
        assert_eq!(
            scalar_i64(&conn, "SELECT last_seq FROM sync_state WHERE id = 1"),
            0
        );
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT re_pair_required FROM sync_state WHERE id = 1"
            ),
            0
        );

        // Nothing was lost: every synced table kept its uid and its rows.
        for table in schema::UID_TABLES {
            assert_eq!(
                scalar_i64(
                    &conn,
                    &format!("SELECT count(*) FROM {table} WHERE uid IS NULL")
                ),
                0,
                "{table}: a pre-v8 row lost its uid"
            );
            assert!(
                scalar_i64(&conn, &format!("SELECT count(*) FROM {table}")) > 0,
                "{table}: the fixture seeded no row, so the check is vacuous"
            );
        }
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM notes"), 1);
        assert_eq!(
            conn.query_row("SELECT title FROM notes WHERE id = 1", [], |r| {
                r.get::<_, String>(0)
            })
            .expect("note row"),
            "Pre-v8 note"
        );

        // §13.1's marker: present, nullable, and NULL for a pre-v8 reminder.
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM pragma_table_info('reminders') WHERE name = 'created_by_device_id'"
            ),
            1
        );
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM reminders WHERE created_by_device_id IS NULL"
            ),
            1,
            "the marker must stay nullable — nothing writes it yet"
        );

        // The new storage starts empty and quiet.
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM sync_outbox"), 0);
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM sync_tombstones"), 0);
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM sync_peers"), 0);
    }

    #[test]
    fn a_migrated_sync_storage_matches_a_fresh_baseline() {
        // The baseline repeats MIGRATION_7_8's DDL (one raw string cannot
        // reference a const), so the agreement is pinned rather than trusted.
        let (_fresh_dir, fresh) = open_baseline("sync-structure-fresh");
        let (_v7_dir, migrated) = seeded_v7("sync-structure-migrated");
        init_schema(&migrated).expect("migrate");
        let mut names: Vec<&str> = schema::SYNC_STORAGE_TABLES.to_vec();
        names.extend([
            "idx_sync_outbox_seq",
            "idx_sync_outbox_entity",
            "idx_sync_tombstones_entity",
            // The ALTER rewrites reminders, so a migrated table and a fresh one
            // must come out identical.
            "reminders",
        ]);
        for name in names {
            let a: String = fresh
                .query_row(
                    "SELECT ifnull(sql, '') FROM sqlite_master WHERE name = ?",
                    [name],
                    |r| r.get(0),
                )
                .expect("fresh structure");
            let b: String = migrated
                .query_row(
                    "SELECT ifnull(sql, '') FROM sqlite_master WHERE name = ?",
                    [name],
                    |r| r.get(0),
                )
                .expect("migrated structure");
            assert!(
                !a.is_empty(),
                "{name} is missing from the baseline — the DDL copy drifted"
            );
            assert_eq!(
                normalize_sql(&a),
                normalize_sql(&b),
                "{name} differs between a fresh baseline and a migrated database"
            );
        }
    }

    /// A populated version-9 database: the shipped baseline with `trash_items`
    /// rebuilt at the v9 CHECK (five entity types), stamped 9.
    ///
    /// Built by rebuilding rather than by subtraction: v9's table differs from
    /// the baseline in exactly one constraint, and rewriting that constraint is
    /// the difference v10 makes. The rows are the point — a migration test
    /// against an empty table proves nothing about what it preserved.
    fn seeded_v9(tag: &str) -> (TempDir, Connection) {
        let dir = TempDir::new(tag);
        let key = mint_key_hex().expect("mint key");
        let conn = open_encrypted_db(&dir.db_path(), &key).expect("open encrypted db");
        conn.execute_batch(schema::BASELINE_SQL)
            .expect("apply baseline");
        strip_uid_aliases(&conn);
        strip_tombstone_gc_log(&conn);
        strip_wallet_indexes(&conn);
        strip_newest_schema_additions(&conn);
        conn.execute_batch(
            "DROP INDEX idx_trash_items_entity;
             DROP INDEX idx_trash_items_deleted;
             ALTER TABLE trash_items RENAME TO trash_items_v10;
             CREATE TABLE trash_items (
               id             INTEGER PRIMARY KEY,
               entity_type    TEXT NOT NULL CHECK (entity_type IN ('note', 'task', 'contact', 'memory', 'journal_entry')),
               entity_id      INTEGER NOT NULL CHECK (entity_id > 0),
               snapshot       TEXT NOT NULL CHECK (json_valid(snapshot)),
               deleted_at     TEXT NOT NULL,
               created_at     TEXT NOT NULL
             );
             INSERT INTO trash_items (id, entity_type, entity_id, snapshot, deleted_at, created_at)
               SELECT id, entity_type, entity_id, snapshot, deleted_at, created_at FROM trash_items_v10;
             DROP TABLE trash_items_v10;
             CREATE INDEX idx_trash_items_entity ON trash_items(entity_type, entity_id);
             CREATE INDEX idx_trash_items_deleted ON trash_items(deleted_at);",
        )
        .expect("rebuild trash_items at the v9 CHECK");
        strip_v17_columns(&conn);
        conn.pragma_update(None, "user_version", 9i64)
            .expect("stamp v9");
        // One row per type v9 could hold. The snapshot text is not a valid
        // Trash snapshot on purpose: this test is about the table, and the
        // bytes are compared exactly, so any rewrite of them would show.
        conn.execute_batch(
            "INSERT INTO trash_items (id, entity_type, entity_id, snapshot, deleted_at, created_at) VALUES
               (1, 'note',          7, '{\"entity\":{\"id\":7,\"title\":\"note copy\"}}',          '2026-02-01', '2026-02-01'),
               (2, 'task',          8, '{\"entity\":{\"id\":8,\"title\":\"task copy\"}}',          '2026-02-02', '2026-02-02'),
               (3, 'contact',       9, '{\"entity\":{\"id\":9,\"name\":\"contact copy\"}}',        '2026-02-03', '2026-02-03'),
               (4, 'memory',       10, '{\"entity\":{\"id\":10,\"title\":\"memory copy\"}}',      '2026-02-04', '2026-02-04'),
               (5, 'journal_entry', 11, '{\"entity\":{\"id\":11,\"entry_date\":\"2026-02-05\"}}', '2026-02-05', '2026-02-05');",
        )
        .expect("seed representative v9 Trash rows");
        (dir, conn)
    }

    /// Every `trash_items` column, in id order — the comparison the v10 test
    /// makes before and after the step.
    fn trash_rows(conn: &Connection) -> Vec<(i64, String, i64, String, String, String)> {
        conn.prepare(
            "SELECT id, entity_type, entity_id, snapshot, deleted_at, created_at FROM trash_items ORDER BY id",
        )
        .expect("prepare trash read")
        .query_map([], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
            ))
        })
        .expect("query trash rows")
        .collect::<Result<Vec<_>, _>>()
        .expect("collect trash rows")
    }

    #[test]
    fn migration_9_10_widens_the_trash_check_and_keeps_every_row() {
        let (_dir, conn) = seeded_v9("trash-v10-migration");
        let before = trash_rows(&conn);
        assert_eq!(before.len(), 5, "the fixture must be populated");
        // The v9 constraint really refuses a shopping type — otherwise the
        // fixture is not v9 and the test proves nothing.
        assert!(
            conn.execute(
                "INSERT INTO trash_items (entity_type, entity_id, snapshot, deleted_at, created_at)
                 VALUES ('shopping_list', 1, '{}', '2026-02-06', '2026-02-06')",
                [],
            )
            .is_err(),
            "the fixture must start at the v9 CHECK"
        );

        init_schema(&conn).expect("migrate 9 -> 11");

        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, schema::SCHEMA_VERSION);
        // v9 fixtures migrate all the way up: v10 is the Trash step, v11 the
        // aliases, v12 the tombstone GC log.

        assert_eq!(
            trash_rows(&conn),
            before,
            "every Trash row must survive the rebuild byte for byte"
        );

        // The widened CHECK accepts the two shopping types §13.2 needs…
        conn.execute(
            "INSERT INTO trash_items (entity_type, entity_id, snapshot, deleted_at, created_at)
             VALUES ('shopping_list', 3, '{}', '2026-02-06', '2026-02-06')",
            [],
        )
        .expect("a shopping_list conflict copy must be storable");
        conn.execute(
            "INSERT INTO trash_items (entity_type, entity_id, snapshot, deleted_at, created_at)
             VALUES ('shopping_item', 4, '{}', '2026-02-06', '2026-02-06')",
            [],
        )
        .expect("a shopping_item conflict copy must be storable");
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM trash_items"), 7);

        // …and still refuses anything else: widening is not dropping.
        assert!(
            conn.execute(
                "INSERT INTO trash_items (entity_type, entity_id, snapshot, deleted_at, created_at)
                 VALUES ('photo', 1, '{}', '2026-02-07', '2026-02-07')",
                [],
            )
            .is_err(),
            "the CHECK must still name exactly the supported types"
        );

        // The rebuild recreates both indexes, and nothing else moved.
        for index in ["idx_trash_items_entity", "idx_trash_items_deleted"] {
            assert_eq!(
                scalar_i64(
                    &conn,
                    &format!(
                        "SELECT count(*) FROM sqlite_master WHERE type='index' AND name='{index}'"
                    )
                ),
                1,
                "{index} must exist after the rebuild"
            );
        }
        assert_eq!(
            table_count(&conn),
            54,
            "v10 adds no table; v11's alias table, v12's GC log, v15's water_logs, v19's saved_filters, v20's transfers, v21's schedule pair, v22's rule and split tables, v23's target table, v24's four health tables and v26's note versions add fifteen"
        );
    }

    #[test]
    fn migration_14_15_adds_water_logs_without_touching_anything_else() {
        // A v14 database is this build's baseline minus the v15 table. Rebuilding
        // it that way exercises the real step rather than the baseline.
        let (_dir, conn) = open_baseline("migrate-14-15");
        conn.execute_batch(
            "DROP INDEX idx_water_logs_logged_at;
             DROP TABLE water_logs;
             ALTER TABLE contacts DROP COLUMN photo;
             ALTER TABLE contacts DROP COLUMN nickname;
             ALTER TABLE contacts DROP COLUMN title;
             ALTER TABLE contacts DROP COLUMN org;
             INSERT INTO settings (key, value) VALUES ('water-sentinel', 'kept');",
        )
        .expect("strip the v15 and v16 additions");
        strip_v17_columns(&conn);
        strip_v19_table(&conn);
        conn.pragma_update(None, "user_version", 14i64)
            .expect("stamp v14");

        init_schema(&conn).expect("migrate 14 -> 15");

        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, schema::SCHEMA_VERSION);
        assert_eq!(table_count(&conn), 54);
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM settings WHERE key = 'water-sentinel'"
            ),
            1,
            "the step rewrites nothing it did not add"
        );
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM sqlite_master WHERE type='index' AND name='idx_water_logs_logged_at'"
            ),
            1,
            "the range index comes with the table"
        );
        // The row shape and both CHECK-free guarantees that matter: uid is the
        // identity, and a drink of nothing is refused.
        conn.execute(
            "INSERT INTO water_logs (uid, amount_ml, logged_at, created_at) VALUES ('u1', 250, '2026-11-29T08:00', '2026-11-29T08:00')",
            [],
        )
        .expect("a drink lands");
        assert!(
            conn.execute(
                "INSERT INTO water_logs (uid, amount_ml, logged_at, created_at) VALUES ('u1', 300, '2026-11-29T09:00', '2026-11-29T09:00')",
                [],
            )
            .is_err(),
            "uid is the primary key"
        );
        assert!(
            conn.execute(
                "INSERT INTO water_logs (uid, amount_ml, logged_at, created_at) VALUES ('u2', 0, '2026-11-29T09:00', '2026-11-29T09:00')",
                [],
            )
            .is_err(),
            "a drink must be a positive amount"
        );
    }

    #[test]
    fn migration_15_16_adds_the_contact_fields_and_keeps_every_row() {
        // A v15 database is this build's baseline minus the four v16 columns.
        // Stripping them that way exercises the real step rather than the
        // baseline.
        let (_dir, conn) = open_baseline("migrate-15-16");
        conn.execute_batch(
            "ALTER TABLE contacts DROP COLUMN photo;
             ALTER TABLE contacts DROP COLUMN nickname;
             ALTER TABLE contacts DROP COLUMN title;
             ALTER TABLE contacts DROP COLUMN org;
             INSERT INTO contacts (id, name, address, birthday, notes, created_at)
               VALUES (1, 'A Contact', '12 Market Road', '1990-04-18', 'note text', '2026-01-01');
             INSERT INTO contact_channels (id, contact_id, kind, value, is_primary, sort_order)
               VALUES (1, 1, 'phone', '555-0100', 1, 0);
             INSERT INTO settings (key, value) VALUES ('contact-sentinel', 'kept');",
        )
        .expect("strip the v16 additions");
        strip_v17_columns(&conn);
        strip_v19_table(&conn);
        conn.pragma_update(None, "user_version", 15i64)
            .expect("stamp v15");

        init_schema(&conn).expect("migrate 15 -> 16");

        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, schema::SCHEMA_VERSION);
        assert_eq!(table_count(&conn), 54, "adding columns adds no table");
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM settings WHERE key = 'contact-sentinel'"
            ),
            1,
            "the step rewrites nothing it did not add"
        );
        // The existing contact survives with its row untouched, and the four
        // new columns arrive empty rather than NULL.
        assert_eq!(
            scalar_i64(&conn, "SELECT id FROM contacts WHERE name = 'A Contact'"),
            1
        );
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM contacts WHERE address = '12 Market Road' AND birthday = '1990-04-18' AND notes = 'note text'"),
            1,
            "the pre-v16 row reads back unchanged"
        );
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM contacts WHERE org = '' AND title = '' AND nickname = '' AND photo = ''"
            ),
            1,
            "the new columns default to empty, never NULL"
        );
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM contact_channels"),
            1
        );
        // A row the importer writes — every column, or the columns it names —
        // and one that omits the new fields, exactly like a pre-v16 archive.
        conn.execute_batch(
            "INSERT INTO contacts (name, address, birthday, notes, org, title, nickname, photo, created_at)
               VALUES ('Full', '', NULL, '', 'Purple Memo', 'Developer', 'PM', 'data:image/jpeg;base64,AA==', '2026-01-02');
             INSERT INTO contacts (name, address, birthday, notes, created_at)
               VALUES ('Archive', '', NULL, '', '2026-01-03');",
        )
        .expect("both row shapes are storable");
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM contacts WHERE name = 'Full' AND org = 'Purple Memo' AND title = 'Developer' AND nickname = 'PM' AND photo = 'data:image/jpeg;base64,AA=='"
            ),
            1
        );
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM contacts WHERE name = 'Archive' AND org = '' AND title = '' AND nickname = '' AND photo = ''"
            ),
            1,
            "a pre-v16 archive row imports with the new columns empty"
        );
        assert!(
            conn.execute(
                "INSERT INTO contacts (name, org, created_at) VALUES ('null org', NULL, '2026-01-04')",
                [],
            )
            .is_err(),
            "the columns are NOT NULL"
        );
    }

    #[test]
    fn migration_16_17_adds_habit_schedules_and_keeps_every_row() {
        // A v16 database is this build's baseline minus the six v17 columns.
        // Stripping them that way exercises the real step rather than the
        // baseline.
        let (_dir, conn) = open_baseline("migrate-16-17");
        conn.execute_batch(
            "ALTER TABLE habits DROP COLUMN target_amount;
             ALTER TABLE habits DROP COLUMN weekly_target;
             ALTER TABLE habits DROP COLUMN schedule_days;
             ALTER TABLE habits DROP COLUMN schedule_kind;
             ALTER TABLE habit_logs DROP COLUMN amount;
             ALTER TABLE habit_logs DROP COLUMN skipped;
             INSERT INTO habits (id, name, created_at) VALUES (1, 'Read', '2026-01-01');
             INSERT INTO habit_logs (id, habit_id, log_date, done)
               VALUES (1, 1, '2026-01-02', 1);
             INSERT INTO settings (key, value) VALUES ('habit-sentinel', 'kept');",
        )
        .expect("strip the v17 additions");
        strip_v17_columns(&conn);
        strip_v19_table(&conn);
        conn.pragma_update(None, "user_version", 16i64)
            .expect("stamp v16");

        init_schema(&conn).expect("migrate 16 -> 17");

        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, schema::SCHEMA_VERSION);
        assert_eq!(table_count(&conn), 54, "adding columns adds no table");
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM settings WHERE key = 'habit-sentinel'"
            ),
            1,
            "the step rewrites nothing it did not add"
        );
        // A pre-v17 habit is exactly the daily habit it always was, and its
        // check-in is a plain done — never a skip.
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM habits WHERE name = 'Read' AND schedule_kind = 'daily' AND schedule_days = '' AND weekly_target IS NULL AND target_amount = 0"
            ),
            1,
            "the pre-v17 habit reads back as a daily habit"
        );
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM habit_logs WHERE log_date = '2026-01-02' AND done = 1 AND skipped = 0 AND amount = 0"
            ),
            1,
            "a pre-v17 check-in is a plain done, not a skip"
        );
        // A row the importer writes — every column, or the columns it names
        // — and one that omits the new fields, exactly like a pre-v17
        // archive. A skip is storable too: `done = 0` with `skipped = 1`.
        conn.execute_batch(
            "INSERT INTO habits (name, created_at, schedule_kind, schedule_days, weekly_target, target_amount)
               VALUES ('Gym', '2026-01-03', 'weekly', '1,3,5', 3, 20);
             INSERT INTO habits (name, created_at) VALUES ('Archive', '2026-01-04');
             INSERT INTO habit_logs (habit_id, log_date, done, skipped, amount)
               VALUES (2, '2026-01-05', 0, 1, 0);",
        )
        .expect("both row shapes are storable");
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM habits WHERE name = 'Gym' AND schedule_kind = 'weekly' AND schedule_days = '1,3,5' AND weekly_target = 3 AND target_amount = 20"
            ),
            1
        );
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM habits WHERE name = 'Archive' AND schedule_kind = 'daily' AND schedule_days = '' AND weekly_target IS NULL AND target_amount = 0"
            ),
            1,
            "a pre-v17 archive row imports with the new columns defaulted"
        );
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM habit_logs WHERE done = 0 AND skipped = 1"
            ),
            1,
            "a skip is a row that is not a check-in"
        );
        assert!(
            conn.execute(
                "INSERT INTO habits (name, schedule_kind, created_at) VALUES ('null kind', NULL, '2026-01-06')",
                [],
            )
            .is_err(),
            "the columns are NOT NULL"
        );
    }

    #[test]
    fn a_migrated_habits_table_matches_a_fresh_baseline() {
        // The baseline repeats the migrated shape, so the agreement is pinned
        // rather than trusted: the columns and their order must match
        // exactly, for both tables the step touches.
        let (_fresh_dir, fresh) = open_baseline("habits-structure-fresh");
        let (_v16_dir, migrated) = open_baseline("habits-structure-migrated");
        migrated
            .execute_batch(
                "ALTER TABLE habits DROP COLUMN target_amount;
                 ALTER TABLE habits DROP COLUMN weekly_target;
                 ALTER TABLE habits DROP COLUMN schedule_days;
                 ALTER TABLE habits DROP COLUMN schedule_kind;
                 ALTER TABLE habit_logs DROP COLUMN amount;
                 ALTER TABLE habit_logs DROP COLUMN skipped;",
            )
            .expect("strip the v17 columns");
        strip_v17_columns(&migrated);
        strip_v19_table(&migrated);
        strip_v20_schema_additions(&migrated);
        migrated
            .pragma_update(None, "user_version", 16i64)
            .expect("stamp v16");
        init_schema(&migrated).expect("migrate 16 -> 17");
        for table in ["habits", "habit_logs"] {
            let select = format!(
                "SELECT name, type, \"notnull\", dflt_value FROM pragma_table_info('{table}')"
            );
            let read = |conn: &Connection| -> Vec<String> {
                conn.prepare(&select)
                    .expect("columns")
                    .query_map([], |row| {
                        Ok(format!(
                            "{} {} {} {}",
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, i64>(2)?,
                            row.get::<_, Option<String>>(3)?.unwrap_or_default()
                        ))
                    })
                    .expect("read columns")
                    .collect::<Result<Vec<_>, _>>()
                    .expect("collect columns")
            };
            assert_eq!(
                read(&migrated),
                read(&fresh),
                "{table}: a migrated table matches a fresh baseline column for column"
            );
        }
    }

    #[test]
    fn a_migrated_contacts_table_matches_a_fresh_baseline() {
        // The baseline repeats the migrated shape, so the agreement is pinned
        // rather than trusted: the columns and their order must match exactly.
        let (_fresh_dir, fresh) = open_baseline("contacts-structure-fresh");
        let (_v15_dir, migrated) = open_baseline("contacts-structure-migrated");
        migrated
            .execute_batch(
                "ALTER TABLE contacts DROP COLUMN photo;
                 ALTER TABLE contacts DROP COLUMN nickname;
                 ALTER TABLE contacts DROP COLUMN title;
                 ALTER TABLE contacts DROP COLUMN org;",
            )
            .expect("strip the v16 columns");
        strip_v17_columns(&migrated);
        strip_v19_table(&migrated);
        strip_v20_schema_additions(&migrated);
        migrated
            .pragma_update(None, "user_version", 15i64)
            .expect("stamp v15");
        init_schema(&migrated).expect("migrate 15 -> 16");
        let select =
            "SELECT name, type, \"notnull\", dflt_value FROM pragma_table_info('contacts')";
        let fresh_columns: Vec<String> = fresh
            .prepare(select)
            .expect("fresh columns")
            .query_map([], |row| {
                Ok(format!(
                    "{} {} {} {}",
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, Option<String>>(3)?.unwrap_or_default()
                ))
            })
            .expect("read fresh columns")
            .collect::<Result<Vec<_>, _>>()
            .expect("collect fresh columns");
        let migrated_columns: Vec<String> = migrated
            .prepare(select)
            .expect("migrated columns")
            .query_map([], |row| {
                Ok(format!(
                    "{} {} {} {}",
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, Option<String>>(3)?.unwrap_or_default()
                ))
            })
            .expect("read migrated columns")
            .collect::<Result<Vec<_>, _>>()
            .expect("collect migrated columns");
        assert_eq!(fresh_columns, migrated_columns);
        assert!(
            fresh_columns.iter().any(|c| c.starts_with("photo ")),
            "the baseline really carries the v16 columns"
        );
    }

    #[test]
    fn a_migrated_trash_table_matches_a_fresh_baseline() {
        // The baseline repeats the rebuilt DDL (one raw string cannot
        // reference a const), so the agreement is pinned rather than trusted.
        let (_fresh_dir, fresh) = open_baseline("trash-structure-fresh");
        let (_v9_dir, migrated) = seeded_v9("trash-structure-migrated");
        init_schema(&migrated).expect("migrate");
        for name in [
            "trash_items",
            "idx_trash_items_entity",
            "idx_trash_items_deleted",
        ] {
            let a: String = fresh
                .query_row(
                    "SELECT ifnull(sql, '') FROM sqlite_master WHERE name = ?",
                    [name],
                    |r| r.get(0),
                )
                .expect("fresh structure");
            let b: String = migrated
                .query_row(
                    "SELECT ifnull(sql, '') FROM sqlite_master WHERE name = ?",
                    [name],
                    |r| r.get(0),
                )
                .expect("migrated structure");
            assert!(
                !a.is_empty(),
                "{name} is missing from the baseline — the DDL copy drifted"
            );
            assert_eq!(
                normalize_sql(&a),
                normalize_sql(&b),
                "{name} differs between a fresh baseline and a migrated database"
            );
        }
    }

    /// Remove the v11 alias table so a fixture can be an honest pre-v11
    /// database. The index goes first, as with every other subtraction here.
    fn strip_uid_aliases(conn: &Connection) {
        conn.execute_batch(
            "DROP INDEX IF EXISTS idx_sync_uid_aliases_winner;
             DROP TABLE IF EXISTS sync_uid_aliases;",
        )
        .expect("strip the v11 alias table");
    }

    /// Remove the v12 GC log so a fixture can be an honest pre-v12 database.
    fn strip_tombstone_gc_log(conn: &Connection) {
        conn.execute_batch(
            "DROP INDEX IF EXISTS idx_sync_tombstone_gc_log_uid;
             DROP TABLE IF EXISTS sync_tombstone_gc_log;",
        )
        .expect("strip the v12 GC log");
    }

    /// Remove the v13 wallet indexes so a fixture can be an honest pre-v13
    /// database. Every fixture here starts from the current baseline, so a step
    /// that creates an index the baseline already carries would collide.
    fn strip_wallet_indexes(conn: &Connection) {
        conn.execute_batch(
            "DROP INDEX IF EXISTS idx_income_wallet_date;
             DROP INDEX IF EXISTS idx_expense_wallet_date;",
        )
        .expect("strip the v13 wallet indexes");
    }

    /// Remove what the current baseline carries but an older install did not:
    /// the v14 month-day index, the v15 water ledger, the v16 contact
    /// columns and the v19 saved-filter table. The fixtures below all start from the current baseline and step
    /// the schema backwards, so every fresh-install-only addition has to be
    /// undone explicitly — otherwise the migration that introduces it collides
    /// with what is already there.
    ///
    /// The v16 columns are dropped in reverse add order; SQLite allows
    /// `DROP COLUMN` here because no index, trigger or view names them.
    /// Strip the six schema-v17 columns, whatever is still there.
    ///
    /// Idempotent on purpose: a fixture helper that already strips the
    /// newest additions can call this too without a second `DROP COLUMN`
    /// failing, so every older-version database says "no v17 columns" in one
    /// place instead of each test keeping its own copy of the list.
    fn strip_v17_columns(conn: &Connection) {
        let tables: [(&str, &[&str]); 2] = [
            (
                "habits",
                &[
                    "target_amount",
                    "weekly_target",
                    "schedule_days",
                    "schedule_kind",
                ],
            ),
            ("habit_logs", &["amount", "skipped"]),
        ];
        for (table, columns) in tables {
            for column in columns {
                let present: i64 = conn
                    .prepare(&format!(
                        "SELECT count(*) FROM pragma_table_info('{table}') WHERE name = '{column}'"
                    ))
                    .expect("prepare the column probe")
                    .query_row([], |row| row.get(0))
                    .expect("probe the column");
                if present == 0 {
                    continue;
                }
                conn.execute_batch(&format!("ALTER TABLE {table} DROP COLUMN {column}"))
                    .expect("strip a v17 column");
            }
        }
    }

    /// Remove the v19 table from a fixture stepped back to v18 or earlier.
    ///
    /// `saved_filters` is the only table the baseline carries that no pre-v19
    /// database did, and the v19 step creates it — so a fixture that presents
    /// itself as older must not still hold it. Anything older than v19 is also
    /// older than v20, so the newer additions go with it: a database stepped
    /// back must not still hold a table or column a later step creates.
    /// Remove what schema v24 added: the four health tables.
    ///
    /// Idempotent, and called by every fixture stepped back from the baseline,
    /// because a database older than v24 cannot hold these tables — the v24
    /// step creates them, and a fixture that still did would fail the step on
    /// "table already exists" instead of exercising it.
    #[test]
    fn migration_24_25_adds_the_page_text_column_and_indexes_it() {
        // A v24 database has no `ocr_text` and a four-column notes index: the
        // fixture is the current baseline stepped back, stamped 24.
        let dir = TempDir::new("migrate-24-25");
        let key = mint_key_hex().expect("mint key");
        let conn = open_encrypted_db(&dir.db_path(), &key).expect("open encrypted db");
        conn.execute_batch(schema::BASELINE_SQL)
            .expect("apply baseline");
        strip_v25_notes_text(&conn);
        strip_v26_tables(&conn);
        strip_v25_notes_text(&conn);
        strip_v26_tables(&conn);
        conn.pragma_update(None, "user_version", 24i64)
            .expect("stamp v24");
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM pragma_table_info('notes') WHERE name = 'ocr_text'"
            ),
            0,
            "the fixture must start without v25"
        );
        conn.execute_batch(
            "INSERT INTO notes (id, uid, title, content, tags, created_at, updated_at)
             VALUES (7, 'pre-v25-note', 'Groceries', 'milk and tea', '', '2026-12-05', '2026-12-05');",
        )
        .expect("seed a pre-v25 note");
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM notes_fts WHERE notes_fts MATCH 'warranty'"
            ),
            0,
            "the page text is not in the index before the migration"
        );

        init_schema(&conn).expect("migrate 24 -> 25");

        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM pragma_table_info('notes') WHERE name = 'ocr_text'"
            ),
            1,
            "v25 adds the page text to notes"
        );
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM notes"),
            1,
            "the migration rewrites no note"
        );
        assert_eq!(
            scalar_i64(&conn, "SELECT length(ocr_text) FROM notes WHERE id = 7"),
            0,
            "an existing note reads as 'no page text', not NULL"
        );

        // A word that appears ONLY on a photographed page is found by the same
        // index that finds the typing — the point of keeping the text.
        conn.execute_batch("UPDATE notes SET ocr_text = 'warranty valid until 2027' WHERE id = 7;")
            .expect("write page text");
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM notes_fts WHERE notes_fts MATCH 'warranty'"
            ),
            1,
            "the index carries the page text"
        );

        // And the trigger carries it for a note inserted after the migration.
        conn.execute_batch(
            "INSERT INTO notes (id, uid, title, content, tags, created_at, updated_at, ocr_text)
             VALUES (8, 'post-v25-doc', 'Receipt', '', '', '2026-12-05', '2026-12-05', 'total 4500 kyat');",
        )
        .expect("insert a document note");
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM notes_fts WHERE notes_fts MATCH 'kyat'"
            ),
            1,
            "a new note's page text is indexed by the trigger"
        );
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM notes_fts WHERE notes_fts MATCH 'milk'"
            ),
            1,
            "and the note's own writing still is"
        );
    }

    #[test]
    fn migration_25_26_adds_note_versions_and_keeps_every_note() {
        // A v25 database has no versions table: the fixture is the current
        // baseline stepped back, stamped 25.
        let dir = TempDir::new("migrate-25-26");
        let key = mint_key_hex().expect("mint key");
        let conn = open_encrypted_db(&dir.db_path(), &key).expect("open encrypted db");
        conn.execute_batch(schema::BASELINE_SQL)
            .expect("apply baseline");
        strip_v26_tables(&conn);
        conn.pragma_update(None, "user_version", 25i64)
            .expect("stamp v25");
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='note_versions'"
            ),
            0,
            "the fixture must start without v26"
        );
        conn.execute_batch(
            "INSERT INTO notes (id, uid, title, content, tags, created_at, updated_at)
             VALUES (5, 'pre-v26-note', 'Draft', 'the first draft', '', '2026-12-06', '2026-12-06');",
        )
        .expect("seed a pre-v26 note");

        init_schema(&conn).expect("migrate 25 -> 26");

        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='note_versions'"
            ),
            1,
            "v26 creates the version table"
        );
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM notes"),
            1,
            "the migration rewrites no note"
        );
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM note_versions"),
            0,
            "an existing note has no history until it is next saved"
        );
        // The snapshot is JSON by CHECK, so anything else is refused by the
        // database itself rather than by a caller that forgot to validate.
        conn.execute_batch(
            "INSERT INTO note_versions (note_uid, snapshot, saved_at)
             VALUES ('pre-v26-note', '{\"title\":\"Draft\",\"content\":\"older words\",\"tags\":\"\"}', '2026-12-06T10:00:00');",
        )
        .expect("a version stores a JSON snapshot");
        assert!(
            conn.execute_batch(
                "INSERT INTO note_versions (note_uid, snapshot, saved_at)
                 VALUES ('pre-v26-note', 'not json', '2026-12-06T10:00:00');",
            )
            .is_err(),
            "a snapshot that is not JSON is refused"
        );
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM note_versions"),
            1,
            "the refusal wrote nothing"
        );
    }

    /// Undo v26: the note-version table and its index.
    fn strip_v26_tables(conn: &Connection) {
        conn.execute_batch(
            "DROP INDEX IF EXISTS idx_note_versions_note;
             DROP TABLE IF EXISTS note_versions;",
        )
        .expect("strip the v26 note-version table");
    }

    fn strip_v24_tables(conn: &Connection) {
        conn.execute_batch(
            "DROP INDEX IF EXISTS idx_mood_logs_date;
             DROP INDEX IF EXISTS idx_medication_doses_due;
             DROP INDEX IF EXISTS idx_health_logs_date;
             DROP TABLE IF EXISTS medication_doses;
             DROP TABLE IF EXISTS mood_logs;
             DROP TABLE IF EXISTS medications;
             DROP TABLE IF EXISTS health_logs;",
        )
        .expect("strip the v24 health tables");
    }

    /// Undo v25: the page-text column and the fifth index column.
    ///
    /// A v24 fixture has to be a real v24 database, and `notes_fts` cannot be
    /// narrowed in place — so the index and its triggers are rebuilt at the
    /// four-column v19 shape, exactly the way `MIGRATION_24_25` widens them.
    /// The column itself goes by REBUILDING `notes` at its v24 shape, because
    /// SQLCipher's build refuses `ALTER TABLE … DROP COLUMN` outright with
    /// "incomplete input" — the same wall `strip_v20_wallet_columns` hit.
    /// Nothing references `notes` by foreign key, so the swap is safe.
    fn strip_v25_notes_text(conn: &Connection) {
        // The fixture's OWN triggers are read first and put back afterwards: a
        // v1 fixture carries the older, wider `notes_fts_au` (no `UPDATE OF`),
        // and a fixture must be the database of its version, not a blend.
        let triggers: Vec<(String, String)> = conn
            .prepare(
                "SELECT name, sql FROM sqlite_master
                 WHERE type = 'trigger' AND name LIKE 'notes_fts_%' AND sql IS NOT NULL",
            )
            .expect("prepare the trigger read")
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .expect("read the triggers")
            .map(|row| row.expect("trigger row"))
            .collect();
        let index_ddl: String = conn
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'notes_fts'",
                [],
                |row| row.get(0),
            )
            .expect("read the notes index DDL");
        conn.execute_batch(
            "DROP TRIGGER IF EXISTS notes_fts_ai;
             DROP TRIGGER IF EXISTS notes_fts_ad;
             DROP TRIGGER IF EXISTS notes_fts_au;
             DROP TABLE IF EXISTS notes_fts;",
        )
        .expect("drop the v25 notes index");

        // SQLCipher's build has no `DROP COLUMN` at all — it answers "incomplete
        // input" even for a single statement — so the table is rebuilt from its
        // own DDL with the column's line (and the comment above it) removed,
        // and the rows copied across by name. Whatever shape this fixture's
        // `notes` has (a v6 one has no `uid`) comes through untouched.
        let ddl: String = conn
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'notes'",
                [],
                |row| row.get(0),
            )
            .expect("read the notes DDL");
        let v24 = rename_table_ddl(&strip_column_from_ddl(&ddl, "ocr_text"), "notes_v24");
        let columns: Vec<String> = conn
            .prepare("SELECT name FROM pragma_table_info('notes') WHERE name <> 'ocr_text'")
            .expect("prepare the column list")
            .query_map([], |row| row.get(0))
            .expect("read the column list")
            .map(|name| name.expect("column name"))
            .collect();
        let list = columns.join(", ");
        conn.execute_batch(&format!(
            "{v24};
             INSERT INTO notes_v24 ({list}) SELECT {list} FROM notes;
             DROP TABLE notes;
             ALTER TABLE notes_v24 RENAME TO notes;"
        ))
        .expect("rebuild notes at its v24 shape");

        // The index is rebuilt from ITS OWN DDL too, one column narrower: a v18
        // fixture still uses the default tokenizer and a v1 fixture an older
        // trigger, and neither should be replaced by the current shape. Notes
        // are empty at this point (a fixture seeds them after the strip), so
        // there is nothing to re-index — the restored triggers fill the index
        // as the fixture's own inserts arrive.
        conn.execute_batch(&strip_column_from_ddl(&index_ddl, "ocr_text"))
            .expect("rebuild the pre-v25 notes index");
        // Back to the shape the fixture had. A v25 trigger names the column
        // this fixture just lost, so it is left out: migration 24 -> 25 is what
        // re-creates that one.
        for (_, sql) in triggers {
            if !sql.contains("ocr_text") {
                conn.execute_batch(&sql).expect("restore a pre-v25 trigger");
            }
        }
    }

    /// The same `CREATE TABLE` text under a different table name.
    ///
    /// `sqlite_master` quotes the name (`CREATE TABLE "notes"`), so a plain
    /// string replace misses it and the rebuild would try to create a second
    /// `notes`.
    fn rename_table_ddl(ddl: &str, new_name: &str) -> String {
        let Some(start) = ddl.find("CREATE TABLE") else {
            return ddl.to_string();
        };
        let after = start + "CREATE TABLE".len();
        let rest = &ddl[after..];
        let indent = rest.len() - rest.trim_start().len();
        let body = &rest[indent..];
        let end = body
            .find(|c: char| c == '(' || c.is_whitespace())
            .unwrap_or(body.len());
        format!("{}CREATE TABLE {new_name}{}", &ddl[..start], &body[end..])
    }

    /// A `CREATE TABLE` text with one column's line (and its comment) removed.
    ///
    /// Test-module only: it exists so a fixture can step the current baseline
    /// back to an earlier column set on a build that cannot drop a column. The
    /// trailing comma the removal leaves behind goes too, when the column was
    /// last — otherwise SQLite would see `,` before `)`.
    fn strip_column_from_ddl(ddl: &str, column: &str) -> String {
        let mut lines: Vec<String> = ddl.lines().map(str::to_string).collect();
        let Some(index) = lines
            .iter()
            .position(|line| line.trim_start().starts_with(column))
        else {
            return ddl.to_string();
        };
        lines.remove(index);
        let mut cursor = index;
        while cursor > 0 {
            let is_comment = lines
                .get(cursor - 1)
                .is_some_and(|line| line.trim_start().starts_with("--"));
            if !is_comment {
                break;
            }
            lines.remove(cursor - 1);
            cursor -= 1;
        }
        if let Some(last) = lines
            .iter()
            .rposition(|line| line.trim_end().ends_with(','))
        {
            let closing_comes_next = lines[last + 1..]
                .iter()
                .find(|line| !line.trim().is_empty())
                .is_some_and(|line| line.trim_start().starts_with(')'));
            if closing_comes_next {
                lines[last] = lines[last].trim_end().trim_end_matches(',').to_string();
            }
        }
        lines.join("\n")
    }

    fn strip_v19_table(conn: &Connection) {
        conn.execute_batch("DROP TABLE IF EXISTS saved_filters;")
            .expect("strip the v19 saved-filter table");
        strip_v20_schema_additions(conn);
    }

    fn strip_newest_schema_additions(conn: &Connection) {
        conn.execute_batch(
            "DROP INDEX IF EXISTS idx_memories_month_day;
             DROP INDEX IF EXISTS idx_water_logs_logged_at;
             DROP INDEX IF EXISTS idx_entry_splits_category;
             DROP INDEX IF EXISTS idx_entry_splits_entry;
             DROP INDEX IF EXISTS idx_entry_splits_uid;
             DROP INDEX IF EXISTS idx_entry_rules_match;
             DROP INDEX IF EXISTS idx_entry_rules_uid;
             DROP TABLE IF EXISTS entry_splits;
             DROP TABLE IF EXISTS entry_rules;
             DROP INDEX IF EXISTS idx_schedule_drafts_status;
             DROP INDEX IF EXISTS idx_schedule_drafts_uid;
             DROP INDEX IF EXISTS idx_schedules_uid;
             DROP TABLE IF EXISTS schedule_drafts;
             DROP TABLE IF EXISTS schedules;
             DROP TABLE IF EXISTS water_logs;
             DROP TABLE IF EXISTS saved_filters;
             ALTER TABLE contacts DROP COLUMN photo;
             ALTER TABLE contacts DROP COLUMN nickname;
             ALTER TABLE contacts DROP COLUMN title;
             ALTER TABLE contacts DROP COLUMN org;",
        )
        .expect("strip the v14 index, the v15 water ledger, v16 contact columns and the v19 saved filters");
        strip_v20_schema_additions(conn);
        strip_v17_columns(conn);
    }

    /// Remove what v20, v21 and v22 added: the rule and split tables, the
    /// schedule pair, the transfer table and the two wallet columns.
    ///
    /// Idempotent, so a fixture that already stepped past an older version can
    /// call it beside `strip_v19_table` and only the first call finds anything.
    fn strip_v20_schema_additions(conn: &Connection) {
        conn.execute_batch(
            "DROP INDEX IF EXISTS idx_category_targets_uid;
             DROP TABLE IF EXISTS category_targets;
             DROP INDEX IF EXISTS idx_entry_splits_category;
             DROP INDEX IF EXISTS idx_entry_splits_entry;
             DROP INDEX IF EXISTS idx_entry_splits_uid;
             DROP INDEX IF EXISTS idx_entry_rules_match;
             DROP INDEX IF EXISTS idx_entry_rules_uid;
             DROP TABLE IF EXISTS entry_splits;
             DROP TABLE IF EXISTS entry_rules;
             DROP INDEX IF EXISTS idx_schedule_drafts_status;
             DROP INDEX IF EXISTS idx_schedule_drafts_uid;
             DROP INDEX IF EXISTS idx_schedules_uid;
             DROP TABLE IF EXISTS schedule_drafts;
             DROP TABLE IF EXISTS schedules;
             DROP INDEX IF EXISTS idx_transfers_from;
             DROP INDEX IF EXISTS idx_transfers_to;
             DROP INDEX IF EXISTS idx_transfers_uid;
             DROP TABLE IF EXISTS transfers;",
        )
        .expect("strip the v20 transfer table and the v21/v22 tables");
        strip_v20_wallet_columns(conn);
        strip_v24_tables(conn);
        strip_v25_notes_text(conn);
        strip_v26_tables(conn);
    }

    /// Remove the v20 wallet columns from a fixture stepped back to v19 or
    /// earlier, by rebuilding the table at its v19 shape.
    ///
    /// A rebuild rather than two `DROP COLUMN` steps: SQLCipher's build
    /// refuses the second drop with "incomplete input", and the fixture's job
    /// is to look like an older install, not to exercise a SQLite edge. The
    /// children (`income_entries`, `expense_entries`, `transfers`, …) name
    /// `wallets` throughout, so the table is recreated under a temporary
    /// name and renamed back while foreign keys are unenforced — which is
    /// what keeps their rows and their keys intact.
    ///
    /// Idempotent like [`strip_v17_columns`] for the same reason: two
    /// fixture helpers may both call it and only the first may find a column.
    fn strip_v20_wallet_columns(conn: &Connection) {
        let present: i64 = conn
            .prepare("SELECT count(*) FROM pragma_table_info('wallets') WHERE name = 'kind'")
            .expect("prepare the wallet column probe")
            .query_row([], |row| row.get(0))
            .expect("probe the wallet column");
        if present == 0 {
            return;
        }
        // A pre-v7 fixture has already lost `uid` (`strip_uid_columns`), so
        // the rebuild names only the columns the fixture still holds.
        let has_uid: i64 = conn
            .prepare("SELECT count(*) FROM pragma_table_info('wallets') WHERE name = 'uid'")
            .expect("prepare the uid probe")
            .query_row([], |row| row.get(0))
            .expect("probe the uid column");
        let (column, columns, index) = if has_uid == 1 {
            (
                "uid        TEXT,",
                "id, uid, name, created_at",
                "CREATE UNIQUE INDEX idx_wallets_uid ON wallets(uid);",
            )
        } else {
            ("", "id, name, created_at", "")
        };
        conn.execute_batch(&format!(
            "PRAGMA foreign_keys = OFF;
             CREATE TABLE wallets_v19 (
               id         INTEGER PRIMARY KEY,
               {column}
               name       TEXT NOT NULL UNIQUE,
               created_at TEXT NOT NULL
             );
             INSERT INTO wallets_v19 ({columns}) SELECT {columns} FROM wallets;
             DROP TABLE wallets;
             ALTER TABLE wallets_v19 RENAME TO wallets;
             {index}
             PRAGMA foreign_keys = ON;"
        ))
        .expect("strip the v20 wallet columns");
    }

    /// `EXPLAIN QUERY PLAN` for `sql`, one `detail` line per node, joined.
    ///
    /// A plan describes the shape a statement is compiled to, not the rows it
    /// finds: it is the same on an empty fixture and on a decade of entries,
    /// which is what makes "this query seeks" testable without timing it.
    fn query_plan(conn: &Connection, sql: &str) -> String {
        let mut statement = conn
            .prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
            .expect("prepare the query plan");
        statement
            .query_map([], |row| row.get::<_, String>(3))
            .expect("run the query plan")
            .collect::<Result<Vec<_>, _>>()
            .expect("collect the query plan")
            .join(" | ")
    }

    /// A database that looks exactly like a version-12 install: the current
    /// baseline minus the v13 wallet indexes, stamped 12.
    fn seeded_v12(tag: &str) -> (TempDir, Connection) {
        let dir = TempDir::new(tag);
        let key = mint_key_hex().expect("mint key");
        let conn = open_encrypted_db(&dir.db_path(), &key).expect("open encrypted db");
        conn.execute_batch(schema::BASELINE_SQL)
            .expect("apply baseline");
        strip_wallet_indexes(&conn);
        strip_newest_schema_additions(&conn);
        strip_v17_columns(&conn);
        conn.pragma_update(None, "user_version", 12i64)
            .expect("stamp v12");
        (dir, conn)
    }

    /// A database that looks exactly like a version-13 install: the current
    /// baseline minus the v14 month-day index, stamped 13. The wallet indexes
    /// stay — they are what v13 added, and this fixture is past that step.
    fn seeded_v13(tag: &str) -> (TempDir, Connection) {
        let dir = TempDir::new(tag);
        let key = mint_key_hex().expect("mint key");
        let conn = open_encrypted_db(&dir.db_path(), &key).expect("open encrypted db");
        conn.execute_batch(schema::BASELINE_SQL)
            .expect("apply baseline");
        strip_newest_schema_additions(&conn);
        strip_v17_columns(&conn);
        conn.pragma_update(None, "user_version", 13i64)
            .expect("stamp v13");
        conn.execute_batch(
            "INSERT INTO memories (title, memory_date, note, created_at)
               VALUES ('Pre-v14 memory', '2026-02-14', 'body', '2026-02-14'),
                      ('Another year', '2025-02-14', 'body', '2025-02-14'),
                      ('Other day', '2026-02-15', 'body', '2026-02-15');",
        )
        .expect("seed pre-v14 memories");
        (dir, conn)
    }

    #[test]
    fn migration_12_to_13_adds_the_wallet_indexes_and_touches_no_row() {
        let (_dir, conn) = seeded_v12("migrate-12-13");
        // The fixture really is v12: neither index exists to be found.
        for name in ["idx_income_wallet_date", "idx_expense_wallet_date"] {
            assert_eq!(
                scalar_i64(
                    &conn,
                    &format!(
                        "SELECT count(*) FROM sqlite_master WHERE type='index' AND name='{name}'"
                    )
                ),
                0,
                "the fixture must start at v12"
            );
        }

        init_schema(&conn).expect("migrate 12 -> 13");

        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, schema::SCHEMA_VERSION);
        assert_eq!(table_count(&conn), 54, "an index is not a table");
        for name in ["idx_income_wallet_date", "idx_expense_wallet_date"] {
            assert_eq!(
                scalar_i64(
                    &conn,
                    &format!(
                        "SELECT count(*) FROM sqlite_master WHERE type='index' AND name='{name}'"
                    )
                ),
                1,
                "{name} must exist after the migration"
            );
        }
        // The seeded ledger is untouched, and each table still answers the
        // query the index exists for.
        assert!(
            scalar_i64(&conn, "SELECT count(*) FROM wallets") > 0,
            "the seeded wallets survive"
        );
        assert!(
            query_plan(
                &conn,
                "SELECT COALESCE(SUM(amount_cents), 0) FROM income_entries WHERE wallet_id = 1"
            )
            .contains("idx_income_wallet_date"),
            "the migrated database seeks the ledger, exactly like a fresh one"
        );
    }

    #[test]
    fn migration_13_to_14_adds_the_month_day_index_and_keeps_every_row() {
        let (_dir, conn) = seeded_v13("migrate-13-14");
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM sqlite_master WHERE type='index' AND name='idx_memories_month_day'"
            ),
            0,
            "the fixture must start at v13"
        );
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM memories"),
            3,
            "the fixture carries rows for the plan below"
        );

        init_schema(&conn).expect("migrate 13 -> 14");

        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, schema::SCHEMA_VERSION);
        assert_eq!(table_count(&conn), 54, "an index is not a table");
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM sqlite_master WHERE type='index' AND name='idx_memories_month_day'"
            ),
            1,
            "the v14 index must exist after the migration"
        );
        // An index is additive: every memory is still there, and the card's
        // query now seeks.
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM memories"), 3);
        let plan = query_plan(
            &conn,
            "SELECT * FROM memories WHERE substr(memory_date, 6, 5) = '02-14' ORDER BY memory_date",
        );
        assert!(plan.contains("idx_memories_month_day"), "plan: {plan}");
    }

    #[test]
    fn on_this_day_seeks_without_changing_the_row_shape() {
        // `memories.ts::onThisDay`, spelled exactly as the repository spells it:
        // an expression index is matched by the expression, so this is also the
        // test that catches a rewrite of the predicate.
        let (_dir, conn) = open_baseline("on-this-day-plan");
        let sql =
            "SELECT * FROM memories WHERE substr(memory_date, 6, 5) = '02-14' ORDER BY memory_date";
        let plan = query_plan(&conn, sql);
        assert!(plan.contains("idx_memories_month_day"), "plan: {plan}");
        assert!(!plan.contains("SCAN memories"), "still a scan: {plan}");
        // The fix is an INDEX, not a column: `SELECT *` must return the row as
        // the backup payload exports it, with no derived column to write back.
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM pragma_table_info('memories') WHERE name = 'month_day'"
            ),
            0,
            "the month-day is indexed, never stored on the row"
        );
    }

    #[test]
    fn due_date_order_comes_from_the_index_not_a_sort() {
        // "Dated first, undated last" used to be written `due_date IS NULL,
        // due_date`: the same order, but an expression cannot come out of an
        // index, so every read built a temp B-tree over the whole table. The
        // column form with `NULLS LAST` is the same order in index form (F7).
        let (_dir, conn) = open_baseline("due-date-order-plans");
        for (sql, index) in [
            (
                "SELECT * FROM tasks WHERE done = 0 ORDER BY due_date NULLS LAST, id",
                "idx_tasks_due",
            ),
            (
                "SELECT * FROM tasks ORDER BY due_date NULLS LAST, id",
                "idx_tasks_due",
            ),
            (
                "SELECT * FROM payables WHERE paid = 0 ORDER BY due_date NULLS LAST, id",
                "idx_payables_paid_due",
            ),
        ] {
            let plan = query_plan(&conn, sql);
            assert!(plan.contains(index), "{sql}\nplan: {plan}");
            assert!(!plan.contains("TEMP B-TREE"), "{sql} still sorts: {plan}");
        }
    }

    #[test]
    fn wallet_ledger_queries_seek_instead_of_scanning() {
        // The statements `budget.ts` actually issues: the balance pair, the
        // per-wallet list the share ticker reads, the wallet ledger's first
        // page and the delete check.
        let (_dir, conn) = open_baseline("wallet-index-plans");
        for (sql, index) in [
            (
                "SELECT (SELECT SUM(amount_cents) FROM income_entries WHERE wallet_id = 1), (SELECT SUM(amount_cents) FROM expense_entries WHERE wallet_id = 1)",
                "idx_income_wallet_date",
            ),
            (
                "SELECT w.id, (SELECT SUM(amount_cents) FROM expense_entries WHERE wallet_id = w.id) FROM wallets w",
                "idx_expense_wallet_date",
            ),
            (
                "SELECT id, amount_cents FROM income_entries WHERE wallet_id = 1 ORDER BY entry_date DESC, id DESC LIMIT 50",
                "idx_income_wallet_date",
            ),
            (
                "SELECT count(*) FROM expense_entries WHERE wallet_id = 1",
                "idx_expense_wallet_date",
            ),
        ] {
            let plan = query_plan(&conn, sql);
            assert!(plan.contains(index), "{sql}\nplan: {plan}");
            assert!(
                !plan.contains("SCAN income_entries") && !plan.contains("SCAN expense_entries"),
                "{sql} still scans the ledger: {plan}"
            );
        }
        // Covering, not merely seeking: a balance reads `amount_cents` out of
        // the index and never visits the row, which is what the measured
        // difference between the two- and four-column forms turned on.
        for sql in [
            "SELECT COALESCE(SUM(amount_cents), 0) FROM income_entries WHERE wallet_id = 1",
            "SELECT COALESCE(SUM(amount_cents), 0) FROM expense_entries WHERE wallet_id = 1",
            "SELECT count(*) FROM expense_entries WHERE wallet_id = 1",
        ] {
            let plan = query_plan(&conn, sql);
            assert!(plan.contains("COVERING INDEX"), "{sql}\nplan: {plan}");
        }
        // The ledger's order comes out of the index, so the first page is not
        // sorted as well as sought.
        assert!(
            !query_plan(
                &conn,
                "SELECT id FROM expense_entries WHERE wallet_id = 1 ORDER BY entry_date DESC, id DESC LIMIT 50"
            )
            .contains("TEMP B-TREE"),
            "the wallet ledger must not sort what the index already orders"
        );
    }

    /// A populated version-10 database: the shipped baseline minus the v11
    /// aliases table (and its index), stamped 10, holding real sync storage —
    /// a peer, an outbox row, a tombstone and a row stamp. The rows are the
    /// point: a migration against empty tables proves nothing about what it
    /// preserved.
    fn seeded_v10(tag: &str) -> (TempDir, Connection) {
        let dir = TempDir::new(tag);
        let key = mint_key_hex().expect("mint key");
        let conn = open_encrypted_db(&dir.db_path(), &key).expect("open encrypted db");
        conn.execute_batch(schema::BASELINE_SQL)
            .expect("apply baseline");
        strip_uid_aliases(&conn);
        strip_tombstone_gc_log(&conn);
        strip_wallet_indexes(&conn);
        strip_newest_schema_additions(&conn);
        conn.execute_batch(
            "INSERT INTO notes (uid, title, content, tags, created_at, updated_at)
               VALUES ('22222222-2222-4222-8222-222222222222', 'Pre-v11 note', 'body', '', '2026-01-01', '2026-01-01');
             INSERT INTO sync_row_stamps (entity_table, entity_uid, counter, device_id, op_id, field_stamps, updated_at)
               VALUES ('notes', '22222222-2222-4222-8222-222222222222', 3,
                       (SELECT device_id FROM sync_state WHERE id = 1), 'op-3', '{}', '2026-01-01');
             INSERT INTO sync_outbox (device_id, seq, op_id, entity_table, entity_uid, op, base_counter, counter, field_stamps, payload, created_at)
               VALUES ((SELECT device_id FROM sync_state WHERE id = 1), 1, 'op-out', 'notes',
                       '22222222-2222-4222-8222-222222222222', 'create', 0, 3, '{}',
                       '{\"title\":\"Pre-v11 note\"}', '2026-01-01');
             INSERT INTO sync_peers (device_id, pairing_id, display_name, generation, cursor_in, cursor_out, created_at)
               VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'pair-1', 'phone', 1, 1, 0, '2026-01-01');
             INSERT INTO sync_tombstones (entity_table, entity_uid, counter, device_id, op_id, deleted_at)
               VALUES ('tasks', '33333333-3333-4333-8333-333333333333', 2,
                       (SELECT device_id FROM sync_state WHERE id = 1), 'op-del', '2026-01-01');",
        )
        .expect("strip v11");
        strip_v17_columns(&conn);
        conn.pragma_update(None, "user_version", 10i64)
            .expect("stamp v10");
        (dir, conn)
    }

    #[test]
    fn migration_10_to_11_adds_the_uid_alias_table_and_keeps_the_sync_storage() {
        let (_dir, conn) = seeded_v10("migrate-10-11");
        // The fixture has to really be v10: an alias write has nowhere to land.
        assert!(
            conn.execute(
                "INSERT INTO sync_uid_aliases (entity_table, loser_uid, winner_uid, updated_at)
                 VALUES ('notes', 'a', 'b', '2026-01-01')",
                [],
            )
            .is_err(),
            "the fixture must start at v10"
        );

        init_schema(&conn).expect("migrate 10 -> 11");

        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, schema::SCHEMA_VERSION);
        // The fixture is v10, so this walks the v11 and v12 steps as well —
        // everything the fixture held has to survive both.
        assert_eq!(table_count(&conn), 54);

        // The new table starts empty — nothing before v11 ever folded — and is
        // usable, with the self-alias a CHECK refusal rather than a row.
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM sync_uid_aliases"),
            0
        );
        conn.execute(
            "INSERT INTO sync_uid_aliases (entity_table, loser_uid, winner_uid, updated_at)
             VALUES ('collections', 'loser', 'winner', '2026-02-01')",
            [],
        )
        .expect("the v11 table accepts an alias");
        assert!(
            conn.execute(
                "INSERT INTO sync_uid_aliases (entity_table, loser_uid, winner_uid, updated_at)
                 VALUES ('collections', 'same', 'same', '2026-02-01')",
                [],
            )
            .is_err(),
            "a uid cannot be its own loser"
        );

        // Everything the fixture held is still there, row for row.
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM notes"), 1);
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM sync_outbox"), 1);
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM sync_row_stamps"), 1);
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM sync_tombstones"), 1);
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM sync_peers"), 1);
    }

    #[test]
    fn a_migrated_alias_table_matches_a_fresh_baseline() {
        let (_fresh_dir, fresh) = open_baseline("alias-structure-fresh");
        let (_v10_dir, migrated) = seeded_v10("alias-structure-migrated");
        init_schema(&migrated).expect("migrate");
        for name in ["sync_uid_aliases", "idx_sync_uid_aliases_winner"] {
            let a: String = fresh
                .query_row(
                    "SELECT ifnull(sql, '') FROM sqlite_master WHERE name = ?",
                    [name],
                    |r| r.get(0),
                )
                .expect("fresh structure");
            let b: String = migrated
                .query_row(
                    "SELECT ifnull(sql, '') FROM sqlite_master WHERE name = ?",
                    [name],
                    |r| r.get(0),
                )
                .expect("migrated structure");
            assert!(
                !a.is_empty(),
                "{name} is missing from the baseline — the DDL copy drifted"
            );
            assert_eq!(
                normalize_sql(&a),
                normalize_sql(&b),
                "{name} differs between a fresh baseline and a migrated database"
            );
        }
    }

    /// A populated version-11 database: the shipped baseline minus the v12 GC
    /// log (and its index), stamped 11, holding real sync storage — a peer, an
    /// outbox row, a tombstone, a row stamp and an alias. The rows are the
    /// point: a migration against empty tables proves nothing about what it
    /// preserved.
    fn seeded_v11(tag: &str) -> (TempDir, Connection) {
        let dir = TempDir::new(tag);
        let key = mint_key_hex().expect("mint key");
        let conn = open_encrypted_db(&dir.db_path(), &key).expect("open encrypted db");
        conn.execute_batch(schema::BASELINE_SQL)
            .expect("apply baseline");
        strip_tombstone_gc_log(&conn);
        strip_wallet_indexes(&conn);
        strip_newest_schema_additions(&conn);
        conn.execute_batch(
            "INSERT INTO notes (uid, title, content, tags, created_at, updated_at)
               VALUES ('22222222-2222-4222-8222-222222222222', 'Pre-v12 note', 'body', '', '2026-01-01', '2026-01-01');
             INSERT INTO sync_row_stamps (entity_table, entity_uid, counter, device_id, op_id, field_stamps, updated_at)
               VALUES ('notes', '22222222-2222-4222-8222-222222222222', 3,
                       (SELECT device_id FROM sync_state WHERE id = 1), 'op-3', '{}', '2026-01-01');
             INSERT INTO sync_outbox (device_id, seq, op_id, entity_table, entity_uid, op, base_counter, counter, field_stamps, payload, created_at)
               VALUES ((SELECT device_id FROM sync_state WHERE id = 1), 1, 'op-out', 'notes',
                       '22222222-2222-4222-8222-222222222222', 'create', 0, 3, '{}',
                       '{\"title\":\"Pre-v12 note\"}', '2026-01-01');
             INSERT INTO sync_peers (device_id, pairing_id, display_name, generation, cursor_in, cursor_out, created_at)
               VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'pair-1', 'phone', 1, 1, 0, '2026-01-01');
             INSERT INTO sync_tombstones (entity_table, entity_uid, counter, device_id, op_id, deleted_at)
               VALUES ('tasks', '33333333-3333-4333-8333-333333333333', 2,
                       (SELECT device_id FROM sync_state WHERE id = 1), 'op-del', '2026-01-01');
             INSERT INTO sync_uid_aliases (entity_table, loser_uid, winner_uid, updated_at)
               VALUES ('collections', 'loser-uid', 'winner-uid', '2026-01-01');",
        )
        .expect("seed the v11 fixture");
        strip_v17_columns(&conn);
        conn.pragma_update(None, "user_version", 11i64)
            .expect("stamp v11");
        (dir, conn)
    }

    #[test]
    fn migration_11_to_12_adds_the_gc_log_and_keeps_everything() {
        let (_dir, conn) = seeded_v11("migrate-11-12");
        // The fixture has to really be v11: a GC-log write has nowhere to land.
        assert!(
            conn.execute(
                "INSERT INTO sync_tombstone_gc_log
                   (entity_table, entity_uid, counter, device_id, op_id, pruned_at)
                 VALUES ('notes', 'a', 1, 'device', 'op', '2026-01-01')",
                [],
            )
            .is_err(),
            "the fixture must start at v11"
        );

        init_schema(&conn).expect("migrate 11 -> 12");

        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, schema::SCHEMA_VERSION);
        assert_eq!(table_count(&conn), 54);

        // The new table starts empty — nothing before v12 ever pruned a
        // tombstone — and is usable, with one row per record.
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM sync_tombstone_gc_log"),
            0,
            "a migration invents no GC history"
        );
        conn.execute(
            "INSERT INTO sync_tombstone_gc_log
               (entity_table, entity_uid, counter, device_id, op_id, pruned_at)
             VALUES ('notes', 'p', 4, 'device', 'op', '2026-02-01')",
            [],
        )
        .expect("the v12 table accepts a logged delete");
        assert!(
            conn.execute(
                "INSERT INTO sync_tombstone_gc_log
                   (entity_table, entity_uid, counter, device_id, op_id, pruned_at)
                 VALUES ('notes', 'p', 5, 'device', 'op-2', '2026-02-02')",
                [],
            )
            .is_err(),
            "one row per record, not one per prune"
        );

        // Everything the fixture held is still there, row for row.
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM notes"), 1);
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM sync_outbox"), 1);
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM sync_row_stamps"), 1);
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM sync_tombstones"), 1);
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM sync_peers"), 1);
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM sync_uid_aliases"),
            1
        );
    }

    #[test]
    fn a_migrated_gc_log_matches_a_fresh_baseline() {
        let (_fresh_dir, fresh) = open_baseline("gc-log-structure-fresh");
        let (_v11_dir, migrated) = seeded_v11("gc-log-structure-migrated");
        init_schema(&migrated).expect("migrate");
        for name in ["sync_tombstone_gc_log", "idx_sync_tombstone_gc_log_uid"] {
            let a: String = fresh
                .query_row(
                    "SELECT ifnull(sql, '') FROM sqlite_master WHERE name = ?",
                    [name],
                    |r| r.get(0),
                )
                .expect("fresh structure");
            let b: String = migrated
                .query_row(
                    "SELECT ifnull(sql, '') FROM sqlite_master WHERE name = ?",
                    [name],
                    |r| r.get(0),
                )
                .expect("migrated structure");
            assert!(
                !a.is_empty(),
                "{name} is missing from the baseline — the DDL copy drifted"
            );
            assert_eq!(
                normalize_sql(&a),
                normalize_sql(&b),
                "{name} differs between a fresh baseline and a migrated database"
            );
        }
    }

    /// SQLite records the DDL as it was typed, so two textually different but
    /// equivalent definitions compare equal here and not in `assert_eq!`. Comments
    /// are dropped too: the two copies of this DDL sit under different explanatory
    /// comments, and only the DDL itself has to agree.
    fn normalize_sql(sql: &str) -> String {
        // A table rebuilt by migration is renamed with a quoted identifier,
        // so `sqlite_master` keeps the quotes the fresh baseline never had.
        // The quoting is not the structure under test.
        sql.replace('"', "")
            .lines()
            .filter(|line| !line.trim_start().starts_with("--"))
            .flat_map(|line| line.split_whitespace())
            .collect::<Vec<_>>()
            .join(" ")
    }

    #[test]
    fn a_failed_migration_rolls_back_and_keeps_the_old_version() {
        let (_dir, conn) = seeded_v1("rollback");
        // The obstacle a real user could hit: an unrelated table already
        // sitting on the name the migration needs.
        conn.execute_batch("CREATE TABLE inbox_items (id INTEGER PRIMARY KEY)")
            .expect("plant the obstacle");
        let err = init_schema(&conn).expect_err("the migration must fail");
        assert!(
            err.contains("rolled back"),
            "the failure must name the rollback: {err}"
        );
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(
            version, 1,
            "a failed step must leave the old version stamped"
        );
        // And it must have changed nothing: the obstacle is still the
        // stranger it was, with none of the real columns.
        let columns = scalar_i64(
            &conn,
            "SELECT count(*) FROM pragma_table_info('inbox_items')",
        );
        assert_eq!(columns, 1, "the planted table must be untouched");
        // 29 v1 tables plus the planted stranger; the real one never appeared.
        assert_eq!(table_count(&conn), 30);
    }

    #[test]
    fn a_failed_migration_can_be_retried_once_the_obstacle_is_gone() {
        let (_dir, conn) = seeded_v1("retry");
        conn.execute_batch("CREATE TABLE inbox_items (id INTEGER PRIMARY KEY)")
            .expect("plant the obstacle");
        assert!(init_schema(&conn).is_err());
        conn.execute_batch("DROP TABLE inbox_items")
            .expect("clear the obstacle");
        init_schema(&conn).expect("the retry must succeed");
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, schema::SCHEMA_VERSION);
        assert_eq!(table_count(&conn), 54);
    }

    #[test]
    fn a_database_newer_than_this_build_is_refused_without_writing() {
        let (_dir, conn) = seeded_v1("newer");
        // A database from a hypothetical later build: stamped ahead of us, with
        // a table this build has never heard of.
        conn.execute_batch("CREATE TABLE future_feature (id INTEGER PRIMARY KEY)")
            .expect("plant a future table");
        conn.pragma_update(None, "user_version", schema::SCHEMA_VERSION + 1)
            .expect("stamp a future version");
        let tables_before = table_count(&conn);

        let err = init_schema(&conn).expect_err("a newer database must be refused");
        assert!(err.contains("newer"), "unexpected error: {err}");
        assert!(
            err.contains("downgrading"),
            "the refusal must say that downgrading is unsupported: {err}"
        );
        // Nothing was written: the version is untouched and no migration ran.
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, schema::SCHEMA_VERSION + 1);
        assert_eq!(
            table_count(&conn),
            tables_before,
            "no table was added or dropped"
        );
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM sqlite_master WHERE name = 'inbox_items'"
            ),
            0,
            "the migration must not have run"
        );
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM sqlite_master WHERE name = 'links'"
            ),
            0,
            "not even the newest migration ran"
        );
    }

    #[test]
    fn an_older_build_refuses_a_migrated_database_copy() {
        // downgrading across a schema migration is unsupported, and it
        // has to be tested on a COPY of a real migrated database rather than
        // asserted from reading the code. The legacy rule below is the pre-
        // The original `init_schema` behaviour: it knew exactly one version and
        // refused everything else.
        fn legacy_v1_would_open(conn: &Connection) -> Result<(), String> {
            let version: i64 = conn
                .pragma_query_value(None, "user_version", |row| row.get(0))
                .map_err(|e| e.to_string())?;
            if version > 1 {
                return Err(format!(
                    "DB user_version {version} is newer than supported 1; refusing to touch it"
                ));
            }
            Ok(())
        }

        let dir = TempDir::new("downgrade");
        let key = mint_key_hex().expect("mint key");
        {
            let conn = open_encrypted_db(&dir.db_path(), &key).expect("open");
            conn.execute_batch(schema::BASELINE_SQL).expect("baseline");
            conn.execute_batch(
                "DROP INDEX idx_links_a;
                 DROP INDEX idx_links_b;
                 DROP TABLE links;
                 DROP INDEX idx_trash_items_entity;
                 DROP INDEX idx_trash_items_deleted;
                 DROP TABLE trash_items;
                 DROP INDEX idx_inbox_items_status;
                 DROP TABLE inbox_items;
                 DROP INDEX idx_photo_refs_unique;
                 DROP INDEX idx_reminders_fired_at;
                 DROP INDEX idx_notes_browse;
                 DROP INDEX idx_photos_created;
                 DROP INDEX idx_memories_date;
                 DROP INDEX idx_habit_logs_date;
                 DROP INDEX idx_income_cat_date;
                 DROP INDEX idx_expense_cat_date;
                 DROP INDEX idx_jobs_shop;
                 DROP INDEX idx_payables_paid_due;
                 DROP INDEX idx_shopping_order;
                 DROP TRIGGER notes_fts_au;
                 CREATE TRIGGER notes_fts_au AFTER UPDATE ON notes BEGIN
                   UPDATE notes_fts
                   SET title = new.title,
                       content = new.content,
                       tags = new.tags,
                       folder = COALESCE((SELECT name FROM collections WHERE id = new.collection_id), '')
                   WHERE rowid = new.id;
                 END;",
            )
            .expect("strip v2+");
            strip_uid_columns(&conn);
            // A pre-v8 fixture must not keep the v8 tables the baseline now
            // carries, or the real 7 -> 8 step collides with them.
            strip_sync_storage(&conn);
            strip_wallet_indexes(&conn);
            strip_newest_schema_additions(&conn);
            strip_v17_columns(&conn);
            conn.pragma_update(None, "user_version", 1i64)
                .expect("stamp v1");
            conn.execute_batch(
                "INSERT INTO collections (id, name, created_at) VALUES (7, 'marker', '2026-01-01');",
            )
            .expect("seed a marker row the refusal must not touch");
            init_schema(&conn).expect("migrate to the current version");
            // Checkpoint so the copy below carries every committed row.
            conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
                .expect("checkpoint");
        }

        // The copy is what gets handed to the "older binary".
        let copy = dir.0.join("migrated-copy.db");
        std::fs::copy(dir.db_path(), &copy).expect("copy the migrated database");
        let old_app = open_encrypted_db(&copy, &key).expect("open the copy");
        let err = legacy_v1_would_open(&old_app).expect_err("v1 must refuse a newer database");
        assert!(err.contains("newer than supported 1"), "unexpected: {err}");

        // The refusal wrote nothing: still at the current version, still the
        // rows, still no rows invented by a half-run migration.
        let version: i64 = old_app
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, schema::SCHEMA_VERSION);
        assert_eq!(scalar_i64(&old_app, "SELECT count(*) FROM inbox_items"), 0);
        assert_eq!(
            scalar_i64(&old_app, "SELECT count(*) FROM collections WHERE id = 7"),
            1,
            "the marker row must survive the refusal untouched"
        );
    }

    #[test]
    fn the_inbox_table_refuses_what_it_should() {
        let (_dir, conn) = open_baseline("inbox-ddl");
        // Capture must have something in it.
        for bad in ["", "   ", "\n\t "] {
            let err = conn.execute(
                "INSERT INTO inbox_items (body, created_at) VALUES (?1, '2026-01-01')",
                [bad],
            );
            assert!(err.is_err(), "whitespace-only body {bad:?} must be refused");
        }
        conn.execute(
            "INSERT INTO inbox_items (body, created_at) VALUES ('a thought', '2026-01-01')",
            [],
        )
        .expect("a real capture is accepted");
        // A converted row must name its target...
        assert!(
            conn.execute(
                "UPDATE inbox_items SET status = 'converted' WHERE id = 1",
                [],
            )
            .is_err(),
            "converted without a target must be refused"
        );
        conn.execute(
            "UPDATE inbox_items SET status = 'converted', converted_type = 'note', converted_id = 7 WHERE id = 1",
            [],
        )
        .expect("converted with a target is accepted");
        // ...and an archived row must not.
        assert!(
            conn.execute(
                "UPDATE inbox_items SET status = 'archived', converted_type = 'note', converted_id = 7 WHERE id = 1",
                [],
            )
            .is_err(),
            "archived rows must not carry a target"
        );
        assert!(
            conn.execute("UPDATE inbox_items SET status = 'weird' WHERE id = 1", [],)
                .is_err(),
            "an unknown status must be refused"
        );
        assert!(
            conn.execute(
                "UPDATE inbox_items SET converted_type = 'calendar' WHERE id = 1",
                [],
            )
            .is_err(),
            "an unknown target type must be refused"
        );
    }

    /// A database that looks exactly like a version-2 install: the current
    /// baseline with everything version 3+ added removed again, stamped 2, and
    /// carrying the rows a real user would have by then.
    fn seeded_v2(tag: &str) -> (TempDir, Connection) {
        let dir = TempDir::new(tag);
        let key = mint_key_hex().expect("mint key");
        let conn = open_encrypted_db(&dir.db_path(), &key).expect("open encrypted db");
        conn.execute_batch(schema::BASELINE_SQL)
            .expect("apply baseline");
        conn.execute_batch(
            "DROP INDEX idx_links_a;
             DROP INDEX idx_links_b;
             DROP TABLE links;
             DROP INDEX idx_trash_items_entity;
             DROP INDEX idx_trash_items_deleted;
             DROP TABLE trash_items;
             DROP INDEX idx_photo_refs_unique;
             DROP INDEX idx_reminders_fired_at;
             DROP INDEX idx_notes_browse;
             DROP INDEX idx_photos_created;
             DROP INDEX idx_memories_date;
             DROP INDEX idx_habit_logs_date;
             DROP INDEX idx_income_cat_date;
             DROP INDEX idx_expense_cat_date;
             DROP INDEX idx_jobs_shop;
             DROP INDEX idx_payables_paid_due;
             DROP INDEX idx_shopping_order;
             DROP TRIGGER notes_fts_au;
             CREATE TRIGGER notes_fts_au AFTER UPDATE ON notes BEGIN
               UPDATE notes_fts
               SET title = new.title,
                   content = new.content,
                   tags = new.tags,
                   folder = COALESCE((SELECT name FROM collections WHERE id = new.collection_id), '')
               WHERE rowid = new.id;
             END;",
        )
        .expect("strip v3 additions");
        strip_uid_columns(&conn);
        // A pre-v8 fixture must not keep the v8 tables the baseline now
        // carries, or the real 7 -> 8 step collides with them.
        strip_sync_storage(&conn);
        strip_wallet_indexes(&conn);
        strip_newest_schema_additions(&conn);
        strip_v17_columns(&conn);
        conn.pragma_update(None, "user_version", 2i64)
            .expect("stamp v2");
        conn.execute_batch(
            "INSERT INTO collections (id, name, created_at) VALUES (1, 'Work', '2026-01-01');
             INSERT INTO notes (id, title, content, tags, collection_id, pinned, archived, created_at, updated_at)
               VALUES (1, 'Kept', 'a v2 note', '', 1, 0, 0, '2026-01-01', '2026-01-01'),
                      (2, 'Archived one', 'still here', '', NULL, 0, 1, '2026-01-01', '2026-01-01');
             INSERT INTO tasks (id, title, due_date, done, repeat, note, created_at)
               VALUES (1, 'v2 task', NULL, 0, 'none', '', '2026-01-01');
             INSERT INTO contacts (id, name, address, birthday, notes, created_at)
               VALUES (1, 'v2 Contact', '', NULL, '', '2026-01-01');
             INSERT INTO inbox_items (body, status, created_at) VALUES ('a capture', 'open', '2026-01-01');",
        )
        .expect("seed representative v2 rows");
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, 2, "the fixture must be a v2 database");
        (dir, conn)
    }

    fn seeded_v3(tag: &str) -> (TempDir, Connection) {
        let dir = TempDir::new(tag);
        let key = mint_key_hex().expect("mint key");
        let conn = open_encrypted_db(&dir.db_path(), &key).expect("open encrypted db");
        conn.execute_batch(schema::BASELINE_SQL)
            .expect("apply baseline");
        conn.execute_batch(
            "DROP INDEX idx_trash_items_entity;
             DROP INDEX idx_trash_items_deleted;
             DROP TABLE trash_items;
             DROP INDEX idx_photo_refs_unique;
             DROP INDEX idx_reminders_fired_at;
             DROP INDEX idx_notes_browse;
             DROP INDEX idx_photos_created;
             DROP INDEX idx_memories_date;
             DROP INDEX idx_habit_logs_date;
             DROP INDEX idx_income_cat_date;
             DROP INDEX idx_expense_cat_date;
             DROP INDEX idx_jobs_shop;
             DROP INDEX idx_payables_paid_due;
             DROP INDEX idx_shopping_order;
             DROP TRIGGER notes_fts_au;
             CREATE TRIGGER notes_fts_au AFTER UPDATE ON notes BEGIN
               UPDATE notes_fts
               SET title = new.title,
                   content = new.content,
                   tags = new.tags,
                   folder = COALESCE((SELECT name FROM collections WHERE id = new.collection_id), '')
               WHERE rowid = new.id;
             END;",
        )
        .expect("strip v4 addition");
        strip_uid_columns(&conn);
        // A pre-v8 fixture must not keep the v8 tables the baseline now
        // carries, or the real 7 -> 8 step collides with them.
        strip_sync_storage(&conn);
        strip_wallet_indexes(&conn);
        strip_newest_schema_additions(&conn);
        strip_v17_columns(&conn);
        conn.pragma_update(None, "user_version", 3i64)
            .expect("stamp v3");
        (dir, conn)
    }

    #[test]
    fn a_v3_database_migrates_to_the_current_version_and_matches_the_baseline() {
        let (_dir, migrated) = seeded_v3("trash-migration");
        let (_fresh_dir, fresh) = open_baseline("trash-baseline");
        init_schema(&migrated).expect("migrate 3 -> 4");
        assert_eq!(table_count(&migrated), 54);
        for name in [
            "trash_items",
            "idx_trash_items_entity",
            "idx_trash_items_deleted",
            "idx_notes_browse",
            "idx_photos_created",
            "idx_memories_date",
            "idx_habit_logs_date",
            "idx_income_cat_date",
            "idx_expense_cat_date",
            "idx_jobs_shop",
            "idx_payables_paid_due",
            "idx_shopping_order",
        ] {
            let fresh_sql: String = fresh
                .query_row(
                    "SELECT ifnull(sql, '') FROM sqlite_master WHERE name = ?",
                    [name],
                    |row| row.get(0),
                )
                .expect("fresh structure");
            let migrated_sql: String = migrated
                .query_row(
                    "SELECT ifnull(sql, '') FROM sqlite_master WHERE name = ?",
                    [name],
                    |row| row.get(0),
                )
                .expect("migrated structure");
            assert_eq!(
                normalize_sql(&fresh_sql),
                normalize_sql(&migrated_sql),
                "{name} differs between fresh baseline and migration"
            );
        }
    }

    /// A database that looks exactly like a version-4 install (the first
    /// release): the current baseline with the two version-5 indexes removed
    /// again, stamped 4, and holding the duplicate `photo_refs` rows the
    /// unconstrained table allowed.
    fn seeded_v4(tag: &str) -> (TempDir, Connection) {
        let dir = TempDir::new(tag);
        let key = mint_key_hex().expect("mint key");
        let conn = open_encrypted_db(&dir.db_path(), &key).expect("open encrypted db");
        conn.execute_batch(schema::BASELINE_SQL)
            .expect("apply baseline");
        conn.execute_batch(
            "DROP INDEX idx_photo_refs_unique;
             DROP INDEX idx_reminders_fired_at;
             DROP INDEX idx_notes_browse;
             DROP INDEX idx_photos_created;
             DROP INDEX idx_memories_date;
             DROP INDEX idx_habit_logs_date;
             DROP INDEX idx_income_cat_date;
             DROP INDEX idx_expense_cat_date;
             DROP INDEX idx_jobs_shop;
             DROP INDEX idx_payables_paid_due;
             DROP INDEX idx_shopping_order;
             DROP TRIGGER notes_fts_au;
             CREATE TRIGGER notes_fts_au AFTER UPDATE ON notes BEGIN
               UPDATE notes_fts
               SET title = new.title,
                   content = new.content,
                   tags = new.tags,
                   folder = COALESCE((SELECT name FROM collections WHERE id = new.collection_id), '')
               WHERE rowid = new.id;
             END;",
        )
        .expect("strip v5 additions");
        strip_uid_columns(&conn);
        // A pre-v8 fixture must not keep the v8 tables the baseline now
        // carries, or the real 7 -> 8 step collides with them.
        strip_sync_storage(&conn);
        strip_wallet_indexes(&conn);
        strip_newest_schema_additions(&conn);
        strip_v17_columns(&conn);
        conn.pragma_update(None, "user_version", 4i64)
            .expect("stamp v4");
        conn.execute_batch(
            "INSERT INTO photos (id, rel_path, sha256, ext, size_bytes, taken_date, note, created_at)
               VALUES (1, 'photos/a.jpg', 'sha', 'jpg', 10, NULL, '', '2026-01-01');
             INSERT INTO photo_refs (id, photo_id, entity_type, entity_id)
               VALUES (10, 1, 'note', 1),
                      (11, 1, 'note', 1),
                      (12, 1, 'note', 2);",
        )
        .expect("seed duplicate refs");
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, 4, "the fixture must be a v4 database");
        (dir, conn)
    }

    #[test]
    fn a_v4_database_migrates_to_v5_and_de_duplicates_photo_refs() {
        let (_dir, migrated) = seeded_v4("phase9-migration");
        let (_fresh_dir, fresh) = open_baseline("phase9-baseline");
        init_schema(&migrated).expect("migrate 4 -> 5");

        let version: i64 = migrated
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, schema::SCHEMA_VERSION);

        // The duplicate collapses onto the oldest row; the distinct link is
        // kept, so de-duplication never costs a user a real association.
        let mut statement = migrated
            .prepare("SELECT id, entity_id FROM photo_refs ORDER BY id")
            .expect("prepare photo_refs read");
        let rows: Vec<(i64, i64)> = statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .expect("read photo_refs")
            .collect::<Result<_, _>>()
            .expect("collect photo_refs");
        drop(statement);
        assert_eq!(rows, vec![(10, 1), (12, 2)]);

        // From now on SQLite refuses the duplicate, not just the page.
        assert!(
            migrated
                .execute(
                    "INSERT INTO photo_refs (photo_id, entity_type, entity_id) VALUES (1, 'note', 1)",
                    [],
                )
                .is_err(),
            "a duplicate photo reference must be refused by the schema"
        );

        for name in ["idx_photo_refs_unique", "idx_reminders_fired_at"] {
            let fresh_sql: String = fresh
                .query_row(
                    "SELECT ifnull(sql, '') FROM sqlite_master WHERE name = ?",
                    [name],
                    |row| row.get(0),
                )
                .expect("fresh structure");
            let migrated_sql: String = migrated
                .query_row(
                    "SELECT ifnull(sql, '') FROM sqlite_master WHERE name = ?",
                    [name],
                    |row| row.get(0),
                )
                .expect("migrated structure");
            assert!(!fresh_sql.is_empty(), "{name} missing from the baseline");
            assert_eq!(
                normalize_sql(&fresh_sql),
                normalize_sql(&migrated_sql),
                "{name} differs between fresh baseline and migration"
            );
        }
    }

    #[test]
    fn a_failed_trash_migration_rolls_back_and_can_be_retried() {
        let (_dir, conn) = seeded_v3("trash-rollback");
        conn.execute_batch("CREATE TABLE trash_items (id INTEGER PRIMARY KEY)")
            .expect("plant migration obstacle");
        let error = init_schema(&conn).expect_err("migration should fail");
        assert!(error.contains("rolled back"), "unexpected error: {error}");
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read version");
        assert_eq!(version, 3);
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM pragma_table_info('trash_items')"
            ),
            1,
            "the obstruction remains untouched"
        );
        conn.execute_batch("DROP TABLE trash_items")
            .expect("remove migration obstacle");
        init_schema(&conn).expect("retry succeeds");
        assert_eq!(table_count(&conn), 54);
    }

    #[test]
    fn a_v2_database_migrates_to_the_current_version_and_keeps_everything() {
        let (_dir, conn) = seeded_v2("migrate-v4");
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='links'"
            ),
            0,
            "the fixture starts without links"
        );

        init_schema(&conn).expect("migrate 2 -> 3 -> 4");

        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, schema::SCHEMA_VERSION);
        assert_eq!(table_count(&conn), 54);
        // Everything version 2 held is still there, including what the v2
        // migration added — a v2 database is one that already had the capture inbox.
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM notes"), 2);
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM tasks"), 1);
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM contacts"), 1);
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM inbox_items"), 1);
        assert_eq!(
            scalar_i64(&conn, "SELECT archived FROM notes WHERE id = 2"),
            1,
            "an archived note stays archived"
        );
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM wallets"), 5);
    }

    #[test]
    fn a_v1_database_walks_every_step_in_order() {
        // The real upgrade path for someone on the pre-capture release: 1 -> 2
        // -> 3 -> 4, one transaction per step.
        let (_dir, conn) = seeded_v1("walk-1-to-4");
        init_schema(&conn).expect("migrate 1 -> 2 -> 3 -> 4");
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, schema::SCHEMA_VERSION);
        assert_eq!(table_count(&conn), 54);
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM sqlite_master WHERE name='inbox_items'"
            ),
            1
        );
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM sqlite_master WHERE name='links'"
            ),
            1
        );
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM sqlite_master WHERE name='trash_items'"
            ),
            1
        );
        // A second run changes nothing.
        init_schema(&conn).expect("second run is a no-op");
        assert_eq!(table_count(&conn), 54);
    }

    #[test]
    fn a_failed_links_migration_rolls_back_and_retries() {
        let (_dir, conn) = seeded_v2("links-rollback");
        conn.execute_batch("CREATE TABLE links (id INTEGER PRIMARY KEY)")
            .expect("plant the obstacle");
        let err = init_schema(&conn).expect_err("the migration must fail");
        assert!(err.contains("rolled back"), "unexpected error: {err}");
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, 2, "a failed step keeps the old version");
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM pragma_table_info('links')"),
            1,
            "the planted table is untouched"
        );
        conn.execute_batch("DROP TABLE links").expect("clear it");
        init_schema(&conn).expect("the retry succeeds");
        assert_eq!(table_count(&conn), 54);
    }

    #[test]
    fn a_migrated_links_table_matches_a_fresh_baseline() {
        let (_fresh_dir, fresh) = open_baseline("links-structure-fresh");
        let (_v2_dir, migrated) = seeded_v2("links-structure-migrated");
        init_schema(&migrated).expect("migrate");
        for name in ["links", "idx_links_a", "idx_links_b"] {
            let a: String = fresh
                .query_row(
                    "SELECT ifnull(sql, '') FROM sqlite_master WHERE name = ?",
                    [name],
                    |r| r.get(0),
                )
                .expect("fresh");
            let b: String = migrated
                .query_row(
                    "SELECT ifnull(sql, '') FROM sqlite_master WHERE name = ?",
                    [name],
                    |r| r.get(0),
                )
                .expect("migrated");
            assert_eq!(
                normalize_sql(&a),
                normalize_sql(&b),
                "{name} differs between a fresh baseline and a migrated database"
            );
        }
    }

    #[test]
    fn the_links_table_refuses_what_it_should() {
        let (_dir, conn) = open_baseline("links-ddl");
        let ok = "INSERT INTO links (kind, type_a, id_a, type_b, id_b, created_at)
                  VALUES ('related', ?, ?, ?, ?, '2026-10-19')";
        // Canonical order first: 'contact' < 'note' < 'task' by BINARY.
        conn.execute(ok, ["contact", "1", "note", "1"])
            .expect("contact before note is canonical");
        conn.execute(ok, ["note", "2", "note", "3"])
            .expect("same type, ascending id");
        // The same relationship again, in either direction, is one row.
        assert!(
            conn.execute(ok, ["contact", "1", "note", "1"]).is_err(),
            "a duplicate pair must be refused"
        );
        assert!(
            conn.execute(
                "INSERT INTO links (kind, type_a, id_a, type_b, id_b, created_at)
                 VALUES ('related', 'note', 1, 'contact', 1, '2026-10-19')",
                []
            )
            .is_err(),
            "the reverse of an existing pair is the same relationship"
        );
        // An entity related to itself is not a relationship.
        assert!(
            conn.execute(ok, ["note", "5", "note", "5"]).is_err(),
            "a self-link must be refused"
        );
        // Non-canonical storage is refused at the storage layer, not only in TS.
        assert!(
            conn.execute(ok, ["task", "1", "contact", "1"]).is_err(),
            "an out-of-order pair must be refused"
        );
        // Unknown kinds and types, and non-positive ids.
        assert!(
            conn.execute(
                "INSERT INTO links (kind, type_a, id_a, type_b, id_b, created_at)
                 VALUES ('parent', 'note', 1, 'task', 1, '2026-10-19')",
                []
            )
            .is_err(),
            "an unknown kind must be refused"
        );
        assert!(
            conn.execute(
                "INSERT INTO links (kind, type_a, id_a, type_b, id_b, created_at)
                 VALUES ('related', 'journal', 1, 'task', 1, '2026-10-19')",
                []
            )
            .is_err(),
            "an unlinkable type must be refused"
        );
        for bad_id in ["0", "-3"] {
            assert!(
                conn.execute(ok, ["contact", bad_id, "note", "9"]).is_err(),
                "id {bad_id} must be refused"
            );
        }
        // A link row is not a foreign key, so this insert SUCCEEDS: endpoint
        // existence is the application's rule, checked in one statement by
        // `entityLinks.ts`. Pinned here so the absence is a fact, not a
        // surprise in a later phase.
        conn.execute(ok, ["contact", "999", "task", "999"])
            .expect("endpoint existence is not the table's job to enforce");
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM links"), 3);
    }

    #[test]
    fn links_can_be_found_from_either_end() {
        let (_dir, conn) = open_baseline("links-index");
        conn.execute(
            "INSERT INTO links (kind, type_a, id_a, type_b, id_b, created_at)
             VALUES ('related', 'note', 1, 'task', 7, '2026-10-19')",
            [],
        )
        .expect("link note 1 <-> task 7");
        for sql in [
            "SELECT id_b FROM links WHERE type_a = 'note' AND id_a = 1",
            "SELECT id_a FROM links WHERE type_b = 'task' AND id_b = 7",
        ] {
            let found: i64 = conn.query_row(sql, [], |r| r.get(0)).expect(sql);
            assert!(found > 0, "a relationship must be reachable from both ends");
        }
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM sqlite_master WHERE name = 'idx_links_a'"
            ),
            1
        );
        assert_eq!(
            scalar_i64(
                &conn,
                "SELECT count(*) FROM sqlite_master WHERE name = 'idx_links_b'"
            ),
            1
        );
    }

    #[test]
    fn foreign_keys_and_checks_enforced() {
        let (_dir, conn) = open_baseline("fk");
        // FK: expense entry naming a nonexistent wallet must fail.
        let fk_err = conn.execute(
            "INSERT INTO expense_entries
               (amount_cents, category_id, wallet_id, entry_date, created_at)
             VALUES (1500, 1, 99999, '2026-10-09', '2026-10-09')",
            [],
        );
        assert!(fk_err.is_err(), "FK violation must be rejected");
        // CHECK: non-positive money must fail.
        let check_err = conn.execute(
            "INSERT INTO expense_entries
               (amount_cents, category_id, wallet_id, entry_date, created_at)
             VALUES (-5, 1, 1, '2026-10-09', '2026-10-09')",
            [],
        );
        assert!(check_err.is_err(), "CHECK violation must be rejected");
        // Happy path with seeds (wallet 1 + category 1 exist).
        conn.execute(
            "INSERT INTO expense_entries
               (amount_cents, category_id, wallet_id, entry_date, created_at)
             VALUES (1500, 1, 1, '2026-10-09', '2026-10-09')",
            [],
        )
        .expect("valid insert");
    }

    #[test]
    fn settings_table_is_usable() {
        let (_dir, conn) = open_baseline("settings");
        execute(
            &conn,
            "INSERT INTO settings(key, value) VALUES (?1, ?2)",
            &[json!("theme"), json!("dark")],
        )
        .expect("insert setting");
        execute(
            &conn,
            "INSERT INTO settings(key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            &[json!("theme"), json!("light")],
        )
        .expect("upsert setting");
        let rows = query_rows(
            &conn,
            "SELECT value FROM settings WHERE key = ?1",
            &[json!("theme")],
        )
        .expect("read setting");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].get("value"), Some(&json!("light")));
    }

    // -- notes_fts triggers (title/content/tags/folder) --------------------

    #[test]
    fn notes_fts_triggers_track_insert_update_delete() {
        let (_dir, conn) = open_baseline("fts");
        execute(
            &conn,
            "INSERT INTO collections (name, created_at) VALUES (?1, ?2)",
            &[json!("Ideas"), json!("2026-10-09")],
        )
        .expect("insert collection");
        execute(
            &conn,
            "INSERT INTO notes (title, content, tags, collection_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, 1, '2026-10-09', '2026-10-09')",
            &[
                json!("Grocery budget"),
                json!("buy purple yams"),
                json!("money,food"),
            ],
        )
        .expect("insert note");

        let count = |term: &str| -> i64 {
            scalar_i64(
                &conn,
                &format!("SELECT count(*) FROM notes_fts WHERE notes_fts MATCH '{term}'"),
            )
        };
        assert_eq!(count("yams"), 1, "content indexed");
        assert_eq!(count("money"), 1, "tags indexed");
        assert_eq!(count("ideas"), 1, "folder (collection name) indexed");
        assert_eq!(count("budget"), 1, "title indexed");

        execute(
            &conn,
            "UPDATE notes SET title = 'Grocery plan' WHERE id = 1",
            &[],
        )
        .expect("update note");
        assert_eq!(count("budget"), 0, "old title token dropped");
        assert_eq!(count("plan"), 1, "new title token indexed");

        conn.execute("DELETE FROM notes WHERE id = 1", [])
            .expect("delete note");
        assert_eq!(count("plan"), 0, "delete removes fts row");
        assert_eq!(count("yams"), 0);
    }

    // -- db_batch atomicity, transactions, parameter binding ----------------

    /// Audit M5: a batch can no longer be unbounded. The check runs before
    /// BEGIN, so this costs one vector, not 250 000 executes.
    #[test]
    fn db_batch_refuses_more_statements_than_one_batch_may_hold() {
        let (_dir, conn) = open_baseline("batch-cap");
        let statements: Vec<BatchStatement> = (0..=MAX_BATCH_STATEMENTS)
            .map(|_| BatchStatement {
                sql: "SELECT 1".to_string(),
                params: Vec::new(),
            })
            .collect();
        let error = batch(&conn, &statements).expect_err("over the statement cap");
        assert!(
            error.contains(&MAX_BATCH_STATEMENTS.to_string()),
            "the refusal names the cap: {error}"
        );
        assert!(
            conn.is_autocommit(),
            "a refused batch never opened a transaction"
        );
        // Exactly at the cap is allowed: the limit is a ceiling, not a ban.
        assert!(batch_limit_error(MAX_BATCH_STATEMENTS).is_none());
        assert!(batch_limit_error(MAX_BATCH_STATEMENTS + 1).is_some());
    }

    /// Audit M5: the byte ceiling is a boundary too, not only the row one.
    #[test]
    fn query_bytes_are_capped_exactly_at_the_limit() {
        assert!(query_limit_error(0, MAX_QUERY_BYTES).is_none());
        assert!(query_limit_error(0, MAX_QUERY_BYTES + 1).is_some());
        assert!(query_limit_error(MAX_QUERY_ROWS, 0).is_none());
        assert!(query_limit_error(MAX_QUERY_ROWS + 1, 0).is_some());
    }

    /// The estimate behind every cap: close to the encoded size, never far
    /// below it, and exact on strings and numbers.
    #[test]
    fn json_size_tracks_the_encoded_length() {
        for value in [
            json!(null),
            json!(true),
            json!(-42),
            json!("hello"),
            json!([1, 2, 3]),
            json!({"a": "b", "c": [true, null]}),
        ] {
            let encoded = serde_json::to_string(&value).expect("encode");
            let estimated = json_size(&value);
            assert!(
                estimated >= encoded.len() - 1 && estimated <= encoded.len() + 8,
                "{encoded} is {} bytes, estimated {estimated}",
                encoded.len()
            );
        }
    }

    /// Audit M5: a read with no LIMIT over a large table is refused, not built.
    #[test]
    fn db_query_refuses_more_rows_than_one_read_may_hold() {
        let (_dir, conn) = open_baseline("query-cap");
        let sql = format!(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i <= {}) \
             SELECT i FROM n",
            MAX_QUERY_ROWS + 1
        );
        let error = query_rows(&conn, &sql, &[]).expect_err("over the row cap");
        assert!(
            error.contains(&MAX_QUERY_ROWS.to_string()),
            "the refusal names the cap: {error}"
        );
        // Exactly at the cap still answers: the limit is a ceiling, not a ban.
        // `i < cap` yields exactly `cap` rows: the recursive step also emits
        // one row past the last `i` the filter admits.
        let at_cap = format!(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < {MAX_QUERY_ROWS}) \
             SELECT i FROM n"
        );
        assert_eq!(
            query_rows(&conn, &at_cap, &[]).expect("at the cap").len(),
            MAX_QUERY_ROWS
        );
    }

    #[test]
    fn db_batch_is_atomic() {
        let (_dir, conn) = open_baseline("batch");
        let good = BatchStatement {
            sql: "INSERT INTO settings(key, value) VALUES (?1, ?2)".to_string(),
            params: vec![json!("k1"), json!("v1")],
        };
        // Duplicate keys inside one statement -> UNIQUE violation mid-batch.
        let bad = BatchStatement {
            sql: "INSERT INTO settings(key, value) VALUES ('dup', 'x'), ('dup', 'y')".to_string(),
            params: vec![],
        };
        let err = batch(&conn, &[good.clone(), bad]).expect_err("batch must fail");
        assert!(err.contains("rolled back"), "unexpected error: {err}");
        let rows = scalar_i64(&conn, "SELECT count(*) FROM settings");
        assert_eq!(rows, 0, "failed batch must leave no rows behind");

        // A clean batch commits everything.
        batch(
            &conn,
            &[
                good,
                BatchStatement {
                    sql: "INSERT INTO settings(key, value) VALUES (?1, ?2)".to_string(),
                    params: vec![json!("k2"), json!("v2")],
                },
            ],
        )
        .expect("clean batch commits");
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM settings"), 2);
    }

    #[test]
    fn manual_transaction_commit_and_rollback() {
        let (_dir, conn) = open_baseline("tx");
        conn.execute_batch("CREATE TABLE t (v TEXT NOT NULL)")
            .expect("scratch table");

        // Rollback discards.
        begin_tx(&conn).expect("begin");
        conn.execute("INSERT INTO t(v) VALUES ('gone')", [])
            .unwrap();
        rollback_tx(&conn).expect("rollback");
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM t"), 0);

        // Commit keeps.
        begin_tx(&conn).expect("begin");
        conn.execute("INSERT INTO t(v) VALUES ('kept')", [])
            .unwrap();
        commit_tx(&conn).expect("commit");
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM t"), 1);

        // Nested begin is rejected by SQLite itself.
        begin_tx(&conn).expect("begin");
        assert!(begin_tx(&conn).is_err(), "nested begin must fail");
        rollback_tx(&conn).expect("cleanup rollback");

        // Commit/rollback without a transaction fail.
        assert!(commit_tx(&conn).is_err());
        assert!(rollback_tx(&conn).is_err());

        // A batch's own statements run inside the batch's transaction, so a
        // transaction-control statement smuggled into `execute` or any batch
        // statement is refused (the `txn_open` state machine).
        // `batch` while a manual transaction is already open is refused by
        // `db_batch` in commands.rs (flag check, not reachable here); at this
        // layer the equivalent guard is: an open manual transaction makes a
        // second BEGIN fail, and a COMMIT smuggled through `execute` is
        // rejected before it can close the manual transaction behind the
        // flag's back.
        begin_tx(&conn).expect("begin");
        let err = execute(&conn, "COMMIT", &[]).expect_err("COMMIT must be refused");
        assert!(err.contains("not allowed"), "unexpected error: {err}");
        assert!(begin_tx(&conn).is_err(), "manual txn still open");
        rollback_tx(&conn).expect("cleanup rollback");
    }

    // -- E12: the break-glass reconcile ----------------------------------

    #[test]
    fn reconcile_rolls_back_a_real_transaction_for_real() {
        // E12: `db_reset_txn` used to clear only the flag, leaving SQLite's
        // transaction open — later writes would join it and vanish on close.
        // The reconcile must actually end the transaction SQLite's side.
        let (_dir, conn) = open_baseline("reconcile-open");
        conn.execute_batch("CREATE TABLE t (v TEXT NOT NULL)")
            .expect("scratch table");
        begin_tx(&conn).expect("begin");
        conn.execute("INSERT INTO t(v) VALUES ('abandoned')", [])
            .expect("uncommitted row");
        assert!(!conn.is_autocommit(), "a transaction really is open");

        reconcile_open_txn(&conn).expect("the rollback is the break-glass step");

        assert!(
            conn.is_autocommit(),
            "SQLite agrees the transaction is over"
        );
        assert_eq!(
            scalar_i64(&conn, "SELECT count(*) FROM t"),
            0,
            "the abandoned rows are discarded, not silently kept"
        );
        // And the connection is usable again — the state the flag promised.
        begin_tx(&conn).expect("a fresh transaction after the reconcile");
        rollback_tx(&conn).expect("cleanup");
    }

    #[test]
    fn reconcile_is_a_noop_when_no_transaction_is_open() {
        // The flag can be stale in the other direction (already committed,
        // never cleared): reconciling must succeed without doing anything.
        let (_dir, conn) = open_baseline("reconcile-idle");
        assert!(conn.is_autocommit());
        reconcile_open_txn(&conn).expect("idempotent");
        reconcile_open_txn(&conn).expect("and still idempotent");
        conn.execute("INSERT INTO settings (key, value) VALUES ('k', 'v')", [])
            .expect("ordinary writes still work");
        assert!(conn.is_autocommit(), "autocommit writes commit as ever");
    }

    // -- The statement guard --------------------------------

    #[test]
    fn db_query_cannot_commit_or_begin_around_the_txn_flag() {
        // the guard used to run on writes only, so a READ could commit an
        // open manual transaction while `txn_open` stayed true, or open one
        // the flag never knew about — after which every batch failed for the
        // life of the process.
        let (_dir, conn) = open_baseline("query-txn");
        conn.execute_batch("CREATE TABLE t (v TEXT NOT NULL)")
            .expect("scratch table");

        begin_tx(&conn).expect("begin");
        conn.execute("INSERT INTO t(v) VALUES ('x')", []).unwrap();

        for smuggled in [
            "COMMIT",
            "BEGIN",
            "END",
            "ROLLBACK",
            "SAVEPOINT s",
            "RELEASE s",
        ] {
            let err = query_rows(&conn, smuggled, &[])
                .expect_err("db_query must refuse transaction control");
            assert!(
                err.contains("transaction-control"),
                "{smuggled} gave: {err}"
            );
        }
        // The transaction is untouched, so the flag still matches reality.
        assert!(
            begin_tx(&conn).is_err(),
            "the manual txn must still be open"
        );
        rollback_tx(&conn).expect("cleanup rollback");
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM t"), 0);
    }

    /// D3: the allowlist admits INSERT/UPDATE/DELETE/WITH, so a write reached
    /// the READ path — which takes no lifecycle ticket, meaning it could land
    /// inside an import's exclusion window or while a reset drained writers.
    /// The list cannot separate reads from writes (`WITH` is both) and it must
    /// keep serving `execute`, so the check is SQLite's own answer for the
    /// compiled statement: `sqlite3_stmt_readonly`.
    #[test]
    fn db_query_refuses_statements_that_write() {
        let (_dir, conn) = open_baseline("query-writes");
        conn.execute_batch(
            "CREATE TABLE t (v TEXT NOT NULL);\
             INSERT INTO t(v) VALUES ('keep');",
        )
        .expect("scratch table");

        for smuggled in [
            "INSERT INTO t(v) VALUES ('new')",
            "UPDATE t SET v = 'changed'",
            "DELETE FROM t",
            // The spelling the keyword guard waves through on its own.
            "WITH gone AS (SELECT 1) DELETE FROM t",
        ] {
            let err = query_rows(&conn, smuggled, &[])
                .expect_err("db_query must refuse a statement that writes");
            assert!(
                err.contains("db_query is the read path"),
                "{smuggled} gave: {err}"
            );
            assert_eq!(
                scalar_i64(&conn, "SELECT count(*) FROM t"),
                1,
                "{smuggled} must not have changed a row"
            );
        }

        // Reads still work, including a CTE — the guard must not mistake it for
        // its data-modifying sibling.
        let rows = query_rows(&conn, "WITH x AS (SELECT 1 AS n) SELECT n FROM x", &[])
            .expect("a read-only CTE is a read");
        assert_eq!(rows.len(), 1, "the read path still returns rows");
    }

    #[test]
    fn the_guard_sees_through_leading_comments() {
        // the old check read only the first whitespace-separated token, so
        // `-- x\nCOMMIT` and `/*c*/COMMIT` both passed while SQLite happily
        // prepared the COMMIT underneath.
        for smuggled in [
            "-- a helpful comment\nCOMMIT",
            "/*c*/COMMIT",
            "  \n\t -- comment\n  ROLLBACK",
            "/* multi\nline */ BEGIN",
        ] {
            let err = reject_dangerous_statement(smuggled)
                .expect_err("a comment must not hide the statement");
            assert!(
                err.contains("transaction-control"),
                "{smuggled:?} gave: {err}"
            );
        }
    }

    #[test]
    fn attach_and_detach_are_refused() {
        // After an ATTACH, `CREATE TABLE other.t` creates or overwrites a file
        // anywhere the process can write, and `SELECT * FROM other.t` reads
        // any SQLite file on disk.
        for smuggled in [
            "ATTACH DATABASE '/tmp/evil.db' AS other",
            "attach database '/tmp/evil.db' as other",
            "  -- note\n  ATTACH DATABASE 'x' AS y",
            "DETACH DATABASE other",
        ] {
            let err =
                reject_dangerous_statement(smuggled).expect_err("ATTACH/DETACH must be refused");
            assert!(
                err.contains("outside this database"),
                "{smuggled:?} gave: {err}"
            );
        }
    }

    #[test]
    fn pragma_key_and_rekey_are_refused() {
        // `PRAGMA rekey` re-encrypts the whole file under a key that never
        // reaches the credential store: silent, total data loss.
        for smuggled in [
            "PRAGMA key = \"x'00'\"",
            "PRAGMA rekey = \"x'00'\"",
            "pragma rekey=\"x'00'\"",
            "  PRAGMA main.rekey = \"x'00'\"",
            "PRAGMA \"rekey\" = \"x'00'\"",
            "-- c\nPRAGMA rekey = \"x'00'\"",
            // The three SQLite identifier-quoting forms. Only `"` was accepted
            // before review P3-2, so these three scanned as an EMPTY name,
            // matched neither KEY nor REKEY, and reached SQLite — which then
            // re-encrypted the database exactly as the guard exists to prevent.
            "PRAGMA [rekey] = \"x'00'\"",
            "PRAGMA [key] = \"x'00'\"",
            "PRAGMA `rekey` = \"x'00'\"",
            "PRAGMA `key` = \"x'00'\"",
            "  PRAGMA main.[rekey] = \"x'00'\"",
            "PRAGMA [main].[rekey] = \"x'00'\"",
            "PRAGMA [\"rekey\"] = \"x'00'\"",
            "-- c\nPRAGMA [rekey] = \"x'00'\"",
        ] {
            let err =
                reject_dangerous_statement(smuggled).expect_err("PRAGMA key/rekey must be refused");
            assert!(err.contains("credential store"), "{smuggled:?} gave: {err}");
        }
    }

    #[test]
    fn ddl_and_file_escape_statements_are_refused() {
        // The docstring promises a TypeSQL bug "cannot escalate into destroying
        // data or escaping the file". Before the allowlist both of the first two
        // below ran: `DROP TABLE` destroyed a table, `VACUUM INTO '<path>'`
        // wrote a complete copy of the database to a caller-chosen path — the
        // two outcomes the guard exists to prevent (audit A5).
        for smuggled in [
            "DROP TABLE notes",
            "drop table if exists notes",
            "DROP INDEX idx_notes_browse",
            "DROP VIEW v",
            "ALTER TABLE notes RENAME TO gone",
            "ALTER TABLE notes ADD COLUMN evil TEXT",
            "ALTER TABLE notes DROP COLUMN content",
            "CREATE TABLE evil (x)",
            "CREATE VIRTUAL TABLE docs USING fts5(title)",
            "CREATE INDEX evil ON notes(title)",
            "VACUUM",
            "VACUUM INTO '/tmp/leak.db'",
            "vACuum   inTO  'leak.db'",
            "REPLACE INTO settings(key, value) VALUES ('k', 'v')",
            "EXPLAIN QUERY PLAN SELECT 1",
            // The prefix must not hide the statement.
            "  -- tidy up\n  DROP TABLE notes",
            "/*c*/ALTER TABLE notes DROP COLUMN content",
            "/* multi\nline */ VACUUM INTO 'x.db'",
            // A statement the scanner cannot even identify fails closed, like an
            // unparseable pragma.
            "",
            "   \n\t",
            "-- only a comment\n",
        ] {
            let err = reject_dangerous_statement(smuggled)
                .expect_err("DDL and file escape must be refused");
            assert!(err.contains("not allowed here"), "{smuggled:?} gave: {err}");
        }
    }

    #[test]
    fn connection_contract_pragmas_are_refused() {
        // `writable_schema` lets a statement rewrite the schema table itself;
        // `journal_mode`/`synchronous` trade durability away; `auto_vacuum`
        // rewrites the file; under SQLCipher `cipher_*` changes decryption, so a
        // wrong value is an unopenable database. None of them is in the app's
        // vocabulary, and all of them used to reach SQLite (audit A5).
        for smuggled in [
            "PRAGMA writable_schema = ON",
            "PRAGMA journal_mode = OFF",
            "PRAGMA journal_mode = DELETE",
            "PRAGMA synchronous = OFF",
            "PRAGMA auto_vacuum = 0",
            "PRAGMA cipher_page_size = 1024",
            "PRAGMA cipher_default_kdf_iter = 1",
            "PRAGMA query_only = ON",
            "PRAGMA temp_store = MEMORY",
            "PRAGMA page_size = 65536",
            "  pragma [writable_schema] = 1",
            "-- c\nPRAGMA synchronous = OFF",
        ] {
            let err = reject_dangerous_statement(smuggled)
                .expect_err("connection-contract pragmas must be refused");
            assert!(
                err.contains("is not allowed here"),
                "{smuggled:?} gave: {err}"
            );
        }

        // `user_version` may be READ — the mobile diagnostics screen does — but
        // writing it would make the stored schema version a lie the migration
        // runner believes on the next launch.
        for smuggled in [
            "PRAGMA user_version = 0",
            "PRAGMA user_version = 12",
            "PRAGMA user_version(0)",
            "pragma main.user_version = 0",
            // Comment forms: SQLite accepts these and they write the stamp,
            // while the old `=`/`(` check saw a leading `/` or `-`.
            "PRAGMA user_version/*x*/=98",
            "PRAGMA user_version--x\n=99",
        ] {
            let err = reject_dangerous_statement(smuggled)
                .expect_err("user_version is read-only from the renderer");
            assert!(
                err.contains("user_version is read-only"),
                "{smuggled:?} gave: {err}"
            );
        }
    }

    #[test]
    fn the_guard_allows_every_statement_the_app_actually_issues() {
        // A guard that broke real SQL would be worse than none. This is the
        // app's whole vocabulary, including the only pragma the frontend uses
        // (the backup import toggles foreign_keys) and partial UPDATE lists
        // built by interpolating validated identifiers.
        for legit in [
            "SELECT * FROM settings WHERE key = ?",
            "SELECT 1",
            "WITH x AS (SELECT 1) SELECT * FROM x",
            "INSERT INTO settings (key, value) VALUES (?, ?)",
            "UPDATE vault_items SET ciphertext = ?, salt = ?, iv = ?, updated_at = ? WHERE id = ?",
            "DELETE FROM vault_items WHERE id = ?",
            // backup.ts toggles these around the import.
            "PRAGMA foreign_keys = OFF",
            "PRAGMA foreign_keys = ON",
            // Backup import (`from pragma_foreign_key_check`) and mobile
            // diagnostics (`PRAGMA user_version`) read these.
            "PRAGMA foreign_keys",
            "PRAGMA foreign_key_check",
            "PRAGMA foreign_key_check(notes)",
            "PRAGMA user_version",
            // The write shapes the repositories emit, so the allowlist cannot
            // quietly narrow below them.
            "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)",
            "INSERT INTO notes_fts(notes_fts) VALUES ('rebuild')",
            "WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM t WHERE n < 3) SELECT * FROM t",
            "DELETE FROM notes WHERE id = ? RETURNING id",
            "UPDATE OR REPLACE settings SET value = ? WHERE key = ?",
            "select 1",
            // Comments are legal prefix on a legitimate statement.
            "-- pick the newest\nSELECT * FROM notes ORDER BY created_at DESC",
            "/* filtered */ DELETE FROM drafts WHERE id = ?",
        ] {
            reject_dangerous_statement(legit)
                .unwrap_or_else(|e| panic!("{legit:?} must be allowed, got: {e}"));
        }
    }

    #[test]
    fn a_batch_rolls_back_and_says_so() {
        let (_dir, conn) = open_baseline("batch-rollback");
        let err = batch(
            &conn,
            &[
                BatchStatement {
                    sql: "INSERT INTO settings(key, value) VALUES (?1, ?2)".to_string(),
                    params: vec![json!("k1"), json!("v1")],
                },
                BatchStatement {
                    sql: "INSERT INTO nope_missing_table(x) VALUES (1)".to_string(),
                    params: vec![],
                },
            ],
        )
        .expect_err("the second statement must fail the batch");
        assert!(err.contains("rolled back"), "unexpected error: {err}");
        // Nothing survived.
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM settings"), 0);
        // And the connection is usable again.
        batch(
            &conn,
            &[BatchStatement {
                sql: "INSERT INTO settings(key, value) VALUES (?1, ?2)".to_string(),
                params: vec![json!("k1"), json!("v1")],
            }],
        )
        .expect("the connection is not wedged");
        assert_eq!(scalar_i64(&conn, "SELECT count(*) FROM settings"), 1);
    }

    // -- Connection pragmas --------------------------------------

    #[test]
    fn the_connection_waits_for_a_busy_lock_instead_of_failing_instantly() {
        let dir = TempDir::new("busy");
        let key = mint_key_hex().expect("mint key");
        let conn = open_encrypted_db(&dir.db_path(), &key).expect("open");

        // WAL and FK enforcement are still on (they were already asserted
        // nowhere, which is the other half of this gap).
        let journal: String = conn
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .expect("journal_mode");
        assert_eq!(journal.to_lowercase(), "wal");
        let fk: i64 = conn
            .query_row("PRAGMA foreign_keys", [], |r| r.get(0))
            .expect("foreign_keys");
        assert_eq!(fk, 1, "foreign_keys must be enforced");

        // The busy handler is actually installed.
        let timeout_ms: i64 = conn
            .query_row("PRAGMA busy_timeout", [], |r| r.get(0))
            .expect("busy_timeout");
        assert_eq!(timeout_ms, (BUSY_TIMEOUT_SECS * 1000) as i64);
    }

    #[test]
    fn a_contended_write_waits_for_the_lock_instead_of_failing_instantly() {
        // SQLite's busy handler is off by default, so any contention was
        // an instant SQLITE_BUSY. The app connection's timeout is asserted in
        // `the_connection_waits_for_a_busy_lock_instead_of_failing_instantly`;
        // here we prove the mechanism itself — a blocked writer waits, and is
        // only refused once the timeout is actually spent.
        let dir = TempDir::new("busy2");
        let key = mint_key_hex().expect("mint key");
        let holder = open_encrypted_db(&dir.db_path(), &key).expect("open holder");
        init_schema(&holder).expect("init schema");

        let contender = open_encrypted_db(&dir.db_path(), &key).expect("open contender");
        // A short timeout so the test stays fast; the app uses 5 s.
        contender
            .busy_timeout(std::time::Duration::from_millis(300))
            .expect("set short timeout");

        // Hold a write transaction open from the other connection.
        begin_tx(&holder).expect("begin");
        holder
            .execute("INSERT INTO settings(key, value) VALUES ('k', 'v')", [])
            .expect("writer takes the lock");

        let started = std::time::Instant::now();
        let result = contender.execute("INSERT INTO settings(key, value) VALUES ('k2', 'v2')", []);
        let waited = started.elapsed();

        assert!(result.is_err(), "the contended write must be refused");
        assert!(
            waited >= std::time::Duration::from_millis(250),
            "the writer must WAIT for the lock, not fail instantly (waited {waited:?})"
        );

        // Once the holder is done the same statement succeeds, so the refusal
        // was contention and not a broken connection.
        commit_tx(&holder).expect("release the lock");
        contender
            .execute("INSERT INTO settings(key, value) VALUES ('k2', 'v2')", [])
            .expect("the write succeeds once the lock is free");
    }

    #[test]
    fn param_binding_and_row_mapping_roundtrip() {
        let conn = Connection::open_in_memory().expect("in-memory");
        conn.execute_batch("CREATE TABLE t (i INTEGER, r REAL, s TEXT, b BLOB, n TEXT)")
            .expect("scratch table");
        let outcome = execute(
            &conn,
            "INSERT INTO t (i, r, s, b, n) VALUES (?1, ?2, ?3, ?4, ?5)",
            &[
                json!(42),
                json!(1.5),
                json!("hello"),
                json!([1, 2, 255]),
                JsonValue::Null,
            ],
        )
        .expect("insert with params");
        assert_eq!(outcome.rows_affected, 1);
        assert_eq!(outcome.last_insert_rowid, 1);

        let rows = query_rows(
            &conn,
            "SELECT i, r, s, b, n FROM t WHERE i = ?1",
            &[json!(42)],
        )
        .expect("read back");
        assert_eq!(rows.len(), 1);
        let row = &rows[0];
        assert_eq!(row.get("i"), Some(&json!(42)));
        assert_eq!(row.get("r"), Some(&json!(1.5)));
        assert_eq!(row.get("s"), Some(&json!("hello")));
        assert_eq!(row.get("b"), Some(&json!([1, 2, 255])));
        assert_eq!(row.get("n"), Some(&JsonValue::Null));

        // Unsupported param shapes are rejected, not mangled.
        assert!(execute(&conn, "INSERT INTO t (i) VALUES (?1)", &[json!({"a": 1})],).is_err());
        assert!(execute(&conn, "INSERT INTO t (b) VALUES (?1)", &[json!([1, 300])],).is_err());
    }

    // -- IPC contract with the JS driver (src/data/driver.ts) ----------------

    #[test]
    fn execute_outcome_serializes_camel_case_for_the_js_driver() {
        let outcome = ExecuteOutcome {
            rows_affected: 3,
            last_insert_rowid: 42,
        };
        let v = serde_json::to_value(&outcome).expect("serialize outcome");
        assert_eq!(v.get("rowsAffected"), Some(&json!(3)));
        assert_eq!(v.get("lastInsertRowid"), Some(&json!(42)));
        assert!(
            v.get("rows_affected").is_none() && v.get("last_insert_rowid").is_none(),
            "snake_case keys must not cross the IPC boundary: {v}"
        );
    }

    // -- Error messages that reach the renderer ----------------

    #[test]
    fn query_and_execute_errors_name_the_operation_but_never_the_statement() {
        // Every driver error used to append `\nSQL: {sql}` — the full
        // statement — into a string the renderer shows to the user. Values are
        // bound, so this was never injection, but a future statement that
        // interpolated text would put a note's content into an error banner,
        // and every screenshot of a failure carried raw SQL. The statement is
        // gone from the message; the operation and the driver's own reason
        // stay.
        let conn = Connection::open_in_memory().expect("in-memory");

        let secret = "the private note body nobody asked to see";
        let prep = query_rows(
            &conn,
            &format!("SELECT * FROM no_such_table WHERE body = '{secret}'"),
            &[],
        )
        .expect_err("no such table must fail at prepare");
        assert!(
            prep.contains("prepare failed:"),
            "the operation must be named: {prep}"
        );
        assert!(!prep.contains("SQL:"), "no statement text: {prep}");
        assert!(
            !prep.contains(secret),
            "no fragment of the statement may leak: {prep}"
        );

        // Fixture DDL over the raw connection, like the migration runner: the
        // guarded `execute` no longer admits `CREATE` (audit A5).
        conn.execute_batch("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)")
            .expect("create the table");
        let exec = execute(&conn, "INSERT INTO kv (k, v) VALUES ('a', NULL)", &[])
            .expect_err("NULL violates NOT NULL");
        assert!(
            exec.contains("execute failed:"),
            "the operation must be named: {exec}"
        );
        assert!(!exec.contains("SQL:"), "no statement text: {exec}");
        assert!(
            !exec.contains("INSERT INTO"),
            "no statement fragment may leak: {exec}"
        );
    }

    // -- Frozen migration fixtures (src-tauri/tests/fixtures) -----------------

    /// The key every committed fixture is encrypted with — a TEST constant.
    ///
    /// Never a user key, and never a key any real database was created with:
    /// these files exist to be migrated by a test, not to open anything.
    /// Raw-key form, exactly as the app opens a database
    /// (`PRAGMA key = "x'<hex>'"`). The same value is written down in
    /// `src-tauri/tests/fixtures/README.md`.
    const FROZEN_FIXTURE_KEY: &str =
        "5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed";

    /// The committed fixture databases: file name, the release tag whose
    /// schema code wrote it, and the version that tag's own `schema.rs`
    /// stamps.
    ///
    /// `v0.2.0` is listed at 12, not the 10 the task brief expected: the tag
    /// really ships `SCHEMA_VERSION = 12`, and a frozen fixture has to be the
    /// database an old release produced rather than the version a prompt
    /// assumed. The 10 → 11 and 11 → 12 steps still run, because the v5 and v6
    /// fixtures walk through them on their way to the current version.
    ///
    /// `v0.5.0` is the release real users upgrade from at the time of 0.6.0,
    /// so its database is the one the 15 → 26 steps must be proved against.
    ///
    /// `v0.3.0` and `v0.4.0` both stamp 14, and `v0.6.0` and `v0.7.0` both
    /// stamp 26: a fixture is named after the version it holds, so the tag and
    /// the file name keep the two releases apart. Each file is still the
    /// database that release wrote, which is the point of the set — every
    /// published version has its own witness, and the same-version pairs prove
    /// a real file from each side of a release opens today.
    const FROZEN_FIXTURES: [(&str, &str, i64); 8] = [
        ("schema5_v0.1.0.db", "v0.1.0", 5),
        ("schema6_v0.1.1.db", "v0.1.1", 6),
        ("schema12_v0.2.0.db", "v0.2.0", 12),
        ("schema14_v0.3.0.db", "v0.3.0", 14),
        ("schema14_v0.4.0.db", "v0.4.0", 14),
        ("schema15_v0.5.0.db", "v0.5.0", 15),
        ("schema26_v0.6.0.db", "v0.6.0", 26),
        ("schema26_v0.7.0.db", "v0.7.0", 26),
    ];

    fn frozen_fixture_path(file: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests")
            .join("fixtures")
            .join(file)
    }

    /// The tag's own `BASELINE_SQL`, byte for byte.
    ///
    /// The DDL has to come from the released code, never be retyped or
    /// approximated: a fixture built from a hand-written guess proves nothing
    /// about what an old install looks like. This is the brief's generation
    /// method 2 — extract the tag's `BASELINE_SQL` and execute it with the
    /// current SQLCipher, then stamp `user_version` — rather than method 1
    /// (check the tag out and let its own runner create the file), which would
    /// mean building each tag's whole Tauri app to get one schema.
    fn tagged_baseline_sql(tag: &str) -> String {
        let repo = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("src-tauri has a parent directory");
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(repo)
            .args(["show", &format!("{tag}:src-tauri/src/schema.rs")])
            .output()
            .expect("run git show for the tag's schema.rs");
        assert!(
            output.status.success(),
            "git show {tag}:src-tauri/src/schema.rs failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let source = String::from_utf8(output.stdout).expect("schema.rs is UTF-8");
        const OPEN: &str = "pub const BASELINE_SQL: &str = r#\"";
        let start = source
            .find(OPEN)
            .unwrap_or_else(|| panic!("{tag}'s schema.rs declares no BASELINE_SQL"))
            + OPEN.len();
        let end = source[start..]
            .find("\"#;")
            .unwrap_or_else(|| panic!("{tag}'s BASELINE_SQL literal is never closed"))
            + start;
        let sql = &source[start..end];
        assert!(
            sql.contains("CREATE TABLE notes"),
            "{tag}'s BASELINE_SQL does not look like the schema DDL"
        );
        sql.to_string()
    }

    /// The sentinel rows every fixture carries: a collection, a note, a task
    /// and one money entry, each title naming the fixture version so a test
    /// can assert exact survival rather than a row count.
    ///
    /// Column shapes follow the version: no `uid` before v7 (the column does
    /// not exist yet), fixed v4 uids from v7 on. Every value is a literal, so
    /// the same rows come back on every regeneration.
    fn frozen_seed_sql(version: i64) -> String {
        if version < 7 {
            format!(
                "INSERT INTO collections (id, name, created_at)
                   VALUES (1, 'fixture-v{version} shelf', '2026-03-01');
                 INSERT INTO notes (id, title, content, tags, collection_id, pinned, archived, created_at, updated_at)
                   VALUES (1, 'fixture-v{version} note', 'fixture-v{version} body', 'fixture,sentinel', 1, 0, 0, '2026-03-01', '2026-03-02');
                 INSERT INTO tasks (id, title, due_date, done, repeat, note, created_at)
                   VALUES (1, 'fixture-v{version} task', '2026-03-05', 0, 'none', '', '2026-03-01');
                 INSERT INTO income_entries (id, amount_cents, category_id, wallet_id, entry_date, note, created_at)
                   VALUES (1, 1234567, 1, 1, '2026-03-03', 'fixture-v{version} income', '2026-03-03');"
            )
        } else {
            format!(
                "INSERT INTO collections (id, uid, name, created_at)
                   VALUES (1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01', 'fixture-v{version} shelf', '2026-03-01');
                 INSERT INTO notes (id, uid, title, content, tags, collection_id, pinned, archived, created_at, updated_at)
                   VALUES (1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa02', 'fixture-v{version} note', 'fixture-v{version} body', 'fixture,sentinel', 1, 0, 0, '2026-03-01', '2026-03-02');
                 INSERT INTO tasks (id, uid, title, due_date, done, repeat, note, created_at)
                   VALUES (1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03', 'fixture-v{version} task', '2026-03-05', 0, 'none', '', '2026-03-01');
                 INSERT INTO income_entries (id, uid, amount_cents, category_id, wallet_id, entry_date, note, created_at)
                   VALUES (1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa04', 1234567, 1, 1, '2026-03-03', 'fixture-v{version} income', '2026-03-03');"
            )
        }
    }

    /// Write the committed fixtures again from the release tags.
    ///
    /// Ignored on purpose: a fixture is a committed artefact, not a build
    /// output, and `npm run verify` must never need the tags to exist. Run it
    /// deliberately when a release tag needs a fixture:
    ///
    /// ```text
    /// cargo test --manifest-path src-tauri/Cargo.toml regenerate_frozen_migration_fixtures -- --ignored
    /// ```
    ///
    /// `src-tauri/tests/fixtures/README.md` is the reproduction record: source
    /// tag and commit per file, the key, the seed rows, and this command.
    #[test]
    #[ignore = "writes src-tauri/tests/fixtures — run explicitly; see the fixtures README"]
    fn regenerate_frozen_migration_fixtures() {
        for (file, tag, version) in FROZEN_FIXTURES {
            let path = frozen_fixture_path(file);
            std::fs::create_dir_all(path.parent().expect("fixtures directory"))
                .expect("create the fixtures directory");
            // A stale sidecar must not survive into a "fresh" fixture: the
            // committed artefact is one file.
            for sibling in ["", "-wal", "-shm"] {
                let _ = std::fs::remove_file(format!("{}{sibling}", path.display()));
            }
            let conn = Connection::open(&path).expect("create the fixture file");
            set_key_and_verify(&conn, FROZEN_FIXTURE_KEY).expect("key the fixture");
            conn.execute_batch(&tagged_baseline_sql(tag))
                .unwrap_or_else(|e| panic!("{tag}'s BASELINE_SQL failed: {e}"));
            conn.execute_batch(&frozen_seed_sql(version))
                .expect("seed the fixture");
            conn.pragma_update(None, "user_version", version)
                .expect("stamp the fixture's schema version");
            let journal_mode: String = conn
                .query_row("PRAGMA journal_mode", [], |row| row.get(0))
                .expect("read journal mode");
            assert_eq!(
                journal_mode, "delete",
                "{file} must not leave a WAL next to it"
            );
            drop(conn);
            assert!(
                path.metadata().expect("the fixture file exists").len() > 0,
                "{file} was written empty"
            );
            println!("wrote {} ({tag}, schema {version})", path.display());
        }
    }

    /// Table names that belong to the schema itself: SQLite internals and the
    /// FTS5 shadow tables are excluded, `notes_fts` itself is included.
    fn schema_table_names(conn: &Connection) -> Vec<String> {
        let mut statement = conn
            .prepare(
                "SELECT name FROM sqlite_master
                 WHERE type = 'table'
                   AND name NOT LIKE 'sqlite_%'
                   AND name NOT GLOB '*_data'
                   AND name NOT GLOB '*_idx'
                   AND name NOT GLOB '*_docsize'
                   AND name NOT GLOB '*_config'
                   AND name NOT GLOB '*_content'
                 ORDER BY name",
            )
            .expect("prepare the table list");
        statement
            .query_map([], |row| row.get::<_, String>(0))
            .expect("query the table list")
            .collect::<Result<Vec<_>, _>>()
            .expect("read the table list")
    }

    /// Each table with its columns as an unordered set of
    /// `name|type|NOT NULL|default|primary-key position`, sorted by table name.
    ///
    /// A SET, not a sequence, because SQLite appends an `ALTER TABLE ADD
    /// COLUMN` definition to the stored CREATE text: the v7 migration adds
    /// `uid` at the end of each synced table, while a fresh baseline declares
    /// it after `id`. The schema a migrated database ends up with is the same
    /// either way, and the column list — not its order — is the part the
    /// migration promises.
    fn schema_columns(conn: &Connection) -> Vec<(String, Vec<String>)> {
        schema_table_names(conn)
            .into_iter()
            .map(|table| {
                let mut statement = conn
                    .prepare(&format!("PRAGMA table_info({table})"))
                    .expect("prepare table_info");
                let mut columns: Vec<String> = statement
                    .query_map([], |row| {
                        let default: Option<String> = row.get(4)?;
                        Ok(format!(
                            "{}|{}|{}|{}|{}",
                            row.get::<_, String>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, i64>(3)?,
                            default.unwrap_or_default(),
                            row.get::<_, i64>(5)?
                        ))
                    })
                    .expect("query table_info")
                    .collect::<Result<_, _>>()
                    .expect("read table_info");
                columns.sort();
                (table, columns)
            })
            .collect()
    }

    /// Every index (or trigger) name in the schema, SQLite auto-indexes aside.
    fn schema_object_names(conn: &Connection, kind: &str) -> Vec<String> {
        let mut statement = conn
            .prepare(
                "SELECT name FROM sqlite_master
                 WHERE type = ?1 AND name NOT LIKE 'sqlite_%'
                 ORDER BY name",
            )
            .expect("prepare the object list");
        statement
            .query_map([kind], |row| row.get::<_, String>(0))
            .expect("query the object list")
            .collect::<Result<Vec<_>, _>>()
            .expect("read the object list")
    }

    /// The migrated fixture must end up with the schema a fresh install gets:
    /// the same tables, the same columns on each, and the same index and
    /// trigger names.
    ///
    /// This is the existing baseline-versus-migrated agreement pinned against
    /// a real old database instead of a shape built by subtraction. It compares
    /// structure, not the stored DDL text: the `uid` columns the v7 step adds
    /// are appended to each table's CREATE statement, so the text necessarily
    /// differs from a fresh baseline's while the schema does not.
    fn assert_migrated_structure_matches_baseline(migrated: &Connection) {
        let (_fresh_dir, fresh) = open_baseline("frozen-structure");
        assert_eq!(
            schema_table_names(migrated),
            schema_table_names(&fresh),
            "the migrated fixture's table set differs from a fresh baseline"
        );
        assert_eq!(
            schema_columns(migrated),
            schema_columns(&fresh),
            "a migrated table's columns differ from a fresh baseline"
        );
        assert_eq!(
            schema_object_names(migrated, "index"),
            schema_object_names(&fresh, "index"),
            "the migrated fixture's index set differs from a fresh baseline"
        );
        assert_eq!(
            schema_object_names(migrated, "trigger"),
            schema_object_names(&fresh, "trigger"),
            "the migrated fixture's trigger set differs from a fresh baseline"
        );
    }

    /// Copy a committed fixture to a temp file and migrate the copy.
    ///
    /// The copy is the point: `init_schema` writes, and the committed fixture
    /// must stay the database an old release wrote.
    fn migrate_frozen_fixture(file: &str, version: i64) -> (TempDir, Connection) {
        let fixture = frozen_fixture_path(file);
        assert!(
            fixture.is_file(),
            "{file} is missing — regenerate it: cargo test --manifest-path src-tauri/Cargo.toml \
             regenerate_frozen_migration_fixtures -- --ignored"
        );
        // The file name, not the version: two releases can stamp the same
        // version (0.3.0 and 0.4.0 do), and parallel tests would then share a
        // temp directory and delete each other's copy mid-migration.
        let dir = TempDir::new(&format!("frozen-{file}"));
        let copy = dir.db_path();
        std::fs::copy(&fixture, &copy).expect("copy the fixture to a temp file");
        let conn = open_encrypted_db(&copy, FROZEN_FIXTURE_KEY)
            .expect("open the fixture with the documented test key");
        let stamped: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(
            stamped, version,
            "{file} must be a schema-{version} database"
        );
        init_schema(&conn).expect("migrate the frozen fixture");
        (dir, conn)
    }

    /// A 0.7.0 database still opens, and its rows are still readable.
    ///
    /// The SQLCipher provider under this test set has already changed once:
    /// 0.7.0 shipped `rusqlite 0.40.2` with `bundled-sqlcipher-vendored-openssl`,
    /// and this tree is `rusqlite 0.44` with `sqlcipher-src 4.21`. The migration
    /// tests would catch a provider that cannot decrypt, but they would report
    /// it as a migration failure; this test states the plain property a user
    /// cares about — the file the last release wrote opens with the documented
    /// key, still holds schema 26, and its rows come back unchanged.
    ///
    /// The counts are the seed rows `src-tauri/tests/fixtures/README.md` records:
    /// four seeded rows on a fresh baseline of 5 wallets, 7 expense and 4 income
    /// categories.
    #[test]
    fn a_v0_7_0_database_opens_and_its_rows_read_back() {
        let fixture = frozen_fixture_path("schema26_v0.7.0.db");
        let dir = TempDir::new("sqlcipher-v0.7.0");
        let copy = dir.db_path();
        std::fs::copy(&fixture, &copy).expect("copy the 0.7.0 fixture");
        let conn = open_encrypted_db(&copy, FROZEN_FIXTURE_KEY)
            .expect("a 0.7.0 database must open on this build");
        let stamped: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(stamped, 26, "the fixture must already be current");
        for (table, rows) in [
            ("collections", 1),
            ("notes", 1),
            ("tasks", 1),
            ("income_entries", 1),
            ("wallets", 5),
            ("expense_categories", 7),
            ("income_categories", 4),
        ] {
            let count: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
                .unwrap_or_else(|error| panic!("{table} could not be read: {error}"));
            assert_eq!(count, rows, "{table} must keep its rows");
        }
        let (title, body): (String, String) = conn
            .query_row("SELECT title, content FROM notes WHERE id = 1", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .expect("the sentinel note reads back");
        assert_eq!(title, "fixture-v26 note");
        assert_eq!(body, "fixture-v26 body");
    }

    /// What a migrated fixture must still hold, row by row.
    fn assert_frozen_fixture_survives(conn: &Connection, file: &str, version: i64) {
        let current: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read user_version");
        assert_eq!(
            current,
            schema::SCHEMA_VERSION,
            "{file} did not reach the current schema version"
        );
        assert_eq!(table_count(conn), 54);

        let note: (String, String, String, i64) = conn
            .query_row(
                "SELECT title, content, tags, collection_id FROM notes WHERE id = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .expect("the seeded note must survive the migration");
        assert_eq!(note.0, format!("fixture-v{version} note"));
        assert_eq!(note.1, format!("fixture-v{version} body"));
        assert_eq!(note.2, "fixture,sentinel");
        assert_eq!(
            note.3, 1,
            "the note must still point at the seeded collection"
        );

        let task: String = conn
            .query_row("SELECT title FROM tasks WHERE id = 1", [], |row| row.get(0))
            .expect("the seeded task must survive the migration");
        assert_eq!(task, format!("fixture-v{version} task"));

        let income: (i64, String) = conn
            .query_row(
                "SELECT amount_cents, note FROM income_entries WHERE id = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("the seeded money row must survive the migration");
        assert_eq!(income.0, 1_234_567, "the amount must survive unchanged");
        assert_eq!(income.1, format!("fixture-v{version} income"));

        // Row counts per seeded table: a duplicated row would survive the
        // exact-title checks above and still be a migration bug.
        for table in ["collections", "notes", "tasks", "income_entries"] {
            assert_eq!(
                scalar_i64(conn, &format!("SELECT count(*) FROM {table}")),
                1,
                "{table}: the fixture seeded one row and it must stay one"
            );
        }
        assert_eq!(
            scalar_i64(conn, "SELECT count(*) FROM wallets"),
            5,
            "the old baseline's seeded wallets must still be there"
        );
        assert_eq!(
            scalar_i64(
                conn,
                "SELECT count(*) FROM notes_fts WHERE notes_fts MATCH 'fixture'"
            ),
            1,
            "the FTS index must still answer for the migrated note"
        );

        assert_migrated_structure_matches_baseline(conn);

        // And the committed fixture was not migrated: it is still the old
        // version, which is what makes it usable as a witness next run.
        let original = open_encrypted_db_existing(&frozen_fixture_path(file), FROZEN_FIXTURE_KEY)
            .expect("reopen the committed fixture");
        let still: i64 = original
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .expect("read the committed fixture's version");
        assert_eq!(
            still, version,
            "{file} was migrated in place — a test must copy it first"
        );
    }

    #[test]
    fn frozen_schema5_from_v0_1_0_migrates_to_current_and_keeps_its_rows() {
        let (_dir, conn) = migrate_frozen_fixture("schema5_v0.1.0.db", 5);
        assert_frozen_fixture_survives(&conn, "schema5_v0.1.0.db", 5);
    }

    #[test]
    fn frozen_schema6_from_v0_1_1_migrates_to_current_and_keeps_its_rows() {
        let (_dir, conn) = migrate_frozen_fixture("schema6_v0.1.1.db", 6);
        assert_frozen_fixture_survives(&conn, "schema6_v0.1.1.db", 6);
    }

    #[test]
    fn frozen_schema12_from_v0_2_0_migrates_to_current_and_keeps_its_rows() {
        let (_dir, conn) = migrate_frozen_fixture("schema12_v0.2.0.db", 12);
        assert_frozen_fixture_survives(&conn, "schema12_v0.2.0.db", 12);
    }

    #[test]
    fn frozen_schema14_from_v0_3_0_migrates_to_current_and_keeps_its_rows() {
        let (_dir, conn) = migrate_frozen_fixture("schema14_v0.3.0.db", 14);
        assert_frozen_fixture_survives(&conn, "schema14_v0.3.0.db", 14);
    }

    #[test]
    fn frozen_schema14_from_v0_4_0_migrates_to_current_and_keeps_its_rows() {
        let (_dir, conn) = migrate_frozen_fixture("schema14_v0.4.0.db", 14);
        assert_frozen_fixture_survives(&conn, "schema14_v0.4.0.db", 14);
    }

    #[test]
    fn frozen_schema15_from_v0_5_0_migrates_to_current_and_keeps_its_rows() {
        let (_dir, conn) = migrate_frozen_fixture("schema15_v0.5.0.db", 15);
        assert_frozen_fixture_survives(&conn, "schema15_v0.5.0.db", 15);
    }

    #[test]
    fn frozen_schema26_from_v0_6_0_migrates_to_current_and_keeps_its_rows() {
        let (_dir, conn) = migrate_frozen_fixture("schema26_v0.6.0.db", 26);
        assert_frozen_fixture_survives(&conn, "schema26_v0.6.0.db", 26);
    }

    #[test]
    fn frozen_schema26_from_v0_7_0_migrates_to_current_and_keeps_its_rows() {
        let (_dir, conn) = migrate_frozen_fixture("schema26_v0.7.0.db", 26);
        assert_frozen_fixture_survives(&conn, "schema26_v0.7.0.db", 26);
    }
}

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

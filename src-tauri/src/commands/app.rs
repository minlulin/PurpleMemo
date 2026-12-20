//! The app-level commands: the close-to-tray mirror's publishers, the
//! interface locale, the boot status pair and the factory-reset engine.

use std::sync::atomic::Ordering;
use std::sync::Arc;

use serde::Serialize;
use tauri::Manager;

use super::{lock_conn, CmdResult};
use crate::db::{self, AppState};
use crate::lifecycle::Lifecycle;
use crate::messages::{self, Refusal};

/// Republish the close-to-tray mirror from the live connection, if there is
/// one. A closed connection leaves the mirror as it was, and its default is the
/// same "on" the absent-row rule gives.
pub(super) fn refresh_close_to_tray_from(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let Ok(conn) = lock_conn(&state) else {
        return;
    };
    crate::refresh_close_to_tray(&conn);
}

/// §7.2 across restarts: seed the outbound counter allocator from the
/// device-local `pairing_counter.local` row and install both persistence
/// sinks. Called once at boot, after the database is managed — and again by a
/// retried boot, which is safe because seeding is `max` and the sinks may be
/// replaced.
///
/// The mint sink blocks on the connection, like the listener sink: the
/// desktop raises its floor fail-closed on every admitted envelope, so a
/// phone floor that merely *usually* keeps up re-opens the exact lockout
/// the row exists to prevent — one skipped flush at the end of a session
/// and, after a restart, the phone mints at or below the desktop's floor
/// and every sync is refused as a replay. No code path holds the
/// connection across a mint, so blocking terminates; a mint that lands
/// during an import waits for the import's transaction, which is the
/// correct order anyway. A write that still fails (disk error, closed
/// database) is reported on stderr and retried by the next mint.
pub(crate) fn install_counter_persistence(app: &tauri::AppHandle) {
    // Seed the outbound allocator BEFORE any command can mint a counter.
    // An unreadable local row seeds 0 (and the next mint's write self-heals
    // the row): the phone cannot refuse to boot, and the repair for a lost
    // outbound floor is a re-pair under a fresh pairing id, whose desktop
    // floor starts absent. The desktop side is stricter — `pairing_open`
    // refuses on an unreadable peer floor, because there "unknown" would
    // re-open replay for envelopes already admitted.
    if let Some(state) = app.try_state::<AppState>() {
        if let Ok(conn) = lock_conn(&state) {
            let floor = match crate::pairing_counter::read_floor(
                &conn,
                crate::pairing_counter::LOCAL_KEY,
            ) {
                crate::pairing_counter::FloorRead::Value(value) => value,
                crate::pairing_counter::FloorRead::Absent
                | crate::pairing_counter::FloorRead::Unreadable => 0,
            };
            crate::pairing_client::seed_counter(floor);
        }
    }
    let mint_app = app.clone();
    crate::pairing_client::install_counter_sink(std::sync::Arc::new(move |floor: u64| {
        let Some(state) = mint_app.try_state::<AppState>() else {
            return;
        };
        // Blocking, not try_lock: a skipped flush here is a replay lockout
        // after the next restart (see the doc comment above).
        let Ok(conn) = lock_conn(&state) else {
            return;
        };
        if let Err(error) =
            crate::pairing_counter::write_floor(&conn, crate::pairing_counter::LOCAL_KEY, floor)
        {
            eprintln!("purple-memo: could not persist the pairing counter floor: {error}");
        }
    }));
    // FixWave Session 3: the desktop listener's outbound `send_counter` also
    // persists its floor on every mint, so a restarted desktop never mints an
    // old counter that the phone's durable floor would refuse as a replay.
    let listener_app = app.clone();
    crate::pairing_listener::install_send_counter_sink(std::sync::Arc::new(move |floor: u64| {
        let Some(state) = listener_app.try_state::<AppState>() else {
            return;
        };
        let Ok(conn) = lock_conn(&state) else {
            return;
        };
        if let Err(error) =
            crate::pairing_counter::write_floor(&conn, crate::pairing_counter::LOCAL_KEY, floor)
        {
            eprintln!("purple-memo: could not persist the listener counter floor: {error}");
        }
    }));
    let listener_app = app.clone();
    crate::pairing_listener::install_counter_sink(std::sync::Arc::new(
        move |pairing_id: &str, floor: u64| -> Result<(), String> {
            let key = crate::pairing_counter::peer_floor_key(pairing_id).ok_or_else(|| {
                "the pairing id is not one this app can key a floor by".to_string()
            })?;
            let state = listener_app
                .try_state::<AppState>()
                .ok_or_else(|| "the database is not available".to_string())?;
            let conn = lock_conn(&state).map_err(|e| e.diagnostic())?;
            crate::pairing_counter::write_floor(&conn, &key, floor).map_err(|e| e.to_string())
        },
    ));
    // FixWave Session 3: per-pairing phone reply floor lives in the database,
    // not only in this process. A restarted phone starts above the desktop's
    // durable outbound floor instead of refusing its first reply as a replay.
    let load_app = app.clone();
    let save_app = app.clone();
    crate::pairing_client::install_reply_floor(
        std::sync::Arc::new(move |pairing_id: &str| {
            let Some(state) = load_app.try_state::<AppState>() else {
                return crate::pairing_counter::FloorRead::Unreadable;
            };
            let Some(key) = crate::pairing_counter::peer_floor_key(pairing_id) else {
                return crate::pairing_counter::FloorRead::Unreadable;
            };
            let Ok(conn) = lock_conn(&state) else {
                return crate::pairing_counter::FloorRead::Unreadable;
            };
            crate::pairing_counter::read_floor(&conn, &key)
        }),
        // Fail closed: any failure here refuses the envelope (retryable)
        // instead of accepting it with an unpersisted floor.
        std::sync::Arc::new(move |pairing_id: &str, floor: u64| -> Result<(), String> {
            let state = save_app
                .try_state::<AppState>()
                .ok_or_else(|| "the database is not available".to_string())?;
            let key = crate::pairing_counter::peer_floor_key(pairing_id).ok_or_else(|| {
                "the pairing id is not one this app can key a floor by".to_string()
            })?;
            let conn = lock_conn(&state).map_err(|e| e.diagnostic())?;
            crate::pairing_counter::write_floor(&conn, &key, floor).map_err(|e| e.to_string())
        }),
    );
}

/// FixWave Session 3: Android key loss no longer destroys the copy silently.
/// Boot stops on a fail-closed key-loss screen; the explicit "wipe and start
/// over" tap calls this command, which records the durable marker before the
/// first deletion and runs the same shared reset coordinator.
///
/// Gated in Rust, not just by which screen is showing: the wipe runs only
/// when this process's boot actually detected key loss
/// (`key_loss_wipe_allowed`), and only one run at a time. A renderer
/// calling it from a healthy session — where the acknowledgement-gated
/// factory reset is the intended path — is refused before anything is
/// deleted. An incomplete outcome keeps the boot phase, so the retry from
/// the fail-closed screen is still allowed.
#[tauri::command]
pub async fn key_loss_wipe() -> CmdResult<crate::reset::ResetOutcome> {
    use std::sync::atomic::{AtomicBool, Ordering};
    static WIPE_RUNNING: AtomicBool = AtomicBool::new(false);
    if !crate::key_loss_wipe_allowed(&crate::boot_phase()) {
        return Err(Refusal::new("rust.error.keyLossNotDetected"));
    }
    if WIPE_RUNNING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err(Refusal::new("rust.error.keyLossWipeRunning"));
    }
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        let data_dir = crate::known_data_dir()
            .ok_or_else(|| "the app data directory is not known".to_string())?;
        crate::reset::run_key_loss_reset(
            crate::reset::fault_injection(),
            &data_dir,
            crate::db::delete_db_key,
            crate::reminders::clear_android_state,
        )
    })
    .await;
    WIPE_RUNNING.store(false, Ordering::SeqCst);
    outcome
        .map_err(|e| Refusal::from(e.to_string()))?
        .map_err(Refusal::from)
}

/// Republish the paired-phone reachability toggle from the live connection,
/// mirror of [`refresh_close_to_tray_from`]. A closed connection leaves the
/// mirror as it was, and its default is the same "on" the absent-row rule
/// gives.
pub(super) fn refresh_paired_reachable_from(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let Ok(conn) = lock_conn(&state) else {
        return;
    };
    crate::refresh_paired_reachable(&conn);
}

/// Publish the paired-phone reachability toggle the Settings page just wrote
/// (durable pairing).
///
/// The window-close handler runs on the event loop where the connection must
/// not be touched, so the renderer tells Rust the new value here, after the
/// row is written, and the handler keeps reading memory only.
///
/// The row is already persisted by the caller, so a failure to deliver this
/// in-process copy cannot lose the setting — the next boot reads it back.
#[tauri::command]
pub fn paired_reachable_set(enabled: bool) -> CmdResult<()> {
    crate::publish_paired_reachable(enabled);
    Ok(())
}

/// Publish the close-to-tray toggle the Settings page just wrote.
///
/// The window-close handler runs on the event loop, where the database
/// connection must not be touched (D1: `db_batch` holds that mutex for a whole
/// import batch, and `backup_safety_copy` across its checkpoint and file copy).
/// So the renderer tells Rust the new value here, after the row is written, and
/// the handler keeps reading memory only.
///
/// The row is already persisted by the caller, so a failure to deliver this
/// in-process copy cannot lose the setting — the next boot reads it back.
#[tauri::command]
pub fn close_to_tray_set(enabled: bool) -> CmdResult<()> {
    crate::publish_close_to_tray(enabled);
    Ok(())
}

/// Tell Rust which language the interface is in (D7).
///
/// The tray menu and the boot-failure dialogs are built before the renderer can
/// answer anything, so they cannot read the catalogue; this records the choice
/// where they can find it (`ui-locale`) and relabels a tray that is already up.
/// Called at boot and on every language switch. An unknown tag is refused
/// rather than guessed: the marker is what boot reads, and a wrong value there
/// would outlive the session that wrote it.
#[tauri::command]
pub fn ui_locale_set(app: tauri::AppHandle, locale: String) -> CmdResult<()> {
    let locale =
        messages::Locale::parse(&locale).ok_or_else(|| Refusal::new("rust.error.locale"))?;
    crate::publish_ui_locale(&app, locale);
    Ok(())
}

/// Where Rust's boot stands, for the renderer's first read and its error
/// screen (F13).
///
/// `state` is `"pending"` while boot is still running, `"ready"` once the
/// database is open and managed, or `"failed"` — with `error` carrying the
/// cause — when it is not. The renderer waits out `pending` before its
/// first read: the WebView can be live half a second before the database
/// key is even unwrapped, and a read issued in that window fails with
/// "state not managed" and used to latch the error screen for the session.
/// And when boot has failed, the recorded cause is the honest thing for
/// that screen to show — the boot-failure dialog is the desktop's surface,
/// not the phone's.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootStatus {
    pub state: &'static str,
    pub error: Option<String>,
    /// True only for the unrecoverable Android key-loss class: the renderer
    /// shows the fail-closed screen with the explicit wipe action.
    pub key_lost: bool,
}

#[tauri::command]
pub fn boot_status() -> CmdResult<BootStatus> {
    Ok(match crate::boot_phase() {
        crate::BootPhase::Pending => BootStatus {
            state: "pending",
            error: None,
            key_lost: false,
        },
        crate::BootPhase::Ready => BootStatus {
            state: "ready",
            error: None,
            key_lost: false,
        },
        crate::BootPhase::Failed { message, key_lost } => BootStatus {
            state: "failed",
            error: Some(message),
            key_lost,
        },
    })
}

/// Re-run boot from the renderer's error screen (F13): the same retry the
/// boot-failure dialog's Retry button runs, reachable on the phone where
/// that dialog is not the surface the user gets. On success the database
/// state is managed and the window is reloaded; on failure the new cause is
/// recorded for `boot_status` and the dialog path runs as before.
#[tauri::command]
pub fn boot_retry(app: tauri::AppHandle) -> CmdResult<()> {
    crate::retry_boot(app);
    Ok(())
}

/// Factory reset: remove every piece of PurpleMemo-owned local
/// state and report each component's outcome.
///
/// This is the engine, not the policy: the frontend gates it behind an
/// explicit permanent-destruction acknowledgement (Wave 2), and restarts the
/// app only when the outcome says `complete`. The engine stops the pairing
/// listener first, checkpoints the WAL and takes the managed connection (from then on
/// every DB command fails closed with `rust.error.dbClosed`), deletes the
/// database files, the photo tree, the safety-copy tree, the logs, the
/// credential-store key **last**, and the phone's Android-owned state. Anything
/// it cannot remove blocks `complete` and is named in the outcome. The reset
/// creates nothing: the restart's first-run boot owns the new key, database and
/// seed rows.
///
/// The heavy work runs on a blocking thread so a large photo library cannot
/// stall the async runtime; ordering and seams live in
/// [`crate::reset::finish_recorded_reset`], the shared start/finish
/// coordinator where the tests pin them.
#[tauri::command]
pub async fn factory_reset(app: tauri::AppHandle) -> CmdResult<crate::reset::ResetOutcome> {
    let handle = app.clone();
    let outcome =
        tauri::async_runtime::spawn_blocking(move || -> CmdResult<crate::reset::ResetOutcome> {
            let pairing = handle
                .try_state::<crate::pairing_listener::PairingListenerState>()
                .ok_or_else(|| {
                    "pairing listener state is not available — restart the app".to_string()
                })?;
            let db_state = handle
                .try_state::<AppState>()
                .ok_or_else(|| Refusal::new("rust.error.stateUnavailable"))?;
            let lifecycle = handle
                .try_state::<Arc<Lifecycle>>()
                .ok_or_else(|| Refusal::new("rust.error.stateUnavailable"))?;
            // E3: record the reset durably BEFORE anything is deleted — and
            // before the barrier, so a marker that cannot be written aborts
            // the reset while the app still runs normally (nothing was
            // deleted, nothing is refused). A session that dies mid-run then
            // leaves this marker behind, and the next boot's recovery pass
            // finishes the job before first-run initialization can mistake
            // the leftovers for a fresh start.
            crate::reset::mark_reset_started(&db_state.data_dir)?;
            // D2: the session is terminal from the marker on — not from the
            // engine's return. The flag used to be raised after
            // `run_factory_reset`, which left the whole engine (taking the
            // connection, deleting the photo tree and the safety copies) with
            // close-to-tray still armed: pressing the window's close button
            // mid-reset hid the terminal screen behind the tray, and the next
            // launch only raised that hidden window instead of starting
            // fresh. The marker is the honest boundary, because once it lands
            // the reset can no longer be abandoned — a failed engine still
            // leaves the marker, and the next boot's recovery pass finishes
            // the job. A marker that could NOT be written returned above,
            // before this store, so that session keeps ordinary
            // close-to-tray: the rule this flag has always been scoped to.
            db_state.reset_terminal.store(true, Ordering::SeqCst);
            // E1: raise the barrier BEFORE the engine runs. This refuses every
            // writer that arrives from now on (including post-reset photo
            // commands, for the rest of the process) and waits out the photo
            // and safety-copy workers already in flight — so nothing can
            // write back into what the reset is about to delete, and
            // `complete: true` cannot be followed by reappearing files.
            lifecycle.raise_reset();
            // The shared finish coordinator runs the engine and clears the
            // durable marker only when every component — Android-owned state
            // included — reported removed or already absent. A blocked outcome
            // keeps the marker so the next boot's recovery pass retries it.
            let outcome = crate::reset::finish_recorded_reset(
                crate::reset::fault_injection(),
                || {
                    // §11.5 before anything is deleted: the pairing window
                    // must be gone before the database it serves is.
                    pairing.stop_for_reset()
                },
                || db::close_connection_for_reset(&db_state),
                crate::reminders::clear_android_state,
                &db_state.data_dir,
                db::delete_db_key,
            );
            // The session was already terminal before the engine ran (D2);
            // the outcome only decides whether anything is left to finish.
            Ok(outcome)
        })
        .await
        .map_err(|e| Refusal::from(e.to_string()))?;
    outcome
}

/// Restart the app: the
/// next launch takes the existing first-run boot path, which mints a fresh
/// key and seeds a fresh database — the only place that pairing may happen,
/// because the reset itself creates nothing. A thin wrapper over Tauri's
/// restart: no arguments, no logic.
#[tauri::command]
pub fn app_restart(app: tauri::AppHandle) -> CmdResult<()> {
    app.restart()
}

#[cfg(test)]
mod tests {
    use crate::commands::tests::command_sources;

    /// D6/D2: the terminal flag is set once the durable marker is written —
    /// never on command entry, and no longer only when the engine returns.
    ///
    /// A marker that cannot be recorded returns before the flag is raised, so
    /// that session still runs normally and keeps close-to-tray (the D6 rule).
    /// Once the marker IS on disk the reset can no longer be abandoned — a
    /// failed engine leaves it, and the next boot's recovery pass finishes the
    /// job — so the engine that follows (taking the connection, deleting the
    /// photo tree and the safety copies) must not leave close-to-tray armed
    /// over a terminal session. That was D2: waiting for the engine's return
    /// hid the reset result screen behind the tray for as long as the deletion
    /// ran. A source pin because the ORDER is the invariant; `factory_reset`
    /// takes an `AppHandle` and runs the engine through seams, so it is pinned
    /// the same way `lib.rs` pins its tray wiring.
    #[test]
    fn factory_reset_marks_the_session_terminal_at_the_recovery_marker() {
        let src = command_sources();
        let start = src
            .find("pub async fn factory_reset(")
            .expect("factory_reset exists");
        let end = src[start..]
            .find("#[tauri::command]")
            .map(|i| start + i)
            .unwrap_or(src.len());
        let body = &src[start..end];
        let marker = body
            .find("mark_reset_started(&db_state.data_dir)?")
            .expect("the reset is recorded before anything is deleted (E3)");
        let terminal = body
            .find("reset_terminal")
            .expect("the marker marks the session terminal (D6/D2)");
        let barrier = body
            .find("raise_reset()")
            .expect("the barrier is raised before the engine (E1)");
        let engine = body
            .find("finish_recorded_reset(")
            .expect("the shared coordinator runs the engine");
        assert!(
            marker < terminal && terminal < barrier && barrier < engine,
            "order must be: marker -> terminal -> barrier -> engine \
             (found {marker}, {terminal}, {barrier}, {engine})"
        );
        assert!(
            body[terminal..].contains(".store(true"),
            "the flag is set, not merely read"
        );
        assert_eq!(
            body.matches(".store(true").count(),
            1,
            "one store, at the marker: a second one after the engine would \
             leave the window between them with close-to-tray still armed"
        );
    }

    /// E3: the durable marker brackets the engine — recorded before the
    /// barrier and the first deletion, cleared only after a `complete`
    /// outcome. A source pin because the ORDER is the invariant: recorded
    /// too late recreates the crash window E3 describes, cleared too early
    /// loses the recovery record.
    #[test]
    fn factory_reset_records_recovery_state_around_the_engine() {
        let src = command_sources();
        let start = src
            .find("pub async fn factory_reset(")
            .expect("factory_reset is the entry point");
        let end = src[start..]
            .find("pub fn app_restart(")
            .map(|i| start + i)
            .expect("app_restart bounds the body");
        let body = &src[start..end];
        let mark = body
            .find("mark_reset_started")
            .expect("the reset is recorded before it starts (E3)");
        let raise = body
            .find("raise_reset()")
            .expect("the barrier is raised (E1)");
        let run = body
            .find("finish_recorded_reset(")
            .expect("the shared coordinator runs the engine after both");
        assert!(
            mark < raise && raise < run,
            "record -> raise -> run: {mark} {raise} {run}"
        );
        // Clearing the marker on `complete` belongs to the one shared finish
        // coordinator (`reset.rs` pins that rule); a second clear here could
        // drift from it and erase the recovery record of an incomplete run.
        assert!(
            !body.contains("clear_reset_marker"),
            "the marker is cleared by finish_recorded_reset, only on a complete outcome"
        );
    }
}

# Purple Memo Android — IPC surface

Session 5 probe, run against the debug APK on the Redmi Note 14 Pro+
(`4c61bf7a`, USB) with the app unlocked. Every command was invoked **from the
Android webview** through `window.__TAURI_INTERNALS__.invoke` and the answer
recorded. Mutating commands were probed with deliberately wrong argument types:
a serde type error proves the command is registered without running it.

## Verified on Android

| Surface | Probe | Result |
| --- | --- | --- |
| `db_query` | `SELECT 1 AS one` | `[{"one":1}]` |
| `db_execute` | wrong `params` type | registered (`invalid type: integer 123, expected a sequence`) |
| `db_batch` | wrong `statements` type | registered |
| `db_begin` / `db_commit` / `db_reset_txn` | no args | each ran (`null`) |
| `db_rollback` | no open transaction | reached the command (`no open transaction to roll back`) |
| `photo_read` / `photo_delete` | wrong `relPath` type | registered |
| `db_key_save` | wrong `path` type | registered |
| `backup_save_file` / `export_save_file` | no headers | reached the command (`missing x-…-path header`) |
| `backup_safety_copy` | wrong `label` type | registered |
| `backup_import_begin` / `backup_import_end` | no args / lease | window opened and closed cleanly (lease 1) |
| `factory_reset`, `app_restart` | not invoked | destructive; **not** probed from the shell |
| `reminder_sync` | `rows: []` then real rows | `{exact, delivered, scheduled, inexact}` |
| `reminder_exact_state` | no args | `"exact"` / `"inexact"` both observed |
| `reminder_open_exact_alarm_settings` | not invoked in the probe | opens the OS grant screen |
| `clipboard_copy_sensitive` | test value | `30000` (delay ms) |
| `clipboard_probe_read` | no args | debug-only; returned the copied value |
| `plugin:notification|is_permission_granted` | no args | `true` |

The LAN share commands (`share_arm` / `share_start` / `share_stop` /
`share_status` / `share_publish`, probed above at the time) were removed
on 2026-11-16 with the share itself — pairing is the only device-exchange
surface now.

Unknown commands behave as expected: `this_command_does_not_exist` →
`Command … not found`, which is what makes the absences below meaningful.

## Command matrix

Every command registered in `src-tauri/src/lib.rs` is listed here: 73 commands
in two modules (`commands::…`, 55, and the remaining platform modules, 18).
The platform columns describe the branch each command compiles to on Android
and on desktop; the probe column says whether the command was actually invoked
on the phone in the Session 5/6 probes or is covered by the handler and source
branch only. `src/data/ipc.test.ts` reads the `generate_handler!` block in
`lib.rs` and fails if a registered command is missing from this table, or if
the table names one that is no longer registered.

| Command | Android | Desktop | Probe |
| --- | --- | --- | --- |
| `db_query` | Reads the encrypted database. | Same. | Probed: `SELECT 1` |
| `db_execute` | Writes through the lifecycle barrier. | Same. | Probed: wrong args registered |
| `db_batch` | Batched writes through the barrier. | Same. | Probed: wrong args registered |
| `db_begin` | Opens the manual transaction. | Same. | Probed: ran (`null`) |
| `db_commit` | Commits the manual transaction. | Same. | Probed: ran (`null`) |
| `db_rollback` | Rolls back the manual transaction. | Same. | Probed: reached command |
| `db_reset_txn` | Clears the manual transaction state. | Same. | Probed: ran (`null`) |
| `photo_save` | Writes raw photo bytes to the app photo tree. | Same. | Source |
| `photo_read` | Returns raw photo bytes. | Same. | Probed: wrong args registered |
| `photo_read_thumb` | Returns raw thumbnail bytes. | Same. | Source |
| `photo_read_thumbs` | Returns a bounded batch of thumbnails. | Same. | Source |
| `photo_save_thumb` | Writes raw thumbnail bytes. | Same. | Source |
| `photo_delete` | Deletes a photo and its thumbnail. | Same. | Probed: wrong args registered |
| `ocr_status` | Reports the device text reader's engine id and languages. | Same; Windows reports its built-in reader, Android reports none. | Source |
| `ocr_recognize` | Reads one page image with the device reader (raw body). | Windows built-in reader; Android has none and refuses as unavailable. | Source |
| `db_key_save` | Refused: `rust.error.desktopOnly`. | Writes the database key to a chosen file. | Probed: wrong args registered |
| `backup_save_file` | Writes a backup archive to a chosen path. | Same. | Probed: reached header check |
| `backup_snapshot_read` | Reads all requested tables and photo rows in one transaction. | Same. | Source |
| `safety_copies_list` | Lists local safety copies. | Same. | Source |
| `safety_copy_delete` | Deletes one local safety copy. | Same. | Source |
| `backup_safety_copy` | Takes a safety copy and opens the import exclusion window. | Same. | Probed: wrong args registered |
| `backup_import_begin` | Claims the import exclusion lease. | Same. | Probed: lease 1 |
| `backup_import_end` | Releases the import lease and refreshes mirrors. | Same. | Probed: lease closed |
| `key_loss_wipe` | Fail-closed wipe when boot detected an unrecoverable key loss; otherwise refused. | Same command and guard; desktop key loss is handled by the restore path. | Source |
| `close_to_tray_set` | Publishes the in-memory toggle; Android has no tray effect. | Publishes it for the desktop close handler. | Source |
| `paired_reachable_set` | Publishes the in-memory mirror; no effect without a desktop close handler. | Publishes it for the desktop close handler. | Source |
| `ui_locale_set` | Records the `ui-locale` file for boot dialogs. | Records it and relabels the tray. | Source |
| `boot_status` | Reports pending/ready/failed and the key-lost flag. | Same. | Source |
| `boot_retry` | Re-runs boot from the error screen. | Same. | Source |
| `export_save_file` | Writes an export archive to a chosen path. | Same. | Probed: reached header check |
| `pairing_local` | Returns this device's pairing identity and data-line facts. | Same. | Source |
| `pairing_open` | Refused: `rust.error.desktopOnly`. | Opens the LAN pairing listener window. | Source |
| `pairing_close` | Refused: `rust.error.desktopOnly`. | Stops the pairing listener. | Source |
| `pairing_close_for_lock` | Refused: `rust.error.desktopOnly`. | Stops the listener and raises the lock epoch. | Source |
| `pairing_status` | Refused: `rust.error.desktopOnly`. | Reports the pairing listener state. | Source |
| `pairing_identity_status` | Reports the stored pairing identity, including lost/missing. | Same. | Source |
| `pairing_identity_replace` | Mints a new pairing identity after explicit confirmation. | Same. | Source |
| `pairing_phone_pair` | Phone-side sealed pairing client against the scanned desktop. | Registered; the desktop UI pairs as the listener instead. | Source |
| `pairing_snapshot_request` | Phone-side sealed snapshot pull: requests one batch. | Registered; phone-side client, not called by the desktop UI. | Source |
| `pairing_snapshot_applied` | Phone-side sealed snapshot acknowledgement. | Registered; phone-side client. | Source |
| `pairing_snapshot_adopted` | Phone-side sealed adoption receipt. | Registered; phone-side client. | Source |
| `pairing_upload_batch` | Phone-side sealed adoption-upload batch. | Registered; phone-side client. | Source |
| `pairing_upload_commit` | Phone-side sealed upload commit. | Registered; phone-side client. | Source |
| `pairing_upload_status` | Phone-side sealed upload verdict poll. | Registered; phone-side client. | Source |
| `pairing_upload_take` | Registered; no listener window on the phone, so returns `None`. | Desktop panel: takes the staged upload once. | Source |
| `pairing_upload_outcome` | Registered; records an outcome in memory with no listener window to deliver it. | Desktop panel: reports the upload apply outcome. | Source |
| `pairing_sync_push` | Phone-side sealed operation push. | Registered; phone-side client. | Source |
| `pairing_sync_commit` | Phone-side sealed push commit. | Registered; phone-side client. | Source |
| `pairing_sync_pull` | Phone-side sealed operation pull. | Registered; phone-side client. | Source |
| `pairing_sync_applied` | Phone-side sealed apply acknowledgement. | Registered; phone-side client. | Source |
| `pairing_sync_status` | Phone-side sealed sync verdict poll. | Registered; phone-side client. | Source |
| `pairing_sync_take` | Refused: `rust.error.desktopOnly`. | Desktop panel: takes the staged sync push once. | Source |
| `pairing_sync_outcome` | Refused: `rust.error.desktopOnly`. | Desktop panel: reports the sync apply outcome. | Source |
| `factory_reset` | Confirmed destructive reset of all app data and Android-owned state. | Same reset engine. | Not probed (destructive) |
| `app_restart` | Restarts the app process. | Same. | Not probed (destructive) |
| `open_external_url` | Validates `http(s)`/`tel`/`mailto` and starts the matching Android intent. | Registered; refuses with `rust.error.browserStart` (desktop uses `plugin-opener`). | Source |
| `reminder_sync` | Reconciles pending reminders with Android `AlarmManager`. | Refused: Android-only surface message. | Probed: `rows: []` and real rows |
| `reminder_exact_state` | Returns `exact` / `inexact` / `unknown`. | Refused: Android-only surface message. | Probed: both states observed |
| `reminder_open_exact_alarm_settings` | Opens the OS exact-alarm grant screen. | Refused: Android-only surface message. | Source |
| `clipboard_copy_sensitive` | Copies a sensitive clip through the native bridge; returns the clear delay. | Refused: Android-only surface message. | Probed: returned `30000` |
| `clipboard_probe_read` | Debug builds only: reads the clipboard; release builds refuse. | Refused in every build (debug Android only). | Probed on debug APK |
| `keystore_backing` | Reports the Android Keystore backing of the database key. | Refused: Android-only surface message. | Source |
| `system_bars_set_dark` | Sets status/navigation bar icon contrast from Kotlin `SystemBars`. | Refused: Android-only surface message. | Source |
| `take_shared_text` | Takes and clears pending `ACTION_SEND` text from Kotlin `ShareIntake`. | Returns `None`. | Source |
| `widget_publish` | Publishes the bounded day mirror to Android widgets. | No-op (`Ok`). | Source |
| `widget_epoch` | Reads the widget workspace epoch. | Returns `""`. | Source |
| `take_widget_action` | Takes and clears the pending widget action. | Returns `None`. | Source |
| `biometric_status` | Reports strong-biometric availability. | Returns `"unavailable"`. | Source |
| `biometric_authenticate` | Shows the Android biometric prompt. | Returns `"unavailable"`. | Source |
| `mobile_backup_export_begin` | Starts a backup export into the app cache for the system save picker. | Refused: Android-only message. | Source |
| `mobile_backup_export_chunk` | Appends one base64 chunk to the cache file. | Refused: Android-only message. | Source |
| `mobile_backup_export_finish` | Hands the cache file to the Android save picker. | Returns `"unavailable"`. | Source |
| `mobile_backup_export_cancel` | Deletes the cache file and releases the export gate. | No-op (`Ok`). | Source |

## Desktop-only, isolated by construction

| Surface | Mobile answer |
| --- | --- |
| `plugin:updater|check` | `plugin updater not found` |
| `plugin:opener|open_url` | `plugin opener not found` |
| Tray icon, Show/Quit menu, close-to-tray | `#[cfg(desktop)]` in `lib.rs`; absent |
| Single-instance guard | `#[cfg(desktop)]`; Android owns app lifetime |
| `unminimize`, window show/focus | `#[cfg(desktop)]` inside `focus_main_window` |

## Findings from this probe

1. **The updater and the opener were leaking into the mobile build.** Both were
   registered unconditionally, so the phone exposed `plugin:updater|check` and
   `plugin:opener|open_url`. They are now gated with `#[cfg(desktop)]`, and the
   probe above shows the surface is gone.
2. **Update checks on Android now fail with a sentence, not a plugin error.**
   `checkForUpdate()` refuses on Android with "updates are installed from the
   desktop build; this phone is updated by installing a new APK".
3. **External links in notes reach their system handler on Android.**
   `MarkdownLink` keeps calling `plugin-opener` on the desktop; on Android it
   calls the app's own `open_external_url` command, which validates the URL
   again and starts `ACTION_VIEW` for `http(s)`, `ACTION_DIAL` for `tel` and
   `ACTION_SENDTO` for `mailto`.
4. **Two commands are reachable but not safe to probe from the shell**:
   `factory_reset` and `app_restart` act immediately with no argument that can
   be made invalid. Their registration is covered by the handler list, not by
   this probe.

## Reminder and clipboard surface, in one line each

* `reminder_sync(rows)` reconciles the phone's armed alarms with the pending
  rows and returns `{exact, delivered[], armed[], scheduled, inexact}`;
  `delivered` is the device-local delivery state the app settles rows from, and
  `armed` (added after this probe) lists the ids the pass actually put on the
  `AlarmManager` — the app records the water slot only from it, so an arm the
  phone refused leaves the slot to be notified late instead of swallowed.
* `clipboard_copy_sensitive(text)` copies through the native bridge so the
  clip can be marked sensitive and cleared on a timer; `clipboard_probe_read()`
  exists only in debug builds.
* `system_bars_set_dark(dark)` tells `SystemBars` (Kotlin) whether the in-app
  theme is dark, so the status and navigation bar icons keep their contrast
  when the app theme differs from the phone's system theme. The renderer calls
  it from `src/lib/themeChrome.ts` after every theme change; the desktop build
  refuses it with the usual Android-only message.

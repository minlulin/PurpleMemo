# Purple Memo Android — Build Progress Todo

Companion to `docs/ANDROID_DESIGN.md` (decisions). The design review that
produced the risk list was archived outside the repo; its outcomes are in the
phase notes below and in `src/lib/sync/protocol.ts`. Check off as each item
lands; nothing moves to the next phase until its exit gate passes.

---

**Release readiness now (2026-12-21).** Purple Memo 1.0.0 ships schema v28
and the 32-table sync allowlist; the phone UI phases 1–5 and the FixWave
sessions are built, the release APK must be rebuilt at 1.0.0 and the owner's
device checklist (paired sync, reminders, FAB Back, backup restore, reset/key
loss, widget actions) remains the open gate. The session notes below are
history unless they say otherwise.

**Current status (2026-11-19) — read this before acting on a session note.**
The entries below are the state at the session that wrote them, not a live
statement today. These have been answered since:

- **§13.1 `reminder-definition-owner` is settled**, not open: Option A is
  built (`created_by_device_id`, each device arms and settles only its own
  reminders). The ruling is recorded in `SETTLED_DECISIONS` in
  `src/lib/sync/protocol.ts`.
- **A restore does bump the generation and force a re-pair.** `applyBackup`
  writes the bump and the old line's bookkeeping in the same batch as the
  restored rows (`src/lib/backup.ts`, §10.1).
- **The sync engine is called by the app.** `src/data/app.ts` builds the sync
  repo, and the pairing, snapshot and session paths drive it; "nothing calls
  the store" below is Session-1 history.
- **The six engine invariants run** over two real SQLite stores in
  `src/lib/sync/harness.test.ts`; none is skipped.
- **The signed arm64 APK exists** — built and checked on 2026-11-15 and
  2026-11-18; only the owner's Redmi install/upgrade checklist is open.
- **Phone UI phases 1–5 are built (2026-12-19)** — native shell, shared layout
  template, bottom-sheet dialogs on every phone dialog, press motion and CSS
  cleanup. See “UI phases 1–5” at the end of this file; the UI is not yet
  viewed on a device, and the new Kotlin/XML compiles only in the next APK
  build.

Where a later session corrected a paragraph, the superseded text is marked
inline.

## Phase 0 — Contract and feasibility proof (no personal data)

- [x] Write matrix decided: narrow 17-table core, per-operation authority
- [x] Conflict policy decided: per-aggregate (toggles LWW, append-only,
  create-only, one-way Vault)
- [x] Key/lock policy decided: Keystore+HW, app PIN, 1-min grace,
  FLAG_SECURE, key-loss → wipe + re-pair, backup exclusion
- [x] Pairing transport decided: QR primary + numeric fallback, pinned
  device keys, revocation, allowlists
- [x] Support envelope decided: min API 26, arm64-v8a, sideload, rollback
- [x] Sync/restore/key **contracts written** (protocol sketch, backup
  payload rules, restore generation, re-pair rules, first-pair mobile record adoption)
- [x] Cross-device UID contract defined (UUIDs generated on record creation
  from Phase A onward so offline-created data is sync-ready)
- [x] Toolchain pinned: JDK, Android SDK/Build Tools, NDK, Rust targets
- [x] Android project generated and curated in git (despite `gen/` ignore;
  exclude build outputs, SDK paths, signing material)
- [x] Mobile entry point; tray / single-instance / updater / desktop window
  (updater plugin and capability are desktop-only; the phone has none)
  behavior target-gated
- [x] SQLCipher + OpenSSL cross-compile via NDK proven
- [x] SQLCipher create/open/migrate/reopen with a real Keystore-wrapped DEK
  **on a device**: create, close, reopen after `am force-stop`, and reopen
  across an APK update all proven on the Redmi from the same wrapped blob. The
  5→6 migration itself was not replayed there: the only v5 artefact available is
  a `user_version` stamp on an already-v6 schema, and re-running the step
  correctly fails on `idx_notes_browse already exists` and rolls back. This is
  also the recorded proof that a failed migration never boots half-applied; a
  real v5 database is needed for the migration replay.
- [x] Keystore wrap/unwrap, denial/loss handling, reset proven on device:
  tampered blob and missing alias both fail closed with a named message and a
  full local wipe (no crash, no fallback key, no wrong-key decryption), and reset
  removes the blob *and* the Keystore entry. StrongBox is requested and refused
  on this phone, so the DEK is wrapped by a **TEE**-backed key.
- [x] Notification scheduling + permission fallback proven on device: real
  AlarmManager alarms (exact when the grant is held, `setAndAllowWhileIdle`
  otherwise) posted by a broadcast receiver with the app closed. Measured on
  the Redmi: an exact reminder fired **1.9 s** after its due time; with the
  exact-alarm grant denied (the phone's default) the same reminder fired via
  the inexact path **more than 65 s late**, and the Tasks page said so before
  it fired. A reboot drops every alarm, and the boot receiver re-armed the
  pending one (`re-armed 1 reminder(s) after boot`), which then fired — so
  reminders are carried, not lost. Delivery state is device-local: the app
  settles rows from the ids the phone reports as fired, so nothing is
  notified twice.
- [x] Sensitive clipboard write proven on device: the copy marks the clip
  `IS_SENSITIVE` (Android 13+ hides it from the copy preview), kept it for a
  measured **30.012 s**, then cleared it. Best effort, and the UI says so: when
  the app was killed before the timer, the value stayed on the clipboard (the
  test value survived force-stop + relaunch).
- [x] Raw-IPC probe done — see `docs/ANDROID_IPC_SURFACE.md`: every mobile
  command invoked on the device, and the tray / single-instance / updater /
  opener surfaces verified absent from the mobile build.
- [x] Debug APK installs and launches; desktop regression build green (DB key
  comes from the platform key-store seam; `keyring` is desktop-only and never
  linked on Android)

**Exit gate:** documented contracts (including UID and first-pair adoption rules),
reproducible native build, encrypted vertical-slice prototype, no mock key path in
any personal-data build.

## Phase A — Secure encrypted vertical slice

- [x] Mobile shell: bottom tabs (Dashboard|Tasks|Budget|Shopping|More),
  More sheet, Android back stack
- [x] FAB speed-dial for creation only (Add Note, Add Task, Add Income,
  Add Expense, Add Shopping Item — habit check-ins live on Dashboard/Habits)
- [x] Bottom sheets, safe-area insets, keyboard-aware layouts — the phone's
  dialogs open as bottom sheets (`Dialog` `sheet` prop, `modal-sheet` styles),
  as do the More sheet and the search filters; safe areas use
  `env(safe-area-inset-*)`, and the shell follows the keyboard inset. Since
  2026-12-19 Settings edits save on tap (the PIN change is an inline card, not
  a Save/Cancel sheet).
- [x] Real Keystore protection from the first personal record (never mocked)
- [x] Lock/background: 1-min grace, FLAG_SECURE, cache eviction on pause
- [x] Stable cross-device UIDs generated on record creation from day one (emulator proof: note/task/shopping rows and seeded wallets all carry UUID-v4 UIDs; duplicate UID rejected by UNIQUE index)
- [x] Notes: view + create (emulator proof: explicit note form and Dashboard quick capture)
- [x] Tasks: view + create + mark done (emulator proof: task moved to COMPLETED and persisted)
- [x] Shopping: view + create + toggle bought (emulator proof: list/item created and bought state persisted)
- [x] Mobile migrations run clean on a fresh install (emulator proof: onboarding booted clean with PRAGMA user_version=7, 17 UID indexes, and five seeded wallets backfilled)
- [x] Repository-level tests for the three flows (npm run verify: JS 879 tests and Rust 196 tests)
- [x] Search/dashboard show no excluded-module data (SQL allowlist + emulator probe: journal/contact/memory rows excluded; note/task rows returned)

**Exit gate — PASS, 2026-11-05** (emulator `emulator-5554`, fresh x86_64
debug APK from `aba467b`):

- [x] **Offline create/toggle works.** A note, a task and a shopping item were
  created through the UI without a network; the task moved to COMPLETED and
  the item to bought. Read back through `db_query`: note `3982e797…`, task
  `212301c3…` (`done=1`), list `655fe677…`, item `42c8e8de…` (`done=1`),
  `PRAGMA user_version=7`.
- [x] **Process death passes.** `am force-stop` then relaunch landed on the
  PIN screen; after unlock the same UIDs and both `done=1` states were there —
  no data loss, no crash.
- [x] **Background lock passes.** HOME for 30 s resumed straight into the
  Dashboard; HOME for 75 s showed the "Session Locked" PIN screen. FLAG_SECURE
  is on the activity window (`fl=… SECURE …`), and `screencap` of the focused
  app was black (2,830 non-black pixels of 2,592,000 — the status bar only;
  704,243 when a system dialog sat over it).
- [x] **Key loss fails closed, both runs.** (1) Tampered `db-key.wrapped`:
  boot refused with *"the wrapped database key … could not be unwrapped (the
  wrapped key file is not a blob this build understands); the Android
  Keystore key that protected it is gone"*, wiped DB + WAL/SHM + blob + logs
  and the Keystore entry (`Keystore entry removed=true`), and stayed alive
  (pid 5054) with the wipe/re-pair sentence in `boot-error.log`.
  (2) Blob intact, alias removed from `persistent.sqlite` with `keystore2`
  stopped: boot named the missing key (*"the Keystore key
  purple_memo_db_key_wrap_v1 that wrapped the database key is gone"*), wiped
  the same surface (`Keystore entry removed=false`), stayed alive (pid 5388).
  Each following launch was a clean first run.
- [x] **Reset removes all owned state.** `factory_reset` with data present
  returned `"complete":true` — database/logs/keyring_key `removed`,
  share/photos/backups `already_absent`; no `purple-memo.db*`, no
  `db-key.wrapped`, no `boot-error.log` remained, and the Keystore alias row
  count went 1 → 0. The next launch was the first-run setup screen. (The
  surviving `app_webview/` and `cache/` dirs are platform WebView caches, not
  part of the reset contract; a grep for the test note's text found no
  personal data in them.)
- [x] **Desktop `npm run verify` green.** exit 0: lint, typecheck, JS 879/879,
  Rust 196/196, clippy, fmt:check and build.

Note: the emulator has no StrongBox/TEE, so its wrapping key is
`backing=software`; the Redmi's Phase 0 run was TEE-backed. Same code path,
weaker hardware.

## Phase B — Complete offline companion

- [x] Dashboard: in-hand money (recorded balance) + tasks + pinned notes +
  today's habit check-ins — emulator proof: one wallet with entries (1,200.00
  in, 200.00 out) showed **မှတ်တမ်းရှိ လက်ကျန်ငွေ / Recorded balance 1,000.00**
  and `Cash 1,000.00`; one task due today, one pinned note and one habit showed
  exactly those rows and no others; the task's mark-done and the habit's
  check-in both persisted across `am force-stop` + relaunch (`tasks.done=1`,
  `habit_logs` row with uid). No wallet → the guided empty state, not `0.00`
  invented as a balance.
- [x] Budget: wallet views + append-only entry forms (via FAB & Budget tab) —
  emulator proof: one income (500.00) and one expense (30.00) added through the
  FAB speed-dial, one expense (20.00) through the Budget tab; all three carry
  UUID-v4 `uid`s (0 NULL uids in either ledger table), and Cash moved
  1,000.00 → 1,450.00 exactly. No edit/delete control exists in the wallet
  entry list — only the append-only disclosure.
- [x] Business: view + create jobs (no payment fields on mobile) — emulator
  proof: one job (45,000.00, “Printer board repair”) created from the Business
  screen and one (18,000.00, “Outlet rewiring”) through the FAB speed-dial;
  both persisted across `am force-stop` + relaunch with UUID-v4 `uid`s,
  `paid_cents = 0`, `status = 'open'`, each showing its full total as
  outstanding. Only New job / Save job controls exist — no amount-paid field,
  no mark-paid action.
- [x] Loans: view + create (no repayment fields on mobile) — emulator proof:
  one lent loan (Daw Hla, 20,000.00) from the Loans screen and one borrowed
  loan (Ko Aung, 12,000.00) through the FAB; both persisted across process
  death with UUID-v4 `uid`s, `repaid_cents = 0`, direction and remaining
  balances intact. Form fields are direction, name, amount, due date — no
  repayment control exists on the mobile Loans surface.
- [x] Habits: 1-tap check-ins on Dashboard & Habits page — emulator proof:
  checking in on the Habits page showed checked + “Current streak (days): 1”
  and wrote `habit_logs` (2026-11-06, uid
  `40875a7c-12ed-4f08-bd3b-ca0bbcfb5900`); the Dashboard row then read
  checked; unchecking it on the Dashboard left 0 log rows and the Habits page
  read unchecked; after `am force-stop` + relaunch both surfaces read checked
  again. No add-habit control exists and the FAB has no habit action.
- [x] Vault: lookup + copy, clipboard auto-clear ~30s, UI disclosure —
  emulator proof: the locked list showed only the title (`Email login`, no
  secret rendered); a wrong password read “Wrong password — nothing was
  unlocked.”; the right password revealed `s3cret-8842!` beside a Copy button
  and the best-effort disclosure. Copy returned “clears in 30 s”; logcat:
  `sensitive clipboard set; will clear in 30000 ms` 11:02:03.886 →
  `cleared after 30000 ms` 11:02:33.889 (30.003 s), and the probe read returned
  the value and then `""`. The row is real AES-256-GCM material (40-byte
  ciphertext, base64 salt/iv) beside `vault_setup` + `vault_verify`; only
  Unlock / reveal / Copy controls exist — no create, edit, delete or
  change-password anywhere on the mobile Vault surface.
- [x] Mobile Settings: sync status, pairing UI prototype, permissions,
  lock/security, diagnostics (no desktop tray/key-export/updater controls) —
  emulator proof: SYNC read “Off. This phone is local-only: nothing leaves it,
  and there is no account to sync with yet.” The pairing block drew the QR
  placeholder and a live 6-digit code, and pressing “New code” left the
  `settings` row count unchanged (0 rows written) — nothing sent, nothing
  stored, no network call. PERMISSIONS read the OS: notifications “Allowed”,
  exact alarms “Not allowed. Reminders may arrive a few minutes late.” with the
  “Allow exact alarms” action; the row flipped to “Allowed. Reminders fire at
  the time you set them.” after `appops set … SCHEDULE_EXACT_ALARM allow` and
  back to “Not allowed” after `ignore`. LOCK & SECURITY reported “An app PIN is
  set. One minute in the background locks the app.”, the screenshot/recents
  block, SQLCipher + Android Keystore wrapping, and the key-loss ⇒ wipe ⇒
  re-pair rule. DIAGNOSTICS showed schema version **7**, database size
  **384.0 KB** (96 × 4096-byte pages) and Keystore backing **software** — the
  new `keystore_backing` command reads the wrapped blob's own header. Size
  needed the table-valued pragmas: under SQLCipher `PRAGMA page_size` reports
  `cipher_page_size` as a string, which read as `0 B` until fixed. No tray,
  key-export or updater control exists on this surface.
- [x] Reminders: creating device notifies; exact-alarm permission +
  inexact fallback disclosure — emulator proof: the Tasks page lists pending
  rows under the disclosure (“fires even when Purple Memo is closed … this phone
  schedules and notifies its own reminders; it does not receive the desktop's”).
  A reminder created through the form (`uid
  7f93f2b3-bc70-46b7-9ab7-bdc044b8701f`) logged `armed reminder … (exact)` with
  `exactAllowReason=permission` in `dumpsys alarm`; with the process killed
  (`am kill`) the alarm still fired — logcat `delivered reminder 2 at
  1793941560363` (11:36:00.363), a real notification posted on
  `purple_memo_reminders` (“Reminder due”), and the row read `fired=1` after
  relaunch. With the grant denied (`SCHEDULE_EXACT_ALARM ignore`) the bridge
  reported `exact=false` and armed `reminder 3 … (inexact)` with
  `window=+1m51s`. A cold boot re-armed the pending row: `re-armed 1 reminder(s)
  after boot` plus the 12:32 alarm back in `dumpsys alarm` at its original
  time, so reminders survive a reboot.
- [x] Accessibility: 48dp targets, TalkBack labels, reduced motion —
  measured on `emulator-5554` with a scripted audit of every interactive
  element on Dashboard, Tasks, Budget, Shopping, the More sheet, Notes,
  Business, Loans, Habits, Vault, Settings and the open FAB menu. Before:
  header/back/lock buttons **44dp**, More-sheet items **44dp**, list rows
  **44dp**, chips **~36dp**, FAB actions **~43dp**, “Try again” links
  **~19dp**, and every shared `.btn`/`.input` **35dp** (the desktop geometry).
  After the fixes: `.mobile-icon-btn` **48×48**, `.mobile-sheet-item`
  **48**, `.mobile-row` **48**, `.mobile-chip` **48**, `.mobile-fab-action`
  **48**, `.mobile-link-btn` **48**, `.mobile-shell .btn/.input` **48**;
  FAB **56×56** and tabs **60** were already above the floor. Under-48
  findings on the final build: **4**, all of them the raw 20dp checkbox glyph,
  which sits inside a 48dp `.mobile-row` label so the tap target is the row.
  TalkBack: enabled and bound on the emulator
  (`com.google.android.marvin.talkback/…TalkBackService`, `Bound services:
  {Service[label=TalkBack …]}`), and the WebView's accessibility tree (what
  TalkBack reads) exposes labels and state — e.g. Dashboard: `RootWebArea |
  Purple Memo`, `button | Lock workspace`, `button | Create something`,
  `navigation | Sections`, `button | Tasks`, `textbox | Quick capture`,
  `searchbox | Search`, `checkbox | Mark done: Morning walk [checked=false]`;
  locked: `heading | Purple Memo is locked`, `textbox | PIN`, `button |
  Unlock`, `button | Forgot PIN?`. Toggle labels now carry the record
  (`Mark done: {title}`, `Mark bought: {title}`) instead of a bare verb, in
  English and Burmese. Reduced motion: `settings put global
  animator_duration_scale 0` made `(prefers-reduced-motion: reduce)` match and
  every transition report `1e-05s` (the global 0.01ms rule), with
  `.mobile-shell`’s height transition switched off outright; back to `1` and
  the shell transition reads `0.12s` again.
- [x] Empty states + first-run (no wallet/category → guided, never invented) —
  **walked end to end on a fresh install (Session 6, `emulator-5554`)**. Setup was
  completed with genuine input events, never CDP value assignment: `pm clear`,
  launch, tap the PIN field, `input text` for PIN / confirm / question / answer,
  TAB to “Set PIN and continue”, ENTER. Proof the setup landed: the app left the
  form for the Dashboard, the next launch demanded the PIN, and the database read
  `PRAGMA user_version = 7` with `pin_hash`, `security_question` and
  `security_answer_hash` in `settings`, every data table empty and the five
  seeded wallets present. Every surface was then opened with real taps, and its
  empty state recorded verbatim:

  | Surface | Empty state shown on the fresh install |
  |---|---|
  | Dashboard | `RECORDED BALANCE 0.00` with the five seeded wallets at `0.00` — rows that exist in the database, nothing invented; `DUE TODAY` “Nothing due today.”; `PINNED NOTES` “No pinned notes yet.”; `TODAY'S HABITS` “No habits yet. Habits are created on the desktop.” |
  | Tasks | “Nothing due — enjoy it.”, then the REMINDERS disclosure (“Scheduled with this phone's own alarm clock … it does not receive the desktop's.”) and “No reminders yet.” above the add-reminder form |
  | Budget | “Entries are append-only on the phone: you can add a record here, but never edit or delete one.”; every seeded wallet reads `0.00` / “Tap for entries” |
  | Shopping | “No lists yet — create one below to start your shopping list.” beside `Create list` |
  | Notes | “No notes yet — create your first note.” beside `New note` *(button removed 2026-12-19; the FAB creates notes)* |
  | Business | “No jobs yet. Add one here, or record it on the desktop — nothing is invented here.” |
  | Loans | “No loans yet. Add one here, or record it on the desktop — nothing is invented here.” |
  | Habits | “No habits yet. Habits are created on the desktop.” |
  | Vault | “There is no vault on this phone yet. Set up the vault password on the desktop, then come back — this screen never creates one.” |
  | Settings | no empty state to walk (sync, pairing, permissions, lock, diagnostics all populated): SYNC reads “Off. This phone is local-only …”, DIAGNOSTICS schema version `7`, Keystore backing `software` |

  No surface showed a bare list, a crash, a failing “Try again”, or a row from an
  earlier install; no balance was printed that the database does not hold. Honest
  caveats, recorded rather than smoothed over: the three Dashboard section
  placeholders (“Nothing due today.”, “No pinned notes yet.”) and “No reminders
  yet.” are terse — labelled rather than guided — and each sits beside a working
  create control (Quick capture and the reminder form; the old `New task`
  button was removed on 2026-12-19 and the FAB creates tasks now), so the copy
  was left as written rather than reworded in a verification session; and the
  “no wallet at all” branch cannot be reached on a fresh install because the
  schema seeds five wallets, whose zero balances are real rows, not invention.

  Harness note for later sessions: `adb shell input tap` did **nothing** while
  the first-run `GrantPermissionsActivity` (POST_NOTIFICATIONS) dialog sat on top,
  and again while a stale `InputMethod` window reported `mIsInputViewShown=true`
  with `mInputShown=false`. Taps only land once the dialog is dismissed
  (`pm grant … POST_NOTIFICATIONS` then BACK) and `dumpsys input_method` shows
  `mIsInputViewShown=false`; key events still reached the WebView throughout,
  which is what made the failure look like a React problem. CDP was used only to
  read text and geometry, never to write a value.

- [ ] Signed APK distribution + update/rollback documentation — docs written
  (`docs/ANDROID_DISTRIBUTION.md`: key creation, `key.properties`, the
  arm64-only release build, `apksigner verify`/`sha256sum` checks, the Redmi
  install checklist, the upgrade path and the lossy rollback). The signed
  artefact has since been produced and checked: the aarch64 release builds of
  2026-11-15 and 2026-11-18 finished, and `npm run check:android-apk` accepted
  the release-key DN, certificate SHA-256, `versionCode 2000`, `versionName
  0.2.0` and `arm64-v8a only` (see `docs/ANDROID_TOOLCHAIN.md`, "Session 5").
  Unticked only for the owner's Redmi checklist in
  `docs/ANDROID_DISTRIBUTION.md` §4 (install, first run, TEE backing, reminder,
  `FLAG_SECURE`) and the upgrade/rollback drills — the agent that wrote these
  docs never touched that phone.

  **Release-profile check.** The `icu_locale_core` override is no longer
  "unverified": both completed builds compiled that crate under the release
  profile with no ICE, and produced the signed APK. The stanza stays, and
  `docs/ANDROID_TOOLCHAIN.md` ("The release-profile ICU stanza — confirmed")
  records the evidence. The Windows toolchain workarounds around it (perl
  module tree, sh/gmake shim, `MAKEFLAGS`) are documented in the same file.
- [x] Writable sync stays **disabled** (pairing UI may exist, sync does not run)
  — re-proved on the final build: “New code” on the Settings pairing block
  left the `settings` row count at **5 → 5**, no key is exchanged and no
  network call is made. With the exact-alarm grant denied
  (`SCHEDULE_EXACT_ALARM ignore`) the bridge reports `inexact` and the Settings
  row discloses the delay; restoring `allow` reports `exact` again.

**Exit gate:** device-matrix pass; permission denial, reboot, timezone
change, TalkBack, low-memory/process-death covered; limitations disclosed;
signed install/upgrade reproducible.

**Phase B exit gate — PASSES EXCEPT THE SIGNED RELEASE APK (2026-11-07;
empty-state item closed in Session 6).** Only `emulator-5554` was
used (x86_64, software Keystore backing); everything below is emulator truth,
and the Redmi (arm64, TEE-backed Keystore, signed-APK install) has proved
nothing in this session.

- **Permission denial — PASS.** `SCHEDULE_EXACT_ALARM ignore` +
  notification-blocked: `reminder_exact_state` returns `inexact`, the Settings
  row says so, and reminders still arm (Session 4 measured the inexact window
  at `+1m51s`); the app keeps working. Restored to `allow` afterwards.
- **Reboot — PASS (Session 4, same alarm path).** Cold boot re-armed the
  pending row (`re-armed 1 reminder(s) after boot`) at its original time.
  This session changed no alarm code.
- **Timezone change — PASS with a caveat.** `persist.sys.timezone`
  Asia/Yangon → Asia/Tokyo moved the system clock (`Sat Nov 7 14:30 JST`) and
  every `reminders.remind_at` value was **unchanged**; no reminder was lost
  and no due time shifted. The WebView keeps its original zone for the life of
  the process (`Date` still reported GMT+0630) and follows the new one on the
  next launch — so a zone change needs an app restart before new reminders are
  read in the new zone. Not a data bug; worth a note in the release notes.
- **TalkBack — PASS** (see the Accessibility item).
- **Low-memory / process death — PASS.** Repeated `am force-stop` and the
  appops-driven kills throughout this session: relaunch always came back to the
  PIN screen, and after unlock the records and toggle states were intact (the
  earlier sessions' `done=1` rows survived; no crash in `logcat`).
- **Limitations disclosed — PASS.** Emulator software Keystore (`backing`
  reads `software` on Settings), inexact fallback and its delay, pairing
  prototype writing nothing, reminders being device-local, Vault clipboard
  clear being best effort: each is stated where the user meets it.
- **Signed install/upgrade reproducible — PARTIAL.** The signed arm64 APK has
  been built twice and passed `check:android-apk` (2026-11-15 and 2026-11-18);
  the owner's Redmi install, upgrade and rollback checklist in
  `docs/ANDROID_DISTRIBUTION.md` is still open.

- **Empty states + first-run — PASS (Session 6).** Fresh install, setup
  completed through real input events, every surface walked and its guided
  empty text recorded verbatim (see the item above).

**Phase B is closed (2026-11-07).** MinLulin closed it on 2026-11-07:
Session 6 (`a02b5c9`), exit gate "PASSES EXCEPT THE SIGNED RELEASE APK",
gate FULL GREEN (TS 898 + Rust 196). The signed release artefact (Blocker 2,
a separate toolchain track) was parked as a **release-time item**; it was
built and checked twice afterwards (2026-11-15, 2026-11-18 — see
`docs/ANDROID_TOOLCHAIN.md`), and only the owner's Redmi install/upgrade
checklist remains (`docs/ANDROID_DISTRIBUTION.md`). It was **not** a Phase B
gate item, so it never held the phase open.

## Phase C — Staged sync, narrow first

- [x] Protocol specification + failure-injection harness — **written
  2026-11-08, approved 2026-11-10** (approved by Muus on MinLulin's delegation —
  he asked Muus to approve it. The approval is of the spec as the working
  contract, with two recorded exceptions: §10.1's "and by a re-pair" wording is
  wrong and Wave 3 (D3) removes it. *Superseded: the restore-generation bump
  was implemented (see `applyBackup`) and the six harness invariants now run;
  this parenthetical records the 2026-11-08 state.*) Spec: protocol v1 in
  `docs/ANDROID_SYNC_PROTOCOL.md`, superseding `ANDROID_DESIGN.md` §5 wherever
  they conflict (`updated_at` LWW + watermark replaced by Lamport version
  stamps and transactional cursors).
  **Harness:** `src/lib/sync/protocol.ts` (pure rules),
  `src/lib/sync/harness.ts` (two-peer simulator, fault injection, oracles),
  `src/lib/sync/harness.test.ts` (verdicts).
  **Injections implemented (9):** `mid-apply-kill`, `duplicate-delivery`,
  `clock-skew`, `conflicting-offline-edits`, `delete-vs-edit`,
  `cascaded-child-delete`, `revoked-peer`, `old-backup-restore`,
  `desktop-only-leak`. *Superseded: the six invariants below were registered
  as pending here and now run over the real stack — see `harness.test.ts`.*
  They are: two
  populated peers converge; retry idempotent; interrupted apply loses no
  acknowledged write; tombstones propagate incl. cascades; revoked peer
  rejected; desktop-only rows never appear on the peer.
  **§13.1 `reminder-definition-owner` — settled 2026-11-13 (Option A as
  built:** reminder definitions two-way, `created_by_device_id`, the creating
  device notifies**)**. It lives in `SETTLED_DECISIONS`; the "open decision"
  wording that stood here is history. §13.2 (conflict losers → per-device
  local trash) was confirmed, not open.
- [x] Schema & storage work — **written 2026-11-08, storage tests green,
  engine not started** (schema **v8**, migration 7→8). Six device-local
  tables: `sync_state` (§1.2 device id, §4.2 Lamport counter, §1.3 last
  seq, §10 generation + re-pair flag), `sync_outbox` (§6.1–§6.2: op id,
  table + uid, stamp, field stamps, payload, base counter),
  `sync_outbox_delivery` (§6.5 per-peer acks), `sync_tombstones` +
  `sync_tombstone_acks` (§5.1–§5.4; a cascaded child gets its own),
  `sync_peers` (§6.4 cursors, §10.2 paired generation, §11.3 revocation).
  Plus nullable `reminders.created_by_device_id` — **pending MinLulin's
  §13.1 call, reversible, nothing wired to it**. Write path:
  `src/lib/sync/store.ts` returns batch statements, so an outbox row
  commits in the same transaction as its mutation (§6.1) and a cursor
  moves only inside the apply transaction (§6.4). Migration proof: an
  honest v7 fixture seeded across the 17 synced tables migrates to
  `user_version = 8` with every row and uid intact, and every new
  table/index matches a fresh baseline (Rust). Storage tests on real
  SQLite, no stubs (`store.test.ts`): atomicity both ways, seq/Lamport
  monotonic across pruning, tombstone survives a cascade, cursor
  honesty, acks prune only when every live peer acked, tombstone GC
  needs a peer, device id stable per install (a wipe mints a new one),
  restore bumps the generation and forces re-pair, allowlist refusal,
  §13.1 marker unread. *(Superseded: the six invariants now run, the app
  calls the store, and `applyBackup` bumps the generation in its own batch —
  this paragraph records the state before Stage 1 landed.)*
- [x] Pairing & bootstrap — **written 2026-11-08; core, sealed envelope and
  LAN listener green, Stage 1 not started** (no QR rendering and no device
  run yet — see the last paragraph). CORE:
  `src/lib/sync/pairing.ts` — offer + QR payload (`purplememo-pair://v1`),
  6-digit code with a **120 s lifetime** and a **5-attempt lockout**
  (single-use; malformed input costs no attempt), key fingerprints for the
  on-screen comparison, hello admission in §7.1 order (revoked → unpinned →
  key mismatch → pairing id → protocol → schema → generation → stale pin),
  the §11.4 re-pair guard (refuses while the outbox owes writes unless the
  user discards), and a listener state that is idle except while pairing is
  open. Pins, revocation and re-pair are the Session 2 store statements
  (`pinStatements`, `revokePeerStatements`, `rePairStatements`; re-pair
  zeroes both cursors and drops the old pairing's acks). BOOTSTRAP:
  `src/lib/sync/bootstrap.ts` — `planBootstrap` counts snapshot / upload /
  alreadyKnown / desktopOnly with `deletions: []` always, uploads keep the
  phone's own UIDs (a second attempt uploads nothing), `batchSnapshot`
  honours 200 ops / 256 KiB and never splits an aggregate, `resumeAdoption`
  re-takes an interrupted snapshot (§8.4), `conflictLosers` archives only
  Notes/Tasks/Shopping with the "Conflict copy — kept on this device only"
  label, `adoptionSummary` is §9.3's plain count. TESTS (6 + 6, real SQLite
  from the shipped v8 DDL with real `sync_peers` rows, no stubs): redeem
  once → pin both sides → later hello admitted; expired / used / locked
  refusals; a revoked peer refused before any effect (no outbox or delivery
  row written); key / pairing / generation / protocol / schema refusals;
  re-pair zeroes cursors and clears the revocation; adoption keeps every row
  (counted on both sides) and uploads new UIDs only; bounded
  aggregate-safe snapshot; interrupted snapshot re-taken; trash only for
  **SESSION 4 (2026-11-08): the §11.6 library + framing choice is recorded
  in the spec (§11.6.1), and the QR path is built and proven** —
  `src/lib/sync/qr.ts` turns the offer into an SVG or RGBA pixels and decodes
  it back through `parseOffer` (`qrcode` 1.5.4, `jsqr` 1.4.0, `@types/qrcode`
  **SESSION 5 (2026-11-08): the envelope, the device keys and the listener are
  built and proven** — `src-tauri/src/envelope.rs` + `src/lib/sync/envelope.ts`
  implement one wire format (`{"header":{…},"body":"<hex>"}`, the header as
  AEAD associated data, a 24-byte nonce, lowercase hex) with `x25519-dalek` 2 +
  `chacha20poly1305` 0.10 in Rust and `@noble/curves` 2.4.0 + `@noble/ciphers`
  2.4.0 in TypeScript — two crates and one package, each a published primitive
  §11.6 names. **Cross-tested both directions on the exact bytes the other side
  produced**: `__fixtures__/envelope-from-ts.json` is opened by the Rust test,
  and `envelope-from-rust.json` is written by the Rust test and opened by
  TypeScript, so neither side proves itself against its own output. Refusals run
  on real bytes — flipped ciphertext, altered counter, altered nonce, a
  stranger's key, replay, foreign recipient, foreign sender, garbage — and each
  names its reason. The long-term keypair lives in `pairing_key.rs` over the
  key-store seam: keyring entry `pairing-identity-key` on desktop,
  `pairing-key.wrapped` with its own non-exportable Keystore alias (magic
  `PMPK1`) on Android; the secret is never serialized and never printable (its
  `Debug` shows the fingerprint), a stored value that is not a key fails closed
  instead of being replaced, and a factory reset deletes the slot so the next
  launch mints a new keypair and device id. The listener is
  `src-tauri/src/pairing_listener.rs`: `std::net` (a hand-rolled HTTP head on a
  `TcpListener` — `tiny_http` was never a dependency and the earlier line here
  said so wrongly), `POST /pair/hello`, a
  four-byte big-endian length-prefixed UTF-8 JSON body (the phone's half is
  `src/lib/sync/frame.ts`, pinned to the same `00000011` vector on both sides),
  admission in §7.1 order (revoked → unpaired → envelope version/recipient/
  sender/replay/tag → message-kind allowlist → pairing id → protocol → schema →
  data line), an ack sealed back to the peer, and **no effect on any refusal**
  (the only effect of an accepted hello is advancing the replay counter).
  Lifetime is a property of the socket, not a flag: `stop` joins the accept
  thread and then proves the port itself is refused — tiny_http frees the
  socket on its own thread, so the join alone proves nothing; the reset path is
  wired today, and the lock/background call sites arrive with the pairing
  panel — 14
  loopback tests prove an accept while open and a refused connection after
  stop, lock and reset. **Both interpretations settled 2026-11-08 (MinLulin
  delegated them to Muus; Session 5b implemented them):** (1) §11.6.1’s
  *ephemeral* X25519 is what the code now does — a fresh ephemeral keypair per
  message, combined with the static agreement through `HKDF-SHA256(dh_eph ||
  dh_static)`, `salt` = the pairing id and `info` = protocol + sender + receiver
  + pairing (Session 5b; the static-static deviation is gone, so no recorded
  gap remains); (2) a changed peer key is still refused as `unauthenticated`,
  accepted as implemented, because naming the presented key would mean
  accepting an unpinned envelope (§11.2). Added dependencies: `hkdf` 0.13.0
  (Rust, HKDF-SHA256 — already a transitive pin in `Cargo.lock`) and
  `@noble/hashes` 2.4.0 (TypeScript HKDF — already in the tree through
  `@noble/ciphers`).  **SESSION 6 (2026-11-09): the desktop panel and the phone’s entry are wired;
  the two-device run did not happen.** Q.1 — the desktop Settings has a
  Pairing section (`src/components/PairingPanel.tsx`, state in
  `src/lib/sync/pairingPanel.ts`) over four real commands (`pairing_local`,
  `pairing_open`, `pairing_close`, `pairing_status`): the offer is minted by
  `pairing.ts`, drawn from `qr.ts`’s matrix, and shown only while the listener
  is bound and the code is live; expiry, lock, app background and the panel
  closing all call `pairing_close`, which resolves only after the port refuses
  a connect (§11.5). The listener gained the code-confirmed rendezvous the
  spec describes in §11.1/§11.6.1 — `POST /pair/request`: the code gates the
  rendezvous only, the presented key is pinned for the window, the ack is an
  ordinary sealed envelope — **new wire surface, since §11.6.1 does not name
  the request message; MinLulin’s approval is required**. Q.2 — the phone’s
  pairing block is real (  `src/components/MobilePairingCard.tsx`, logic in
  `src/lib/sync/mobilePairing.ts`): camera frames decode through `jsqr` →
  `parseOffer`, a typed code goes through `redeemCode`, and each refusal is the
  module’s own wording. The camera path is **built and proven against a
  rendered QR fixture, not on a camera**. The phone’s sealed client **is built
  now** — `pairing_phone_pair` (Session 7 T1) sends the sealed request, opens
  the ack and answers with the sealed hello, so the card can pair for real;
  the sentence here that said the phone “cannot yet send its key” was true in
  Session 6 and is not any more. **Still open in this item: the two-device run
  (Q.3).** *(The paragraph that used to sit here said the emulator booted but
  no pairing could complete, because the phone had no sealed client and no
  adoption engine. That was true until Session 7 T1/T2 built both; it is kept
  only as the record of why Q.3 was open, and the two-device run is now the
  one thing missing.)*
  **SESSION 7 (2026-11-10): the snapshot transport is built on both sides; the
  upload and the two-device run are not.** T1 added `/pair/snapshot` to the
  desktop's listener (`pairing_listener.rs`, `pairing_snapshot.rs`,
  `commands.rs`): the snapshot is read once per window and held, admission is
  the SAME path the hello uses (no route can lose a check), and the batch
  budget is **30 KiB** of rows — not the 48 KiB this item first said, and not
  32 KiB, because `envelope::seal` hex-encodes: measured here, a full batch is
  30,660 bytes of plaintext → 61,641 sealed → **61,645 framed of 65,536**, and
  32 KiB of plaintext seals to 65,857 and is refused. Two tests pin that
  boundary. T2 added the phone's half — `request_snapshot` /
  `acknowledge_batch` / `acknowledge_snapshot` in `pairing_client.rs` behind
  `pairing_snapshot_request` / `_applied` / `_adopted` (the pin supplies the key
  and the data line; the webview supplies an address), and `pullSnapshot` in
  `mobilePairing.ts`: every batch is staged in memory with real sealed
  envelopes, then the **whole** snapshot is written in ONE transaction,
  parents-first with `<column>_uid` → `(SELECT id FROM parent WHERE uid = ?)`,
  and only then adopted. `bootstrap.ts`'s `rowBytes` now measures UTF-8 bytes
  (`TextEncoder`), because `.length` counted a Burmese letter as 1 where the
  wire pays 3. **Proof, and which half proved it:** T1's *serve* proof is the
  seeded-desktop test in `pairing_listener.rs` — **4 batches / 78 rows / 1
  tombstone** served and adopted with those exact counts, over loopback with
  real crypto. T2's *pull* proofs are separate and smaller: a 3-row pull and a
  250-row (2-batch) pull in Rust against a live window, and a 4-row / 3-batch
  pull in TypeScript against sealed envelopes it opens with its own keypair.
  **Not done:** the §9.1 upload (a phone's own records still do not reach the
  desktop, and the card says so), and the two-device run. **Wire surface
  approved 2026-11-10 (Muus's call on MinLulin's delegation):** the upload may
  add a `/pair/` route following the `/pair/snapshot` pattern — same `admit`
  path, same envelope, kinds `upload`/`uploaded` — detailed in the upload
  session prompt; no new surface beyond that without approval.
  **PHASE C SESSION 4 (2026-11-11): the two-device run was attempted on the
  real hardware and STOPPED before pairing — evidence, not a pass.** Built and
  installed: the aarch64 debug APK (arm64-v8a only; no other ABI in the
  archive) from dev HEAD `855b1ce`, on the Redmi `4c61bf7a`; the desktop ran
  from this dev clone (`npm run tauri dev`, `target\debug\purple-memo.exe`,
  window "Purple Memo"). The phone was a **fresh install** (no purplememo
  package present), so first-run setup was completed on it through real input
  events (PIN + recovery question); Settings then read **schema version 9** and
  Keystore backing **TEE**. The desktop panel minted a live window: code
  `846404` at `117 s left`, a rendered QR, and "Listening on
  `100.96.0.19:52608`". **Where it stopped:** that endpoint is the
  **CloudflareWARP** adapter's address — `lan_ip()` (then in `share.rs`, now `pairing_listener.rs`) prefers
  `default_route_ip()`, the source address a UDP connect to 192.0.2.1:80 picks,
  so a VPN tunnel's default route wins over the LAN — and the phone cannot
  reach it (`nc -w 3 100.96.0.19 52608` → `nc: Timeout`). The real LAN address
  did not answer either (`nc -w 3 192.168.100.232 52608` → `nc: Timeout`) while
  the same phone reached its own gateway (`192.168.100.1:80`, rc=0) and ARP
  showed both devices behind one gateway MAC (`6c:eb:b6:aa:28:3f`); Windows
  already holds Allow/Public/TCP+UDP inbound rules for the exact dev binary
  (`...\src-tauri\target\debug\purple-memo.exe`). A **control listener** (a
  plain Node HTTP server on `0.0.0.0:8099`, `LISTENING`) showed the same
  `nc: Timeout` from the phone, so the failure is not specific to the pairing
  port: while CloudflareWARP is active on this Public-profile machine, no
  inbound TCP from the phone's WiFi reaches this PC at all — either WARP's
  filters or wireless/wired client isolation at the AP (`ZEN Mobile Service`,
  gateway MAC `6c:eb:b6:aa:28:3f` on both sides). Per the session rule (a wrong
  offer address is reported, never hand-edited) the agent did not pair; the
  owner then tried the phone's own entry by hand and could not complete it (see
  the entry defects below). Nothing was sent and nothing was adopted, so the
  desktop's records are unchanged. The panel was driven by screenshot-and-click on the window
  (WebView2's remote-debugging port never bound, so there was no CDP), and it
  then hit the shell's own lock ("Purple Memo is locked"; the listener closed
  with it, §11.5). The owner supplied the desktop PIN and the run resumed: a
  fresh window minted code `144866` on `100.96.0.19:55559`, and while that
  port was `LISTENING` the phone still timed out on both `100.96.0.19:55559`
  and `192.168.100.232:55559` while answering its gateway in the same breath.
  The run therefore stops at reachability, not at the offered address alone:
  the address is wrong **and** no inbound TCP from the phone reaches this PC.
  **Also observed on the way:** a never-paired desktop shows *"This
  device's pairing key is gone or unreadable"* with the confirmed replacement,
  because `identityRecovery` treats `present: false` as `needed`; and the panel
  shows no device id or key fingerprint of its own before a peer is staged, so
  the run's step 1 (record them "as the panel shows them") has no source on
  screen. **And the phone's pairing entry could not pair at all on that build,**
  independently of the network: *Scan the desktop's QR* answered *"This build
  cannot reach a camera here"* — `getUserMedia` was undefined because the
  generated manifest declared no `android.permission.CAMERA` — and the
  no-camera field is labelled *"Pairing code from the desktop"* while
  `usePastedOffer` runs `parseOffer`, so the six digits the desktop shows were
  refused with *"that is not a Purple Memo pairing code."* (`pairing.ts:327`,
  the `new URL()` catch). The six-digit entry that `redeemCode` serves only
  renders once `offer !== null`, and an offer existed only after a scan or a
  pasted `purplememo-pair://v1?…` URI — which the panel never displayed. So
  §11.1's "manual entry must remain first-class" was unreachable on that build.
  **Both halves are fixed and proven on the Redmi in the same session, after
  the run above was reported:** `AndroidManifest.xml` now declares
  `android.permission.CAMERA` (plus `<uses-feature android.hardware.camera
  required="false"/>`), which is the gate that hides `navigator.mediaDevices`;
  the existing `RustWebChromeClient` then asks for the runtime grant at scan
  time (with the grant revoked, `getUserMedia` brought up
  `GrantPermissionsActivity`), and tapping *Scan the desktop's QR* opened a live
  back-facing stream — `video` visible, `480×640`, track `camera 0, facing
  back:live`. The panel also prints the offer as selectable text under the QR
  with a *Copy pairing string* action (it selects the string when the clipboard
  is refused), and the phone answers a bare six digits with its own sentence
  instead of *"not a Purple Memo pairing code"* (`isBareCode` in
  `mobilePairing.ts`, EN + MY copy). The Q.3 two-device run itself still needs a
  network path the phone can reach.
  **SESSION 4 RETRY — THE TWO-DEVICE RUN IS DONE (2026-11-12, the owner's own
  manual test: Redmi `4c61bf7a` ↔ the desktop, WARP paused for the test, the
  agent on code + build duty only).** The desktop ran a fresh build at schema
  v9, and a rebuilt aarch64 debug APK carried the camera/offer fixes. With WARP
  paused the offer carried the real LAN address (`192.168.100.232`, port per
  window) and the phone reached it — the 2026-11-11 block was WARP, not AP
  isolation. **Pairing completed end to end on real hardware:** the phone's
  camera scanned the desktop's QR (the first real-camera pairing proof), the
  fingerprints were compared, Trust was pressed on the panel, and both sides
  pinned. Three defects the run exposed were fixed and verified, gate green
  each time: accepted sockets inherited the listener's non-blocking mode on
  Windows, so no code entry could be admitted over WiFi (`830a46d`); the panel
  closed the listener the moment a code was redeemed, leaving Trust and the
  pull with no port (`e2cae28`); and the snapshot apply upserted on uid alone,
  so the baseline seeds — the same names under different random uids on each
  install — collided on `UNIQUE (wallets.name)` and rolled the whole adoption
  back (`3bc4596`, the natural-key fold, spec §8.4). After that fix the phone's
  *Copy records from the desktop* completed: the desktop's records arrived on
  the phone as they are, on the owner's own confirmation (both sides held his
  test data and the adopted counts were not captured; he resets both and
  re-tests cleanly, including the desktop-reset → re-pair path). The desktop
  only served throughout; nothing on it changed. **What remains in this item
  is only the §9.1 upload recorded above.**
  **UPLOAD (§9.1) — BUILT 2026-11-12 (implemented by Muus on MinLulin's
  direct order; the device proof is his).** The third route,
  `POST /pair/upload`, follows the approved `/pair/snapshot` pattern — the
  same `admit` path with its own kind allowlist (`upload` / `upload-commit` /
  `upload-status`), the pre-admit revoked check covering it too — and is
  specified in spec §9.6. The listener only **stages**: batches land in
  order (≤200 ops, ≤64 batches, the total declared by batch 0), an identical
  re-send of a staged batch is acknowledged again, anything else out of
  order is `upload-busy`, and the staging dies with the window. The phone's
  client is Rust (`pairing_client.rs`: `send_upload_batch` /
  `send_upload_commit` / `poll_upload_status`, the reply counter restarted
  per upload as a pull restarts it); the status reply is **sealed**, because
  the phone acts on it. Five commands carry it (`pairing_upload_batch`,
  `_commit`, `_status` phone-side; `pairing_upload_take`, `_outcome`
  panel-side), pinned in `pairing-ipc.test.ts`. The desktop apply is the
  panel's settle tick (`applyStagedUpload` in `pairingPanel.ts`): take once →
  validate **every** op first (`readUploadOps`, §3.4 + no local row id) → ops
  whose uid the desktop already holds are §7.2 no-ops (counted, never
  rewritten) → the rest insert in ONE `driver.batch` via `uploadStatements`
  (parents-first, plain `INSERT` + plain stamp insert — **no natural-key
  fold**, deliberately: adoption already folded phone-side, so a collision
  is a same-window race and aborts the apply, reported to the phone with the
  database's own reason) → the verdict is recorded for the status polls
  either way. The phone's flow (`pushUpload` + `readLocalRows` in
  `mobilePairing.ts`) reads its own rows as wire documents (the TS mirror of
  `pairing_snapshot.rs`: FK → parent uid via `LOCAL_FOREIGN_KEYS`, unstamped
  → counter 0 / own device id / `unstamped`), plans against the snapshot the
  same card session just pulled (`planBootstrap` — folded seeds classify as
  already known and are never offered), batches at 200 ops /
  `MAX_PAIRING_SNAPSHOT_BYTES`, commits, and polls the sealed verdict
  (~1 s × 30) — `uploaded` is believed only from that verdict; a `failed`
  verdict and a verdict that never arrives are both reported, never
  believed. An empty plan sends nothing and says so. UI: the card gains the
  upload block under the pull (EN + MY), the panel gains a *Phone upload*
  fact line, and `pullMissing` no longer says the direction is unbuilt.
  Tests: 5 Rust (staging discipline, take-once, the verdict flow, a revoked
  peer refused, the full client flow against a real listener) + TS store
  (plain insert + stamp, parents-first, the collision aborts whole), panel
  (fresh vs known, validation-before-write, rollback reaches the phone, the
  settle tick), phone (the local read's spelling, the validator, the plan's
  exclusion, the verdict cases) and the IPC pins. **With this, the
  *Pairing & bootstrap* item is complete in code.** The remaining proof is
  the owner's device test — create a record on the phone, pair/pull, upload,
  see it on the desktop — run with his clean reset re-test, which also
  covers the desktop-reset → generation bump → needs-re-pair → re-pair →
  §9.4 re-adoption path that has never run on hardware.
- [x] Trash extended for conflict losers of mutable entities (Notes / Tasks / Shopping;
  no trash complexity for append-only Budget or read-only Vault)
  **BUILT 2026-11-12 (schema v10).** `trash_items.entity_type` now names
  `shopping_list` and `shopping_item` beside the five earlier types, and
  `TrashEntityType`, the Trash snapshot column lists and the Trash page carry
  them — ordinary Shopping deletes still do **not** go to Trash, because no
  Shopping screen calls the trash repo (deliberately out of scope). Schema v10
  is the table rebuild that widens the CHECK: a populated v9 fixture proves
  every row survives byte for byte, both indexes come back, the two shopping
  types insert afterwards and an unknown type is still refused. The backup
  payload shape does not change, so there is no format bump, and a v9-era Trash
  row restores into a v10 database and round-trips through a v10 export. The
  copy seam is `conflictCopyStatements(losers, heldRows)` in `sync/store.ts`:
  it turns the §13.2 losers `conflictLosers()` already identifies plus the
  losing rows as this device holds them into `trash_items` INSERTs the caller
  **prepends** to the winning apply's one `driver.batch` (§5.5 — the copy
  commits in the same transaction, on the device that held the losing value).
  Each copy stores the ordinary snapshot shape plus a `conflict` marker (kind
  `conflict_loser`, the §13.2 label, the losing uid, the winning fields).
  Restoring one follows §13.2 and not the ordinary contract: it creates a
  **new record with a new uid**, never revives the loser's uid and never
  touches the winner; the copy then leaves the Trash and syncs as a new record.
  The Trash page shows the label and the winning value beside the copy (EN +
  MY), on the losing device only, and retention is untouched (30 days / 1,000
  items, one path). Habit check-ins, Budget's append-only rows, Vault and
  reminder definitions never archive. **Stage 1's apply engine is the caller
  that wires this seam into live sync** — nothing in `pullSnapshot` or the
  pairing panel calls it yet, by scope. Tests: 6 new TS (same-batch
  composition, a failed batch leaving neither, a non-archiving table producing
  no statements, restore-as-new, the unchanged note/task round-trip, and a
  shopping copy surviving a restart) plus the schema-v10 Rust set.
- [x] Stage 1: Notes / Tasks / Shopping / Habits sync — **DONE 2026-11-13 (Sessions 1-4; exit record at the end of this entry).**
  **Recording half BUILT 2026-11-13 (Stage 1, Session 1).** Every create,
  update and delete on the eight Stage 1 tables — `collections`, `notes`,
  `tasks`, `reminders` (§13.1 Option A: a create also stamps
  `created_by_device_id` from `sync_state`), `shopping_lists`,
  `shopping_items`, `habits`, `habit_logs` — commits its outbox op, its
  `sync_row_stamps` entry and (for a delete) its tombstone in the SAME
  `driver.batch` as the row change (§6.1), so no acknowledged write can exist
  without its sync record. Deletes that cascade locally emit a tombstone per
  removed row (§5.2): a shopping-list delete tombstones every item it held, a
  habit delete every check-in. The Trash delete path carries those statements
  into its own batch (`trashEntity(type, id, extraStatements)`), so the row's
  removal, its snapshot and its tombstone are one transaction. Two note flags
  (`setPinned`, `setArchived`) record as updates of the one column they flip,
  and `deleteCollection` records the notes it unlinks as their own update ops.
  A mutation on any OTHER synced table records nothing and spends no Lamport
  step — Budget's entry create is pinned as that boundary (§12.1).
  **Apply half BUILT 2026-11-13 (Stage 1, Session 2).** `src/lib/sync/engine.ts`
  composes a peer's ops into one `BatchStatement[]`; the caller owns the
  transaction, so the batch commits or does not, and the cursor advance is its
  last statement (§6.4). Validation runs before a single row is written and
  refuses the WHOLE batch, not the offending op (§7.7): an unknown table, a
  table Stage 1 does not move, an unknown kind, a payload that is not an
  object, a foreign key named by a local `*_id` instead of a `*_uid`, or an op
  claiming a device other than the peer whose batch it arrived in. Applying
  merges field by field under each field's own stamp (§4.3), comparing with
  `compareStamps` and nothing else, and composes against an in-batch overlay so
  a batch naming one record twice applies in the order given (§7.6). A create
  the tombstone outranks stays dead and a delete the row outranks does not
  remove it (§5.3). The losing value of a remote conflict is archived on the
  losing device, in the winning apply's own transaction (§13.2) — check-ins and
  reminder definitions excepted. **Two decisions were taken here, not to be re-opened:**
  a reminder *settle is a definition write*, so `settleReminders`,
  `markReminderFired` and `rescheduleReminder` record the fields they change in
  the same batch (a re-arm carries `remind_at` + fired = 0); and an ordinary
  Trash restore records a **create-kind resurrection op under the same uid**,
  while a conflict copy's restore keeps minting a new uid (§13.2) and a purge
  records nothing. That is also why resurrection is a create and not an edit: a
  field-level update cannot rebuild a row this device no longer holds, so it
  writes nothing rather than invent a half-row.
  **Transport and manual trigger BUILT 2026-11-13 (Stage 1, Session 3).**
  `POST /pair/sync` (§9.7) carries the exchange on a fourth route with its own
  kind allowlist, the same `admit` order, the revoked check first, 200-op
  batches and ordered staging: `sync-push`/`sync-commit` from the phone (the
  desktop stages, applies nothing), `sync-pull` serving this device's own
  outbox after the phone's position — read once per window and served from
  memory — `sync-applied`, and one **sealed** `sync-status` verdict. The panel's
  settle tick applies a committed push with `applyOps` and reports the
  outcome; the phone's `sync-applied` becomes this device's `ackStatements`.
  `runSync` (`syncSession.ts`) is the phone's half: push past `cursor_out`
  filtered to the eight Stage 1 tables, pull from `cursor_in` applying one wire
  batch per `applyOps` batch, report the position, and believe the push only on
  the sealed `applied` — the only thing that moves `cursor_out`. The trigger is
  manual only: a **Sync now** action on the phone's pairing card, offered
  whenever a desktop pin exists (with this session's scanned address — the pin
  carries no endpoint, so a fresh scan is needed outside a pairing session),
  plus a sync fact line in the desktop panel.
  **§13.1 delivery filter and the exit invariants BUILT 2026-11-13 (Stage 1,
  Session 4).** One predicate, `remindableHere` (`lib/sync/reminderDelivery.ts`):
  own id, or NULL. Both surfaces call it — the desktop ticker's due-selection
  and the Android pass's rows for arming, notifying and settling, so a device
  never arms or settles a peer's reminder. Three borders stamp a creator so a
  synced reminder never lands without one: the engine writes the create op's
  author (ignoring any payload claim), the snapshot and upload applies stamp
  the sender when the payload carries none, and a real creator id is never
  overwritten. Stage 1's six invariants in `lib/sync/harness.test.ts` now RUN
  instead of skipping, over the real stack (two SQLite stores, the
  repositories' recording, the engine, the session's cursors) through the
  shared `lib/sync/testFerry.ts`. Tests: 9 new TS
  (create/update/delete per table with the op read back from real SQLite, the
  list and habit cascade shapes, the check-in/un-check pair, the Budget
  boundary, and repository-level atomicity where a refused op rolls the whole
  batch back), plus 14 engine tests over two real SQLite stores (Session 2: the
  §4/§5/§7 merge cases, the three §13.2 ones, the settle payloads, and the
  record→delete→restore round trip), plus 5 session tests over two real stores
  (Session 3: a crossed pair, an idle second session, an interrupted pull that
  resumes, a Stage 2 op left home, and the applied verdict's ack), plus 6 Rust
  loopback tests (the route's five — staged-not-applied, ordered batches and an
  identical re-send, the pull's position and single read, the revoked refusal,
  the sealed verdict's keys — and one client walk of push → pull → status),
  plus 5 §13.1 tests (a phone reminder inert on the desktop, a desktop
  reminder unarmed and unsettled on the phone, a NULL creator still firing at
  home, the engine's author stamp beating a payload's claim, and the snapshot
  and upload borders stamping the sender), plus the 6 invariants now running
  with 0 skipped. **STAGE 1 EXIT:** the four sessions are recorded above, the
  filter rule is §13.1 Option A as built (spec §13.1 now records the build),
  and the suite reports no skipped test.
- [x] Stage 2: Budget append-only entries + Business/Loans create-only
  **Budget half BUILT 2026-11-13 (Stage 2, Session 1).** Recording reaches
  Budget's five §2.1 tables — `wallets`, `income_categories`,
  `expense_categories`, `income_entries`, `expense_entries` — on the Stage 1
  pattern: the mutation, its op, its `sync_row_stamps` entry and (for a
  delete) its tombstone commit in ONE `driver.batch` (§6.1). Every create mints
  its uid before the row exists, and an entry payload names its parents by uid
  (`wallet_uid`, `category_uid`), never by a local row number (§3.4). Every
  mutator on those tables records, not only the ones the session listed: a
  rename is an update op, `convertEntry` records the delete of the old uid and
  the create of the replacement under a new one, and `markRecurringPaid`
  records one create per occurrence it books. The §2.2 tables in the same file
  — `expense_limits`, `recurring_payments`, `payables` — still record nothing
  and spend no Lamport step, and the recording test now pins THAT boundary
  (§2.2) instead of the old "Budget records nothing" case.
  **Apply half BUILT 2026-11-13 (Stage 2, Session 1).** The movable set lives in
  one place, `UNLOCKED_TABLES` (`lib/sync/engine.ts`): Stage 1's eight plus
  Budget's five. The engine's stage gate and `syncSession.ts`'s sender filter
  both read it, so a table can never travel to a peer that would refuse it;
  `vault_items` and the Business/Loans tables wait for their own stage. §2.3
  does the authority work with no table-specific branch — a mobile-origin
  wallet or category create is refused, a mobile-origin entry edit or delete is
  refused, and the same edit with desktop origin applies. One addition to the
  insert path (§7.2): a create whose uid — or, for a natural-key table
  (`NATURAL_KEYS`), whose `name` — is already held here writes nothing, so a
  same-name race can no longer abort a batch on a unique index.
  **That gap CLOSED 2026-11-13 (§8.4's fold in the op apply).** The first cut
  answered a same-name create with the same no-op, which kept this device's uid
  and dropped the peer's: a later entry naming the un-adopted parent could not
  resolve its FK (`category_id NOT NULL`) and refused the whole batch.
  `identityOf` now separates the three cases — held by uid → no-op; the
  natural key held under ANOTHER uid → fold; neither → insert — and the fold is
  the very pair the snapshot border already ran, extracted from
  `snapshotFoldStatements` into an exported `foldStatements` in `store.ts` so
  the two borders cannot drift: the displaced identity's stamp is dropped and
  the row is re-keyed onto the incoming uid IN PLACE, so its local `id` — and
  every child already written against it — survives, and a child op naming the
  incoming uid now resolves. The create then lands through §4's merge rather
  than a blind upsert (a create is not a licence to overwrite a newer local
  value), and a create that outranks nothing still carries the row's own stamp
  across to its new key (§4.2). The snapshot's own wording in
  `docs/ANDROID_SYNC_PROTOCOL.md` §8.4 now says which border upserts and which
  merges.
  **Business/Loans half BUILT 2026-11-13 (Stage 2, Session 2).** Recording
  reaches `shops`, `jobs` and `loans` on the same pattern, and a job's payload
  names its shop by uid (`shop_uid`), never a row number. Every mutator records,
  not only the ones the brief listed: a rename is an update op, `deleteShop`
  unlinks each of its jobs with its OWN `jobs` update op (`shop_uid: null`) and
  tombstones only the shop, and `deleteJob` / `deleteLoan` tombstone their uid.
  The payment paths record exactly the fields they change — `recordJobPayment`
  one `jobs` update of `{paid_cents, status}` and `recordRepayment` one `loans`
  update of `{repaid_cents}` — and the income/expense row a payment books is a
  synced row, so it records its own create in the same batch (§6.1) through one
  shared `ledgerCreateEntry` in `lib/budget.ts`. `payables` still records
  nothing and spends no Lamport step (§2.2); `markPayablePaid`'s expense entry
  records, the payable does not. `ShopRow`, `JobRow` and `LoanRow` now type the
  `uid` column the schema has carried since v7.
  **Apply half, Session 2:** `UNLOCKED_TABLES` is sixteen of the seventeen —
  `shops`, `jobs` and `loans` joined it and `vault_items` alone is still
  refused. §2.3's authority needed no table-specific branch: `shops` is
  desktop-owned, so a mobile-origin shop op is refused; `jobs` and `loans` are
  create-only, so a mobile-origin edit or delete is refused and a desktop one
  applies; and a desktop payment reaches the phone as the two ops it always
  was, so `paid_cents` and its receipt arrive together. `paid_cents` /
  `repaid_cents` travel as ordinary update ops carrying the full new counter —
  F3's aggregate rule has nothing to fold while the phone may not write them,
  which is the create-only rule itself.
  **Trash restore authority BUILT 2026-11-13 (Stage 2, Session 2).**
  `restoreOpStatements` records a resurrection only where
  `restoreOpAllowed(table, origin)` — i.e. §2.3's `writeAllowed(table,
  "create", origin)` — allows it; `createTrashRepo` takes that `origin` as a
  parameter, and `data/app.ts` resolves it ONCE, at composition, from
  `isAndroidPlatform()`. No library guesses the origin. A refusal does not
  refuse the restore: the row returns locally either way and simply records
  nothing, so no batch can carry an op the peer would refuse. Today no Trash
  type is desktop-owned (Notes, Tasks and both Shopping tables are two-way) and
  the phone has no Trash screen at all, so the guard is inert — it is the rule,
  not a behaviour, that is pinned.
  Tests: 3 new TS in `lib/sync/recording.test.ts` (wallet and both category
  creates plus a rename; an expense entry's create/update/delete with uid-named
  parents; the §2.2 boundary), 5 new engine tests over two real SQLite stores
  (a phone entry landing with both parents resolved, desktop wallet/category
  reaching the phone, a refused mobile wallet create, a refused mobile entry
  edit beside the desktop's applied one, and a duplicate-name create as a
  no-op) with the old Stage 2 refusal case now aimed at `vault_items`, and 1
  new session test (a phone entry crosses while a Vault-shaped op stays in its
  outbox) beside the rewritten Stage 3 case. Session 2 adds 5 TS in
  `lib/sync/recording.test.ts` (a job create naming its shop by uid beside a
  shop's delete unlinking it; a job's update and delete with its tombstone; a
  payment writing `{paid_cents, status}` and booking its recorded receipt; a
  loan's create, edit, repayment and delete; a payable recording nothing while
  its expense entry does), 5 engine tests over two real SQLite stores (a
  phone's job landing with its shop resolved by uid and stamps agreeing,
  desktop shop → phone, a desktop payment reaching the phone with its receipt
  and both parents resolved, a refused mobile job edit, a phone loan, and a
  desktop shop reaching the phone beside a refused mobile shop op), 1 session test
  (a phone's job crosses while a Vault-shaped op stays home), and 1 Trash test
  (`lib/sync/conflictTrash.test.ts`: a restore from either origin records one
  `create` and restores the uid either way, with the refusal rule pinned on
  `restoreOpAllowed` for the tables Trash cannot hold). The fold's closure adds
  2 engine tests over two real SQLite stores: a desktop Food and its entry
  folding onto the phone's Food (one row, the phone's `id` kept, the entry's
  `category_uid` and `wallet_uid` both resolved) and a fold that keeps a newer
  local value while moving the row's stamp to the new key. That case replaces
  the old "same-name create is a no-op" test, which recorded the gap. Suite:
  1123 TS, 308 Rust, 0 skipped.
  **STAGE 2 EXIT:** the three sessions are recorded above; every §2.1 table
  records, every §2.2 table does not, sixteen of the seventeen synced tables
  move through the one gate, and §2.3's authority is enforced by the protocol
  alone — the phone cannot write what the desktop owns, and a restore records
  only what this device could have written.
- [x] Stage 3: Vault one-way, generation-aware (never mix generations)
  **BUILT 2026-11-14 (Stage 3).** The vault's password **generation** is its
  own counter, stored beside the verifier: `settings.vault_generation`, written
  as `1` by `setupVault` and bumped once inside `changePassword`'s existing
  batch. Deliberately NOT §10's `sync_state.data_generation` — a different
  counter on a different line, and the code and comments keep the two names
  apart. **The metadata carriage:** every desktop vault op — `addItem`,
  `updateItem`, `deleteItem`, and one update per re-sealed item for a password
  change — carries the row's STORED fields (ciphertext, salt and IV exactly as
  written, never decrypted) plus two envelope keys, `vault_generation` and
  `vault_verifier`, BESIDE them and never among them. The snapshot reader
  (`pairing_snapshot.rs`) and its TS mirror in the upload reader
  (`readLocalRows`) emit the same pair on vault rows. The receiving side writes
  them into its OWN settings inside the batch that applies the items — the
  verifier, the generation, and the setup marker derived from the verifier — so
  `vault.ts`'s unlock path works unchanged and `isSetUp()` stops claiming "no
  vault" over a vault it holds. §2.2 stands: the `settings` table never
  crosses, and the marker is derived on receipt, not carried.
  **The wipe rule.** `vault_items` joined `UNLOCKED_TABLES` — all seventeen
  tables now move — in the one table-specific branch the spec orders. The
  batch's first op of a NEWER generation empties `vault_items` and its stamps
  as statements of that same batch, then adopts the incoming set whole; an
  OLDER generation is a re-delivered op that writes nothing and none of its
  metadata, so F3's mixed vault cannot be produced. Equal generations compare
  as aggregates (§4.4): the row's stamp decides the whole row, the winner's
  complete triple lands or none of it does, and vault conflicts archive nothing
  (§13.2's set is still Notes/Tasks/Shopping). A delete is a tombstone. The
  snapshot apply is wholesale: a snapshot's vault section deletes the phone's
  items and stamps first, in the same transaction, then inserts the set under
  its generation — while a snapshot carrying no vault rows leaves this device's
  vault alone (§9.1: nothing there is the desktop's to delete).
  **The phone still never writes the vault.** `createVaultRepo` takes the
  installation's origin (`data/app.ts` resolves it once): it records nothing on
  `mobile` and spends no Lamport step, and `writeAllowed` still refuses a
  mobile-origin vault op at the engine — now with the table actually moving, so
  that refusal is what keeps the vault one-way (§2.3). The phone's vault stays
  **lookup/copy-only**: the mobile UI gains no vault writes in this stage.
  Tests: 5 TS in `lib/vault.test.ts` (generation 1 and its verifier at setup; a
  change bumps exactly once and its op set covers every item at the new
  generation; a create's payload is the stored triple, compared as bytes, with
  no plaintext anywhere; an edit and a delete record the whole row and its
  tombstone; a mobile-origin repo records nothing at all), 5 in the new
  `lib/sync/vaultSync.test.ts` over two real stores with the real `vault.ts` on
  both sides (a desktop item reaches the phone and the PHONE unlocks and reads
  it with the vault password; a password change rotates the phone's copy — the
  new password opens it and the old one does not; a replayed old-generation op
  resurrects and mixes nothing, the F3 scenario as a test; a mobile-origin
  vault op is refused; an adopted snapshot leaves a working vault of the
  snapshot's generation), and 2 Rust snapshot tests (a vault row carries its
  generation and verifier beside its fields; no generation row reads as 0 with
  a null verifier). Suite: 1133 TS, 310 Rust, 0 skipped.
  **STAGE 3 EXIT:** every §2.1 table moves through the one gate; the generation
  lives in `settings.vault_generation` and travels as an envelope key; a new
  generation replaces and an old one writes nothing; vault rows are
  aggregate-atomic and archive no conflict copies.
- [x] Backup payload rules: device-local state excluded; restore bumps
  generation and forces re-pair — **written 2026-11-14** (§10.3). The app PIN
  is named once, in `src/lib/backup.ts`: `DEVICE_LOCAL_SETTING_KEYS` lists the
  eight device-local keys (`pin_hash`, `security_question`,
  `security_answer_hash`, `last_backup_at`, `biometric_unlock`,
  `sync_endpoints`, `paired_phone_reachable`, `water_reminder_last_slot`) and
  `DEVICE_LOCAL_SETTING_PREFIXES` adds `pairing_counter.` and
  `gallery.pendingPhotoFile.`. The export drops them; the import skips them on
  BOTH sides of the replacement, because the `settings` DELETE excludes every
  key and prefix on those lists: a restore keeps this device's PIN instead of
  destroying the lock, and an older archive that still carries a PIN cannot
  write one back. Everything else in `settings` travels (theme, locale, and the
  vault's `vault_verifier` / `vault_generation`, §12.3).
  `BACKUP_FORMAT_VERSION` is 5 — it moved with v15's `water_logs`, and an old
  archive still imports, filtered. RESTORE
  DISCIPLINE (§10.1), statements of `applyBackup`'s own batch and so atomic
  with the rows: `data_generation` + 1, `re_pair_required` set, both peer
  cursors zeroed, and the old line's outbox, delivery rows, tombstone acks,
  tombstones and row stamps dropped (`restoreStatements` in
  `src/lib/sync/store.ts`, the reset path's list extended because an import
  batch runs with foreign keys OFF, where the cascade from outbox/tombstone to
  its acks does not fire). Peers stay pinned and the device id is untouched:
  §10.5's re-pair is the phone's move, not ours. Tests: the export omits the
  three, an import that carries them leaves this device's PIN, a payload names
  no `sync_*` table, one restore bumps by exactly 1 and a second bumps again.
- [x] Desktop-only rows provably never leave desktop (leak tests) — **written
  2026-11-14** (§2.2). One poison row in every table both §2.2 lists name —
  `DESKTOP_ONLY_TABLES` (`expense_limits`, `recurring_payments`, `payables`,
  `settings`, `links`, `trash_items`, `photos`, `photo_refs`, `notes_fts`) and
  `EXCLUDED_MODULE_TABLES` (`contacts`, `contact_channels`, `contact_tags`,
  `journal_entries`, `memories`) — planted in the real baseline schema on BOTH
  stores, with a side marker so a row that crossed cannot be mistaken for the
  receiver's own plant. Carriers checked: the served snapshot
  (`src-tauri/src/pairing_snapshot.rs::no_desktop_only_row_reaches_a_batch`,
  every frame serialized, not just the first), the upload read
  (`readLocalRows`), a full sync session in both directions (the push's ops and
  the pull's), and the backup payload's §10.3 half (no `sync_*` table, no app
  PIN — a desktop-only module is still the user's own data on their own disk).
  Every sweep carries a positive control — a note that must travel, and a vault
  row that must carry `vault_generation` / `vault_verifier` — so a carrier that
  sent nothing cannot pass, and the sanctioned envelope keys are asserted
  present rather than merely tolerated. `src/lib/sync/leak.test.ts` opens
  `openBaselineStore()` (the real `BASELINE_SQL`), because the Stage 1 fixture
  cannot hold a `contacts` or `journal_entries` row at all.

**PHASE C EXIT GATE — PASS, 2026-11-14.** Every criterion, with the suite that
proves it, on the gate commit's `npm run verify` (**1146 TypeScript tests, 313
Rust tests, 0 skipped**):

- *Two populated devices converge* — `src/lib/sync/syncSession.test.ts` (“a
  phone note and a desktop task cross in one session and both stores converge”);
  `src/lib/sync/bootstrap.test.ts` (“first pairing between two populated devices
  keeps every row on both sides”); `src/lib/sync/engine.test.ts` (both “Work”
  swap tests); `src/lib/sync/leak.test.ts` (“a sync session carries the two-way
  rows in both directions and no §2.2 row”).
- *Retries idempotent* — `harness.test.ts` (“duplicate-delivery: the batch
  crosses three times and stays three deliveries”); `syncSession.test.ts` (“a
  second session with no new writes moves no operations and no cursors”, and the
  idempotent acknowledgement at its end); `store.test.ts` (“applying the same
  snapshot twice is a no-op, tombstone included”).
- *Interrupted apply/reset/restore cannot lose acknowledged writes* —
  `syncSession.test.ts` (“an interrupted pull resumes from cursor_in and
  converges without duplicating”); `harness.test.ts` (“mid-apply-kill: nothing
  commits, then the retry delivers all four”, plus the no-loss oracle);
  `store.test.ts` (“an outbox row and its mutation commit or roll back together”,
  “the cursor moves only inside the transaction that applied its effects”, “acks
  prune a row only when every live peer has acknowledged it”);
  `src/lib/backup.test.ts` (the restore discipline below).
- *Tombstones propagate* — `engine.test.ts` (“a record, delete and restore round
  trip reaches the other device”, “an edit that outranks a remote delete does not
  resurrect a half-row”); `store.test.ts` (“a deleted row leaves a tombstone, and
  a cascaded child gets its own”, “tombstones are collected only when every live
  peer acked”); `harness.test.ts` (“cascaded-child-delete: the child tombstone is
  in the same batch”).
- *Counters reconcile* — `syncSession.test.ts` (“counters reconcile over a full
  cycle both ways, a Vault rotation included”), the one proof the gate had to
  add: both stores populated first (so the counters start apart), one session
  carrying the phone's rows, the desktop's rows and a password rotation, then
  each side's `cursor_in` equals the other's `last_seq`, both outboxes are pruned
  to empty with no delivery row left behind, and each `cursor_out` is the peer's
  acknowledgement of this device's own rows — not the peer's position.
- *Vault generations never mix* — `src/lib/sync/vaultSync.test.ts` (all five,
  including “an old-generation op replayed after a rotation resurrects nothing
  (F3)”); `pairing_snapshot.rs` (“a vault row carries its generation and
  verifier”); and the counters test's fresh-peer half: a phone pulling ACROSS a
  rotation receives the create and the re-sealed update in the same batch and
  must open with the new password and refuse the old. That half found a real
  defect — the batch's §12.3 metadata was written once per batch, so the FIRST
  generation's verifier stayed beside items sealed for the second (a vault that
  opens with neither password). Fixed in the same commit: the metadata is
  written once per generation, so the newest one wins (§12.3 decision 2).
- *Revoked peers rejected* — `pairing.test.ts` (“a revoked peer is refused before
  any effect, before anything else is checked”); `harness.test.ts`
  (“revoked-peer: the refusal is a wall, and the write stays owed”); the Rust
  listener's admission tests (`pairing_listener.rs`), and the route's own
  snapshot tests, which go through the same `admit` path.
- *Backup/restore + migration fixtures pass* — `src/lib/backup.test.ts` (the v9
  Trash fixture imported into the shipped schema and exported again unchanged,
  the §10.3 device-local exclusions, the restore's own statements);
  `src-tauri/src/db.rs` (populated v7→v8, v9→v10 and v10→v11 fixtures, and the
  baseline-agreement tests for each migrated table); `store.test.ts` and
  `rowStamps.test.ts` read the shipped DDL rather than a copy of it.

No criterion is left without a proving suite.

**The fold ruling (exit gate, 2026-11-14).** A create whose natural key is held
under another uid still folds (§8.4), but which uid survives is now decided, not
merely “the incoming one”: the §4 winner's. The create's stamp is compared with
the local row's `sync_row_stamps` stamp, and only an incoming win re-keys the
local row; a local win treats the create as already held and the local uid
stands. Two devices that each created the same folder offline compared the same
two stamps and therefore keep the SAME uid — before this they folded toward
each other and stayed divergent, swapped. The losing uid is kept as an alias in
`sync_uid_aliases` (schema **v11**), device-local like the rest of the sync
storage: never in a backup payload, cleared by a restore with the stamps and
tombstones, and consulted wherever an apply resolves a uid — the op's entity, a
payload's parent uid, and a tombstone's target. Aliases never travel: a device
re-keys its own rows at fold time, so its reads, snapshots and uploads name the
winner already.

Two things the ruling corrected in the record rather than the code: the Stage 2
test “a fold re-keys the row but never overwrites a newer local value” was NOT
the incoming-wins case the exit-gate prompt claimed — its local stamp is counter
9 against the desktop create's counter 1, so under the ruling that fold does not
re-key at all, and the test was rewritten to say so (“a fold with the local stamp
winning keeps the local uid and the local value”). The Stage 2 seed-fold test
asserted the old unconditional re-key for the same reason and was rewritten
(“a same-name create leaves the winning row's uid alone, and its child still
resolves”), with the child now proving the in-batch alias instead.

**Still open, and not part of this gate:** two things named here have since
closed — the signed release APK was built and checked (2026-11-15,
2026-11-18) and §13.1's reminder-owner decision is settled in
`SETTLED_DECISIONS`. What remains is the upload's own WAVE 3 wording and the
two-device run of the fold — this gate proves the engine's determinism in
tests, not on hardware.

---

## UI phases 1–5 — native look (built 2026-12-19)

Follow-up to Phase C: the phone UI now reads as a native Android app in the
same WebView, with no Kotlin rewrite. Commits `5b53f90`, `fcf1dc4`, `b11639f`,
`e974269`; each phase kept `npm run verify` green. Full detail is in
`docs/ANDROID_DESIGN.md` §6.1.

- [x] **Phase 1 — native shell.** Splash and window theme on the dark base,
  `viewport-fit=cover`, and `SystemBars.kt` + `system_bars_set_dark` +
  `themeChrome.ts` for bar icon contrast and `theme-color`.
- [x] **Phase 2 — shared phone layout template.** `mobile/ui.tsx` pieces, large
  left app bar, FAB on list screens only, Dashboard rework, phone `Dialog`
  bottom sheets (`sheet` prop), search bar with filter sheet, Notes segmented
  control and skeletons.
- [x] **Phase 3 — every screen on the template.** `MobileScreen` everywhere,
  real section headings, Notes/Tasks duplicate create buttons removed (the FAB
  creates), task row tap opens the editor sheet with Delete inside.
- [x] **Phase 4 — feedback and motion.** Press states, sheet slide-up, FAB icon
  turn, skeleton pulse; all off under reduced motion.
- [x] **Phase 5 — CSS cleanup.** Merged overrides in `mobile.css`, kicker style
  removed, token/`rem` values only, new keys in both catalogues.
- [x] **Settings saves on tap.** PIN change is an inline card with one button
  (no sheet, no Cancel).
- [ ] **Device check.** Release APK built and installed on the Redmi `4c61bf7a`
  on 2026-12-19; commit `29956ad` reworded the `--` in the resource comments
  that stopped the build at resource packaging. Seen on the device via UI
  hierarchy dumps, logcat and screenshots (the status and navigation bars show;
  `FLAG_SECURE` makes the app area black): cold start reaches `MainActivity` and
  the WebView; `More tools`, `Search filters` and the Budget `Manage wallets
  and categories` `Dialog` open as bottom sheets near the bottom of the screen
  with a scrim, and the scrim closes the dialog; switching Settings →
  Appearance between Dark and Light changes the bar icons (light in Dark, dark
  in Light) with no crash, and Dark is restored. The installed APK has
  `window_background` `#FF110D1B` and the v31 splash theme. **Checked in the
  WebView debug build on the x86_64 emulator at 412×915 CSS px** (DevTools
  protocol): the FAB, the Change PIN button and a More sheet item dip to
  `scale(0.98)` on press and the tab icon darkens; both sheet types run
  `mobile-sheet-up` 0.2 s from `translateY(24px)`/opacity 0; Notes loading rows
  run `mobile-skeleton-pulse` 1.4 s infinite; reduced motion removes all of
  these; the inline Change PIN card has five fields, one button, no Cancel and
  no sheet, shows “Current PIN is wrong.” on a bad current PIN, and clears the
  error on typing. **Not viewed:** splash pixels (masked by `FLAG_SECURE`).

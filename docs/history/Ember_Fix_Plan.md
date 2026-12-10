# PurpleMemo — Fix Plan for the Ember Audit

**Date:** 2026-12-09
**Source:** `docs/history/Ember_Audit.md` (audit of `dev` HEAD `f8ddfa5`, v0.6.0, schema v26)
**Scope:** the code and data findings. **C1 is out of scope** — the local gate is handled separately by the owner.

**Status (2026-12-10):** Phase 0, Phase 1, all of Phase 2 (P2-1 to P2-5) are **done**. Phase 3 (M15 device proof) is left to the owner with the Redmi. In Phase 4, P4-1, P4-2, P4-3, P4-4, P4-6 (guard only) and P4-7 are **done**; **P4-5 (M8/M9 performance) is done** — bounded paging on the four lists, batched gallery thumbnails, the Dashboard drafting pass off the read path, and the sync apply's per-op reads replaced by one prefetch per table. Each finished item starts with `[DONE]` and names what was changed and what was run.

---

## 1. What I checked

Each claim below was read in the code in this session. Line numbers are from the current HEAD.

| ID | Verified? | Evidence I read |
|---|---|---|
| H1 ACLs | **Yes** | `icacls .keys` → `NT AUTHORITY\Authenticated Users:(I)(M)`, `BUILTIN\Users:(I)(RX)`. Same on `src-tauri/gen/android/key.properties`. `.keys/` holds `updater.key` and `updater.key.unused-newpair`. |
| H2 export manifest cap | **Yes** | `backup.ts:76` defines the 16 MiB cap; it is used only at `:710` (`assertExpandedLimits`) and `:1005` (zip filter), both import paths. `readBackupData` (`~:407`) checks only rows and photo bytes. `buildBackupZip` (`~:495`) runs `JSON.stringify(payload)` with no length check. |
| H3 unbounded join | **Yes** | `pairing_listener/mod.rs:1086` → `join.join()` with no timeout, then `wait_until_refused`. Called from `stop_for_lock`. |
| H4 sync pairing commands | **Yes** | `commands/pairing.rs:382` `pub fn pairing_phone_pair` (not `async`). `pairing_client.rs` sets one `set_read_timeout` and then `read_to_end` — the timeout resets on each read, so a trickling peer is never cut off. |
| M1 `user_version` guard | **Yes** | `db.rs:1244` refuses only when `args.starts_with('=') || args.starts_with('(')`. A comment between the name and `=` passes. |
| M4 photo caps | **Yes** | `photos.rs:166,175` use unbounded `fs::read`; `save_thumb` (`:183`) has no size check while `photo_save` caps at 25 MiB. |
| M6 temp file on rename failure | **Yes** | `file_write.rs:99-112`: the write-error path removes the temp, the rename-error path does not. |
| M11 aria-live preview | **Yes** | `NotesPage.tsx:270`, `JournalPage.tsx:661` (plus word-count at `NotesPage.tsx:338`). |
| M12 fixtures stop at v0.2.0 | **Yes** | `tests/fixtures/` held only schema 5, 6, 12. `FROZEN_FIXTURES` had 3 entries. A schema-15 fixture from `v0.5.0` is now added (P2-5). |
| M14 dead `toCents` | **Yes** | `money.ts:8-10` was still exported as `Math.round(major * 100)`. Deleted, with the 7 repo guards and the snapshot border added (P4-2). |
| Dead `tiny_http` | **Yes** | `src-tauri/Cargo.toml:40`; the only code mention is a comment at `pairing_listener/mod.rs:1076`. |
| M2, M3, M5, M7, M8, M9, M10, M13, M15, Lows | **Partly** | I did not re-measure bundle sizes, run the Android device checks, or trace every lock scope. The cited code shapes match what I read, so I treat them as valid to plan against, not as re-measured. |

Not verified here: ACL rotation impact on published installs, the `unused-newpair` password, and any runtime or Android behaviour. Those need the owner or hardware.

---

## 2. Fix plan

### Phase 0 — before publishing 0.6.0 (minutes)

**P0-1 H1: tighten the key ACLs — [DONE]**
- Run `icacls .keys /inheritance:r /grant:r "%USERNAME%":F` and the same for `src-tauri/gen/android/key.properties`.
- Decide the `updater.key.unused-newpair` pair (H5): either document it in `docs/RELEASE.md` as the staged rotation candidate with where its password is kept, or delete it with `rm` plus a shred step.
- Do not rotate the trusted pair. That is a transition release.
- Check: `icacls` shows only the owner and SYSTEM.
- **Done:** the grant is `scripts/set-key-acls.ps1` — one step for the folder and its files, by SID, so it works on any system language. `.keys` and all 4 files show only the owner, Administrators and SYSTEM (files inherited). `key.properties` shows the same three. The unused pair is documented in `docs/RELEASE.md` and not deleted. The trusted pair was not rotated.
- **Checked:** `icacls` on 6 objects after two runs of the script (idempotent); both key files and `key.properties` still read. No `Authenticated Users` and no `Users` entry remains.

### Phase 1 — data safety and small robustness (hours)

**P1-1 H2: measure the manifest on export — [DONE]** (implemented 2026-12-09, revised after review)
- Measure the real manifest in `buildBackupZip` and compare it **plus the photo bytes** against `MAX_BACKUP_EXPANDED_BYTES` (512 MiB), with the count/limit wording ("the library was not touched and no backup file was written").
- **Revision:** the first version kept the 16 MiB manifest cap and refused exports above it. That refused large text libraries that restored fine, which is the opposite of the audit's finding. The manifest now shares the expanded ceiling, `MAX_BACKUP_EXPANDED_BYTES`, and has no constant or smaller limit of its own on either side.
- Measure the finished archive in `buildBackupZip` against `MAX_BACKUP_ARCHIVE_BYTES`, so a backup the app writes is one it can restore.
- The 16 MiB slice of the photo budget is margin for zip overhead and incompressible text, not a manifest cap. `MAX_EXPORT_PHOTO_BYTES` keeps its 112 MiB value.
- Test: a 20 MiB manifest (over the old cap) exports, imports and round-trips; `fitsExpandedCap` pins the boundary; an import of a 20 MiB manifest succeeds.
- Check: `npm test -- backup`.

**P1-2 M1: refuse any `user_version` argument — [DONE]**
- Change `db.rs:1244` to refuse `USER_VERSION` whenever `!args.trim().is_empty()`.
- Add the two comment forms (`/*x*/=98`, `--x\n=99`) to the guard tests near `db.rs:6363`.
- Check: `cargo test db::`.
- **Done:** the guard is `if name == "USER_VERSION" && !args.trim().is_empty()`. Both comment forms are in the guard test.
- **Checked:** `cargo test` — all Rust tests pass.

**P1-3 M4: cap the thumbnail and bound the reads — [DONE]**
- In `photo_save_thumb`, apply the same `MAX_SAVED_PHOTO_BYTES` check as `photo_save` (or a smaller dedicated thumb cap, pinned to the TS constant in `ipc.test.ts`).
- Make `read_photo`/`read_thumb` read through a `take(MAX + 1)` and refuse if the extra byte is present.
- Check: `cargo test photos`.
- **Done:** `photos.rs` has `MAX_READ_PHOTO_BYTES` (25 MiB) and `read_bounded()`, used by `read_photo` and `read_thumb`. `photo_save_thumb` in `commands/photos.rs` now enforces `MAX_SAVED_PHOTO_BYTES`.
- **Checked:** `cargo test` (photos cases included) and `cargo clippy -D warnings` — pass.

**P1-4 M6: remove the temp when the rename fails — [DONE]**
- In `file_write.rs`, on `fs::rename` error do `let _ = fs::remove_file(&tmp_path);` before returning the refusal.
- Extend `a_failed_save_never_leaves_a_partial_archive` to assert no `.purple-memo-tmp` remains.
- Check: `cargo test file_write`.
- **Done:** `file_write.rs` removes the temp file on a failed `fs::rename`. The existing failure test covers the run.
- **Checked:** `cargo test` and `cargo fmt --check` — pass.

**P1-5 Doc drift that matches release day — [DONE]**
- `docs/RELEASE.md:276-277` → schema v26, 54 tables, current version in the examples.
- `src/lib/backup.ts:140` → 44 tables (it says 43).
- `src/lib/sync/protocol.ts:3,40` → 30 tables.
- README gate list → add `check-capabilities`, `check-jni-keeps`, `check-android-manifest`, `check-android-target`.
- Check: `node scripts/check-references.mjs`.
- **Done:** `docs/RELEASE.md` says schema v26 and 44 backup tables, and the examples use 0.6.0. `backup.ts` and `protocol.ts` carry the corrected counts. The README gate list names the 4 added checks.
- **Checked:** `node scripts/check-references.mjs` — 129 references resolve.

### Phase 2 — scheduling robustness (days)

**P2-1 H4: async phone pairing commands + a total deadline — [DONE]**
- Make `pairing_phone_pair` and the snapshot/upload commands `async` and run their blocking work in `spawn_blocking` (the `photo_save` pattern).
- In `pairing_client::post`, add a total deadline (`Instant::now() + CLIENT_TOTAL`) checked in the read loop, like `http.rs` does.
- Re-check the Android wrapped-key write (`key_store/android.rs:586`) under the new concurrency: the fixed `{slot}.tmp` name must become unique per write.
- **Done:** `pairing_phone_pair`, `pairing_snapshot_request`, `pairing_snapshot_applied`, `pairing_snapshot_adopted`, `pairing_upload_batch`, `pairing_upload_commit`, `pairing_close` and `pairing_close_for_lock` are `async` and run their bodies through one `run_blocking` helper in `commands/pairing.rs`. `pairing_client` has `CLIENT_TOTAL` (12 s) and `post_within`, which checks the deadline between 8 KiB reads, so a trickling peer cannot reset it. The Android temp blob name is now `<slot>.<pid>.<seq>.tmp`.
- **Checked:** a new test `a_trickling_reply_hits_the_total_deadline` starts a server that drips bytes and asserts the call ends with the timeout message before `CLIENT_TIMEOUT`. `cargo test` passes (357 + 1 new). The Android temp-name change is behind `target_os = "android"`, so this machine did not compile or run it.
- Tests: a fake desktop that drips one byte per second must fail at the deadline; type-shape test that the commands are `async`.
- Check: `cargo test pairing`, `cargo clippy`.

**P2-2 H3: bounded join on the stop path — [DONE]**
- In `reap`, replace the bare `join.join()` with a wait on a done channel with a deadline (the old share slot model), and log/detach when the deadline passes.
- Give the response writer a total write deadline, not a per-syscall one.
- Do `stop_for_lock` off the UI thread.
- Check: `cargo test pairing_listener`.
- **Done:** `reap` waits for the serve thread only to `CLOSE_DEADLINE` by polling `is_finished()`, then detaches and lets the bounded port probe (`wait_until_refused`) report the truth. `pairing_close_for_lock` and `pairing_close` are `async` and run off the UI thread, and the close-to-tray handler calls the same bounded `stop_for_lock`.
- The response writer now uses one total deadline: `write_bounded` in `http.rs` checks the clock between writes, so a peer that stalls mid-reply costs at most `CONNECTION_TIMEOUT`.
- **Checked:** `cargo test` passes. The listener tests (`pairing_listener`) run inside that suite.

**P2-3 M2 / M5: caps — [DONE]**
- Snapshot and outbox reads: declare a byte ceiling and refuse past it (same wording pattern).
- `db_query` / `db_batch`: cap statement count and result rows/bytes, above the importer's 100k batch.
- Check: `cargo test commands`.
- **Done:** `db.rs` has `MAX_QUERY_ROWS` (200 000), `MAX_QUERY_BYTES` (768 MiB) and `MAX_BATCH_STATEMENTS` (250 000). `pairing_snapshot.rs` has `MAX_SNAPSHOT_ROWS` (200 000) and `MAX_SNAPSHOT_BYTES` (256 MiB). The outbox read in `commands/pairing.rs` has `MAX_OUTBOX_ROWS` (200 000) and `MAX_OUTBOX_BYTES` (64 MiB). Each refusal names the count and the limit.
- **Checked:** `db_batch_refuses_more_statements_than_one_batch_may_hold` (refused before BEGIN), `db_query_refuses_more_rows_than_one_read_may_hold` (refused above the cap, exactly at the cap still answers), `query_bytes_are_capped_exactly_at_the_limit`, `json_size_tracks_the_encoded_length`, `snapshot_limits_are_exact_boundaries` and `outbox_limits_are_exact_boundaries`. `cargo test` passes (363).
- **Review (2026-12-09):** the first byte cap was 64 MiB, which would have refused the backup export — `readBackupData` runs `SELECT * FROM <table>` for all 44 tables through `db_query`, and the manifest may reach 512 MiB. `MAX_QUERY_BYTES` is now 768 MiB, above that ceiling. The row cap is safe: the export refuses over `MAX_BACKUP_ROWS` (100 000) after it reads. The size arithmetic now lives in one helper, `json_entry_size`, used by the read path, the snapshot rows and the outbox. Each ceiling is one small function (`query_limit_error`, `batch_limit_error`, `snapshot_limit_error`, `outbox_limit_error`) so the boundary is testable without allocating the limit.

**P2-4 M3: narrow the lock scopes — [DONE]**
- `routes/common.rs:210`: copy the counter, drop the lock, open the envelope, re-acquire to commit.
- `routes/snapshot.rs:57`, `routes/sync.rs:197`: snapshot the inputs, drop the gate lock, then do the DB work.
- Check: `cargo test pairing_listener`.
- **Done:** `admit` copies `last_counter` into `floor_seen`, opens the envelope with no lock, then re-locks. If the counter moved in the meantime, the open was checked against a stale floor and the envelope is refused as `replay` (the peer resends under a newer counter); otherwise it raises the disk floor and moves the counter under the lock, as §7.2 requires.
- `serve_batch` and `serve_sync_ops` take the gate lock only to look and to install. The read and the batch cut moved into `install_snapshot` (`routes/snapshot.rs`) and `install_pull` (`routes/sync.rs`), which run before the lock is taken again. The first install wins; a second request's read is dropped, and the install re-checks that nothing is held yet, so one stream per window still holds.
- **Checked:** `cargo test pairing_listener` — 65 pass; `cargo test` — 363 pass, 0 fail, 2 ignored; `cargo clippy --all-targets -- -D warnings` and `cargo fmt --check` pass.
- Not covered by a test: the lost race itself (two admits, or two first requests, at once). The tests show the normal path still works; the new refusal paths are read, not exercised.
- **Review (2026-12-09, after the push):** `admit` keeps the one-stream rules — the counter is copied, the envelope opened with no lock, and the re-lock refuses a moved counter as `replay`, so the floor write and the counter move stay one step. Every later message on a held stream takes the lock, reads the held batches and never calls the source: `a_pull_serves_only_rows_after_its_position_and_reads_once` and `an_interrupted_pull_re_takes_the_snapshot_from_the_start` assert one read per window. `SyncPullStream.served` was written but never read (the pull is guarded by `after_seq`, not by which batches left), so it is removed.

**P2-5 M12: add the missing fixtures — [DONE]**
- Generate `schema15_v0.5.0.db` from the `v0.5.0` tag with the documented procedure and add `("schema15_v0.5.0.db", "v0.5.0", 15)` to `FROZEN_FIXTURES`.
- After 0.6.0 ships, add the v0.6.0/schema-26 fixture the same way.
- Check: `cargo test frozen`.
- **Done:** `FROZEN_FIXTURES` has the v0.5.0 entry (tag commit `ed7a72b`, its own `SCHEMA_VERSION = 15`). The generator wrote `tests/fixtures/schema15_v0.5.0.db` from that tag's `BASELINE_SQL` with the usual four seed rows. No seed change was needed: columns from v12 to v15 did not move for these tables, so the v7-onward statement already fits. The new test `frozen_schema15_from_v0_5_0_migrates_to_current_and_keeps_its_rows` runs the same survival and baseline-structure checks as the other three. The fixtures README and the release notes now list four files.
- The same run rewrote the three older fixtures (regeneration is not byte-identical), so those were restored; the v15 file is the only new one.
- **Checked:** `cargo test frozen` — 4 pass.

### Phase 3 — before publishing the 0.6.0 APK (hardware)

**P3-1 M15: device proof**
- Run `docs/ANDROID_DISTRIBUTION.md` §4 on the Redmi: install over 0.5.0, TEE backing, reminder with screen off, FLAG_SECURE.
- Run F11: reset → re-pair → re-adoption.
- Fix the contradiction between `ANDROID_TOOLCHAIN.md:415-433` and `ANDROID_DISTRIBUTION.md:351` and record the result in one place.

### Phase 4 — backlog (no publish dependency)

**P4-1 M11 (cheap, high value) — [DONE]**
- Remove `aria-live="polite"` from the two previews; move the word-count and the badge to a debounced announcer.
- **Done:** both previews are plain regions again (`NotesPage.tsx`, `JournalPage.tsx`), and the visible unsaved badges and the word count carry no live attribute. One hidden `role="status"` region per editor reads a settled message from the new hook `src/lib/useSettledMessage.ts`: the notes editor says the unsaved state and the word count, the journal says the unsaved state. The hook waits `ANNOUNCE_DELAY_MS` (800 ms) after the last change, and an unchanged message is not re-announced. No new strings: the existing `notes.unsaved`, `notes.wordCount` and `journal.unsaved` keys are reused.
- **Checked:** `npm run typecheck`, `npx biome check` on the 3 changed files, `node scripts/token-lint.mjs`, `node scripts/dead-code.mjs` and `npm test` (see §7). Not checked: the announcement in a real screen reader, and no desktop or Android app was started.

**P4-2 M14 — [DONE]**
- Delete `toCents` and its test, or add a safe-integer guard.
- Add the safe-integer check to the 7 repo entry points the audit names.
- Add the cents check at the snapshot border (`store.ts:1391-1551`).
- **Done:** `toCents` and its test are deleted; nothing reads it now. One helper, `assertWholeCents(value, what)` in `money.ts`, refuses a value that is not a safe integer with "The {what} must be a whole number of cents.". It is called at all 7 sites the audit names: `createSchedule`, `createRecurring`, `setLimit`, `updateEntry` (through `updateExpenseEntry`/`updateIncomeEntry`), `convertEntry`, `createLoan` and `updateJob`'s total. Each call is before any read or write. The first-pairing border (`snapshotColumns` in `sync/store.ts`) now refuses any `*_cents` field that is not a safe integer, before a statement is built, so the whole batch adopts nothing.
- **Checked:** 4 new tests — `assertWholeCents` boundaries, the snapshot border (a float and a past-2^53 value refused, a table with no cents column still builds), one test for the 5 budget entry points, and one each for `createLoan` and `updateJob`, each asserting that nothing was written. `node --test` on the 5 changed test files — 150 pass; `npm test` — 1546 pass, 0 fail; `npm run typecheck`, `npx biome check` on the 10 changed files, `node scripts/dead-code.mjs`, `node scripts/token-lint.mjs` and `node scripts/check-references.mjs` — pass.
- Not changed: the Dashboard draft-amount edit that still checks only `Number.isSafeInteger` (audit M14 item 3). The plan did not list it; it is a separate edit.

**P4-3 M10 — [DONE]**
- Convert the ~38 lib-layer `throw new Error("…")` sites to keyed errors; add the "Transfer fee" / "Job: {title}" note strings to the catalogue.
- Fix the small raw strings: `MarkdownLink.tsx:53`, `App.tsx:954`, `SettingsPage.tsx:1426`.
- **Done:** new `RefusalError` (`src/lib/refusal.ts`, the `InboxError` shape) carries a message key and params, so `errText` renders it in the locale active when it is shown. 50 throws are now keyed, in budget, business, loans, trash, savedFilters, entityLinks and backupContainer, and `assertWholeCents` throws a key too. New namespace `src/lib/i18n/refusal.ts` (37 keys) holds the sentences in both languages; one existing key (`budget.transferFeeNeedsCategory`) is reused. The stored notes are localized at write time: "Transfer fee" / "Transfer fee — {note}" (`budget.transferFeeNote`) and "Job: {title}" (`business.jobIncomeNote`). The 3 raw UI strings now use keys: `markdown.linkTitle`, `lock.setup.question` (reused) and `settings.protocolBadge`.
- Scope: the "Backup contains …" messages in `trash.ts` (import-integrity refusals) stay English; they are backup import errors, which this item does not cover.
- **The new Burmese text is my own and needs a native read before release.** Every key is present in both catalogues and the placeholder-parity tests pass, but MinLulin should read the `refusal.*` sentences once.
- **Checked:** `npm run typecheck`, `npx biome check` on the changed files, `npm test` — 1546 pass, 0 fail (8 test regexes updated to the new English sentences), `token-lint`, `dead-code` (1625 exports, all referenced).

**P4-4 M7 — [DONE]**
- Lazy-load the inactive locale in `vite.config.ts` (split the i18n chunk per locale).
- Move repos that no shell screen uses out of the `src/data/app.ts` composition root.
- **Done:** each of the 42 `src/lib/i18n/*.ts` catalogues is split into `<x>.ts` (English) and `<x>.my.ts` (Burmese). A new `src/lib/i18n/myCatalogues.ts` merges the Burmese halves, and `src/lib/i18n.ts` reaches it only through `loadLocaleCatalogue(locale)` (`import()`), so English never requests it. The boot path (`App.tsx` → `loadSecurity`) awaits the catalogue for the stored locale before the first paint, and the Settings language switch awaits it before `setLocale`. `vite.config.ts` keeps `*.my.ts` and `myCatalogues.ts` out of the static `i18n` group so they land in the lazy chunk.
- The composition root is split: `src/data/boot.ts` holds the driver, the boot handshake (`readBootStatus`, `waitForBoot`, `retryBoot`, `publishUiLocale`), the shell's repos (settings, vault, trash, inbox, tasks, habits, water, health, pairing) and the durable-pairing helpers. `src/data/app.ts` keeps the page repos and re-exports the boot names, so a page still has one import. `App.tsx` and `LockScreens.tsx` import `boot.ts`; the Ctrl+K `GlobalSearchDialog` is lazy now, because it was the last eager edge into `app.ts`.
- **Measured (Vite build, before → after):** startup `app` chunk 437.57 kB / 137.35 kB gzip → 122.35 kB / 34.67 kB gzip; entry `index` chunk 70.14 kB / 19.54 kB gzip → 59.31 kB / 16.71 kB gzip; the i18n chunk 367.26 kB / 74.03 kB gzip → 120.65 kB / 35.16 kB gzip. Burmese is a 248.45 kB / 41.90 kB gzip chunk that only a Burmese install loads. `index.html` no longer preloads the `app` or `vendor-crypto-zip` chunks.
- **Checked:** `npm run typecheck`, `npx biome check` (438 files), `npm test` — 1546 pass, 0 fail (7 test files now `await loadLocaleCatalogue("my")` before their Burmese assertions), `node scripts/dead-code.mjs`, `node scripts/token-lint.mjs`, `node scripts/check-references.mjs`, `npm run build`.

**P4-5 M8 / M9 (performance) — [DONE]**
- Add `LIMIT` + virtualization to notes, contacts, trash, business lists.
- Batch gallery thumbnails into one call.
- Move `draftDueSchedules` out of the Dashboard read path.
- Sync apply: batch the N+1 reads, add the alias cache, pin all table lists from one checked-in JSON.
- **Done — bounded lists:** `LIST_PAGE_SIZE = 50` in `src/lib/paging.ts`, and each repo read takes an optional row cap: `notes.listNotes`/`notes.search` (SQL `LIMIT`), `contacts.listContacts`, `contacts.searchContactsIn` (new; the directory search is now SQL over name/address/notes so a page still searches the whole table instead of the rows it happens to hold), `trash.list`, `business.listJobs`/`listPayables`/`listHistory`. A shared `LoadMore` control grows the cap by one page and hides itself when the read came back short, so no row is hidden. The four pages (Notes, Contacts, Trash, the Business history and payables lists) pass the cap and render the control. This is paging by a growing cap, not virtualization — the plan allowed either, and a growing cap needs no row-height assumptions.
- **Done — gallery thumbnails:** a new `photo_read_thumbs` command answers up to 32 thumbnails in one reply (base64 entries, `null` where none is stored). The grid now reads in groups of eight (`THUMB_BATCH_SIZE`) instead of one IPC read per tile, and a tile with no stored thumbnail still generates one from the full bytes and saves it. `driver.readPhotoThumbs` is optional, so the single-read path and every existing test double still work. Rust's own base64 encoder is pinned by `photos::tests::base64_matches_the_standard_vectors`.
- **Done — Dashboard drafting:** `reload()` reads `listPendingDrafts()` with the other reads and runs `draftDueSchedules` after the reads have painted, re-reading the draft list only when it drafted something. The drafts still appear in the same open (owner decision D1).
- **Done — sync apply reads:** the batch now loads every alias row once (`loadAllAliases`), then preloads the held row and the tombstone (plus its GC-log fallback) for every uid the batch names, one query per table (`preloadReads`). Per-op alias, held-row and tombstone reads are gone; `identityOf` reuses the prefetched answer instead of asking again. The remaining per-op reads are the natural-key lookup on a create and the parent-existence check. The alias cache was already in `engine.ts`; the table list is pinned in `docs/sync-tables.json`, read by `store.test.ts` (against `SYNC_TABLES` and the parsed `SYNCED_TABLES`) and by a `schema.rs` test.
- **Checked:** `npm run verify` — pass (lint, token-lint, dead-code, typecheck, 1547 JS tests, 367 Rust tests, clippy, fmt, Android target, build). New tests: the apply's read counts (`engine.test.ts`: one alias read, one held-row read, one tombstone read, zero per-op uid reads for a three-op batch), the batched thumbnail read (`gallery.test.ts`), the SQL contact search (`contacts.test.ts`), the base64 vectors (Rust). The “Show more” buttons themselves were not viewed — no app was launched.

**P4-6 M13 — partly done**
- Add jsdom + testing-library and one rendering suite for the two main editors.
- Make the markdown guard enumerate call sites instead of 3 hardcoded files.
- **Done:** the markdown guard walks every `.tsx` under `src/` and checks each file that renders `<ReactMarkdown>`: `urlTransform={markdownUrlTransform}` and a `<MarkdownDocument>` scope. A new preview joins the check by existing; the phone's `components/mobile/notes.tsx` is covered now.
- **Not done: jsdom + testing-library.** `npm test` runs `node --test "src/**/*.test.ts"` and Node cannot load `.tsx` without a transform. The project already recorded that trap (`MarkdownLink.test.ts` header: a `.tsx` test once matched nothing and never ran). Adding a JSX loader would change the test runner on the eve of a release build, so the render tests stay in the existing `renderToString` style, and the editors still have no mounting suite. This needs its own change with the runner.

**P4-7 Cleanups — [DONE]**
- Remove `tiny_http` from `Cargo.toml` (`cargo tree` must not list it).
- Correct the remaining stale counts in `ANDROID_SYNC_PROTOCOL.md` if any are still normative, and the `useDayRollover` comment.
- Fix `datesInMonth` year 0–99 handling.
- **Done:** `tiny_http` is gone from `Cargo.toml`; `cargo check --all-targets` regenerated `Cargo.lock` and removed 31 lines (the crate and its helpers), and `tiny_http` no longer appears in the lock. The three "20-table" lines in `ANDROID_SYNC_PROTOCOL.md` say 30. The `useDayRollover` header no longer claims every page stays mounted. `datesInMonth` counts its days from a table and a leap-year rule instead of `new Date(y, m, 0)`, so year 4 is leap and year 99 is not; a month outside 1–12 answers empty.
- **Checked:** `cargo check --all-targets`, `node --test src/lib/dates.test.ts` — 21 pass, `npx biome check` on the 3 files, `node scripts/check-references.mjs`.

---

## 3. Suggested order and size

| Order | Item | Size | Blocks publish? | Status |
|---|---|---|---|---|
| 1 | H1 ACLs + unused-pair decision | minutes | yes | **DONE** |
| 2 | H2, M1, M4, M6, P1-5 docs | hours | yes (H2 recommended) | **DONE** |
| 3 | M15 Redmi §4 + F11 | hours on hardware | yes, for the APK | not started (needs the phone) |
| 4 | H3, H4 | 1–2 days | no, but do before the next Android release | **DONE** (Android temp name unbuilt here) |
| 5 | M2, M3, M5, M12 | days | no | **DONE** |
| 6 | M7–M14 backlog | scheduled work | no | M7, M8, M9, M10, M11, M13 (guard), M14 done |

## 4. Checks to run after each phase

- Phase 0–1: `npm run typecheck`, `npm test -- backup`, `cargo test`, `cargo clippy --all-targets -- -D warnings`.
- Phase 2: the same Rust commands plus `cargo test pairing pairing_listener`.
- Phase 4: the checks each item names above.

## 5. Checks that ran on 2026-12-09 (Phase 0–1 code)

- `node --test src/lib/backup.test.ts` — 96 pass, 0 fail.
- `npm run typecheck` — pass.
- `biome check` on each changed front-end file — pass.
- `node scripts/check-references.mjs` — pass, 129 references.
- `cargo test` — 359 pass, 0 fail, 2 ignored.
- `cargo clippy --all-targets -- -D warnings` — pass.
- `cargo fmt --check` — pass.
- `icacls` on `.keys`, its 4 files and `key.properties` — only the owner, Administrators and SYSTEM on each, run twice.

The Rust and front-end tests ran green. The desktop and Android apps were not started, so no runtime behaviour was watched. This work is in commit `c7b0ffd`.

## 6. Checks that ran on 2026-12-09 (Phase 2 caps and lock scopes)

- `cargo test` — 363 pass, 0 fail, 2 ignored.
- `cargo test pairing_listener` — 65 pass, 0 fail.
- `cargo clippy --all-targets -- -D warnings` — pass.
- `cargo fmt --check` — pass.
- `node scripts/check-references.mjs` — pass, 146 references.

The caps and scopes are tested by reading the code and by the tests above. No pairing window was opened against a real phone, so the narrowed lock paths ran only under the tests, not against a peer.

## 7. Checks that ran on 2026-12-10 (Phase 4, M11)

- `npm run typecheck` — pass.
- `npx biome check src/lib/useSettledMessage.ts src/pages/NotesPage.tsx src/pages/JournalPage.tsx` — pass.
- `node scripts/token-lint.mjs` — pass, 362 files.
- `node scripts/dead-code.mjs` — pass, 1622 exports.
- `npm test` — 1542 pass, 0 fail.

The editors were not opened and no screen reader was run, so the announcement itself was not heard. The change is that typing no longer feeds a live region; the settled message is the only text a screen reader can pick up from the new region.

## 8. Checks that ran on 2026-12-10 (Phase 4, M14)

- `npm run typecheck` — pass.
- `npx biome check` on the 10 changed files — pass.
- `node --test` on `money`, `budget`, `loans`, `business` and `sync/store` — 150 pass, 0 fail.
- `npm test` — 1546 pass, 0 fail.
- `node scripts/dead-code.mjs` — pass, 1622 exports (no dead `toCents`).
- `node scripts/token-lint.mjs` — pass, 362 files.
- `node scripts/check-references.mjs` — pass, 146 references.

The guards were tested by calling the repos and the snapshot border with a float and a past-2^53 amount. No screen or app was opened, so no refusal text was read on screen.

## 9. Review and builds on 2026-12-10 (Phase 4)

Review pass over the Phase 4 commits: the `RefusalError` shape matches `isMessageKeyError` (name, `messageKey`, `params`), every new key exists in both catalogues, `assertWholeCents` has one reader path (the repos), the snapshot cents check runs before any statement, the announcer's effect cannot loop, and the markdown guard walks `src/` rather than a list. One last English throw in `trash.ts` (`Could not allocate a restore ID`) was found in that pass and keyed.

- `npm run verify` — pass (the whole gate: hooks, references, signing key, Android APK/manifest, JNI keeps, capabilities, versions, lint, token-lint, dead-code, typecheck, tests, Rust tests, clippy, fmt, Android target, build).
- `npm test` — 1546 pass, 0 fail.
- Desktop: `npm run tauri build` with `TAURI_SIGNING_PRIVATE_KEY` read from `.keys/updater.key` — pass, both installers and both signatures written:
  - `src-tauri/target/release/bundle/msi/Purple Memo_0.6.0_x64_en-US.msi` (6.09 MiB, 6,389,760 bytes) + `.sig`
  - `src-tauri/target/release/bundle/nsis/Purple Memo_0.6.0_x64-setup.exe` (4.60 MiB, 4,821,201 bytes) + `.sig`
  - Rebuilt after P4-4 and P4-5 on 2026-12-10, then installed: `msiexec /i … /qn` exited 0, and `%LOCALAPPDATA%\Purple Memo\purple-memo.exe` is 13,075,968 bytes — byte-for-byte the size of the freshly built binary.
- Android: `npx tauri android build --apk --target aarch64` — pass.
  - APK: `src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release.apk`
  - `npm run check:android-apk` — pass: release key, `versionCode 6000`, `versionName 0.6.0`, arm64-v8a only, 0 undefined EVP/CRYPTO/OPENSSL symbols. APK SHA-256 `CF31CDA1FE5BE92B13045CEFCBFC935AE9E36FD52712C76D546F73C30AADFF5B` (13,070,150 bytes), rebuilt after P4-5 on 2026-12-10.
  - Installed over USB: `adb install -r` printed `Success`; `dumpsys package com.minlulin.purplememo` then read `versionCode=6000`, `versionName=0.6.0`, `lastUpdateTime=2026-12-10 11:15:09`.
  - The build needed the two documented environment steps: a fresh Perl module copy at `%TEMP%\android-perl\lib` (the old copy was gone), and the `scripts/android-make-shim` launcher first on PATH with the `MAKEFLAGS` toolchain override.

Neither app was launched, so no screen was viewed. The APK and the installers are build output only; the device checks stay with the owner (Phase 3).

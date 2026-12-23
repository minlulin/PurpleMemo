# Cutting a release — by hand

Purple Memo ships in-app updates through GitHub Releases. Verification and
artifact production are intentionally local: this project does not use hosted
CI or a GitHub Actions release workflow. The local gate (`npm run verify`)
must be green before a release is prepared.

The app polls:

```
https://github.com/minlulin/PurpleMemo/releases/latest/download/latest.json
```

`releases/latest` means the newest **published, non-draft, non-prerelease**
release — a draft or a pre-release is invisible to the updater.

## Supported platforms

Windows 10/11 (x64), for every published artifact. Linux and macOS build from
source as best-effort only: they are not release-tested and receive no signed
artifacts.

Since 0.3.0 a release also publishes the **Android APK** (`arm64-v8a`, Android
8.0 / API 26 and up). It is sideloaded and has no updater, so a new APK is a
manual reinstall over the old one — same signing key, higher `versionCode`;
`docs/ANDROID_DISTRIBUTION.md` §5 is the whole path.

## One-time setup

```bash
rustup component add clippy rustfmt
git config core.hooksPath .githooks       # the pre-push gate
```

The keypair is not part of this step: it already exists, and it is never
regenerated — see [Signing key custody](#signing-key-custody).

- The private key stays on this machine. `.keys/` is gitignored; it is never
  committed, never uploaded, and never put in a hosted secret store.
- The matching **public** key already sits in
  `src-tauri/tauri.conf.json` → `plugins.updater.pubkey`, key id
  `1F508CEF1FD1C297`. Every installed copy verifies updates against the pubkey
  compiled into its own binary, which is why that value is not replaceable while
  installs in the field exist.

## Signing key custody

The updater accepts an update if and only if it is signed by the key whose
public half is in `tauri.conf.json` → `plugins.updater.pubkey`, with
`requireSignedVersion: true` binding the signature to the version. That one file
is the project's entire update supply chain: whoever can sign with it can ship a
build that every install accepts and runs.

The position, decided by the owner on 2026-11-16:

- **The trusted keypair is passwordless, and that is the accepted state.** It is
  key id `1F508CEF1FD1C297`. (The comment line in `tauri.conf.json` prints
  `1F508CEF1FD5C297`; a minisign comment is untrusted metadata and that one
  carries a one-nibble typo — the key bytes are what every install verifies.) No
  property of the app depends on this key having a password, and the gate does
  not ask for one.
- **A password is not an available option on this pair.** The pinned Tauri
  signer has only `generate` and `sign`: it cannot re-encrypt an existing key.
  Adding a password therefore means a *new pair*, and a new pair cannot sign for
  installs in the field, whose binaries verify against the pubkey they were built
  with. The choice is this passwordless pair or broken updates; the owner chose
  this pair.
- **Custody is the protection.** The private half stays on the owner's PC, in
  `.keys/` (gitignored). It is never committed, never copied to another machine,
  never placed in a synced or shared folder, never attached to a support bundle
  or a chat, and never regenerated. Because the pair cannot be replaced without
  breaking every installed copy, custody is the whole of the protection rather
  than a first layer of it.
- **File-system permissions are part of custody.** The key files and
  `src-tauri/gen/android/key.properties` must grant only the owner,
  Administrators and SYSTEM. After cloning or restoring the machine, run the
  one step that covers the folder and every file in it:

  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/set-key-acls.ps1
  ```

  Then check it with `icacls .keys`, `icacls .keys\*` and
  `icacls src-tauri/gen/android/key.properties`: each must list exactly those
  three principals, with no `Authenticated Users` and no `Users` entry. They
  ship with inherited `Authenticated Users: Modify`, which lets any local
  account read or replace the trusted key (audit H1). The script grants by SID,
  so it works on a non-English Windows — a by-name grant produced an empty
  account entry in this audit's first attempt.
- **The second keypair is gone — deleted 2026-12-14 (audit H5 closed).**
  `.keys/updater.key.unused-newpair` and its `.pub` (key id `A5AB58F339F11F3…`)
  were removed, and the reason is the decision: that pair could not shorten a
  rotation. A build signed by any pair other than the pinned one is refused by
  every install in the field, so a rotation needs a transition release signed
  by the **trusted** pair first — and the new pair is generated at that point.
  A pair generated then is no worse than this one, and it arrives with a
  password the owner sets and records. Against that, it sat in the same folder
  as the trusted key, its password custody could not be verified, and it
  doubled the chance of signing a release with the wrong file on release day.
  Deleting a file on an SSD is not a guaranteed erase; what mattered here is
  that it is no longer in the folder or in anything this project copies.
  Rotation, if it is ever needed, is a transition-release project: generate the
  pair then, record it here, and keep its password with the custody notes.
- **The gate checks the property that matters.** `npm run check:signing-key`
  reads `plugins.updater.pubkey`, signs a throwaway file in a temp directory with
  an empty password, and **fails** when the key that signs is not that pair — or
  when `.keys/updater.key.pub` is present and names another key. A swapped or
  regenerated key at the release path would pass every other gate step and break
  only at install time, which is the failure this check exists for. It
  **reports** the password state — passwordless by decision, or refusing an empty
  password — and never blocks on it, and it skips cleanly where there is no key
  to check.

## Per release

1. **Dependency re-check**: confirm every pinned version is still the max
   stable one (`npm outdated`; `cargo info <crate>@<major>`). An npm Tauri
   package must not be a minor ahead of its Rust crate: the CLI's precheck
   refuses every build in that state, so move the two sides together or not at
   all — `check-versions` enforces that major.minor parity in `verify`.
2. **Green local gate** — run the complete check locally **after step 4 has produced the new APK**: before the fresh artefact exists, the release gate is red by design (missing or stale APK, and the version bump changes what it expects).

   ```bash
   npm run verify:release
   ```

   That is `npm run verify` with the release-only checks **required**: the
   gate's full chain (hook + signing-key + version + android checks, advisories,
   biome, token-lint, dead code, tsc, JS + Rust tests, clippy, fmt, build).
   `check-advisories` fails instead of skipping when `npm` or `cargo-audit` is
   missing. `check-android-apk` fails when the release APK is missing, and
   `check-android-target` fails when the Android toolchain is incomplete.
   A release must not be handed over from a machine that reported a green gate
   without auditing anything or without producing the Android artefact. Plain
   `npm run verify` keeps those skips, so a fresh clone can still push. Install
   the audit tool with `cargo install cargo-audit --locked`.

   Before it runs, read the accepted advisories it prints. Each entry names the
   crate, the version it was reviewed against, the reason and the condition that
   ends it — a release is the moment to confirm those conditions still hold. The
   list is `ACCEPTED` in `scripts/check-advisories.mjs`, and
   `docs/GATE_LIMITS.md` records what the rest of the gate does not cover.

3. **Bump the version in all three places** — they must agree:
   - `package.json` → `version`
   - `src-tauri/tauri.conf.json` → `version`
   - `src-tauri/Cargo.toml` → `[package] version`

   Tag the commit `v<version>` (the tag keeps the `v`; the manifest does not).
4. **Build and check the Android APK, then run the full gate** — the bump above
   makes `verify:release` red until this step is done, by design:
   `check-android-apk` requires the artefact in release mode and reads the
   generated `app/tauri.properties` as well as `package.json`
   (`docs/ANDROID_DISTRIBUTION.md` §3). Build it in the environment
   `docs/ANDROID_TOOLCHAIN.md` pins, which also regenerates that properties file:

   ```bash
   npx tauri android build --apk --target aarch64
   npm run check:android-apk
   ```

   Its output is the APK's hand-off record: the signer DN, the certificate
   SHA-256, `arm64-v8a only`, `versionCode`/`versionName`, the undefined
   EVP/CRYPTO/OPENSSL symbol count and the APK's own SHA-256. Keep that block
   beside `git rev-parse HEAD` and paste it into the release body — it is the
   only evidence that the file handed over is the file checked.

   The gate also compiles the Android target and pins the manifest's
   permissions (`docs/ANDROID_DISTRIBUTION.md` §3), so a break only the Android
   target can see fails here rather than after the artefact is built.

   Then run the full gate, tag the commit and push — the pre-push hook runs it
   once more.
5. **Export the signing key** (a `.env` file does not work here):

   ```bash
   export TAURI_SIGNING_PRIVATE_KEY="$(cat .keys/updater.key)"
   ```

   The variable holds the **key itself, not its path**. Tauri base64-decodes
   whatever is in it, so passing `.keys/updater.key` fails with
   `failed to decode base64 secret key: ... Invalid symbol 46` — 46 is the
   `.` of the path. PowerShell:

   ```powershell
   $env:TAURI_SIGNING_PRIVATE_KEY = (Get-Content .keys/updater.key -Raw).Trim()
   ```

   No password variable is set or typed: the trusted pair is passwordless by the
   owner's decision (see [Signing key custody](#signing-key-custody)), so there is
   no password to remember — or to lose — on release day. What protects this step
   is the gate's proof that `.keys/updater.key` is the pair the shipped pubkey
   names.

   Without the key the build still produces both installers, then fails at the
   end with `A public key has been found, but no private key` and writes **no
   `.sig` files** — so check for `bundle/nsis/*.exe.sig` before publishing.

6. **Build** (`bundle.createUpdaterArtifacts` is already `true`):

   ```bash
   npm run tauri build
   ```

   Outputs, on Windows — `<productName>` is `Purple Memo` as configured in
   `tauri.conf.json`, so read the real file names off disk rather than
   assuming them (`bundle.targets` is `all`, so both formats are built):

   ```
   src-tauri/target/release/bundle/nsis/<productName>_<version>_x64-setup.exe
   src-tauri/target/release/bundle/nsis/<productName>_<version>_x64-setup.exe.sig
   src-tauri/target/release/bundle/msi/<productName>_<version>_x64_en-US.msi
   src-tauri/target/release/bundle/msi/<productName>_<version>_x64_en-US.msi.sig
   ```

   `scripts/make-latest-json.mjs` derives the asset name from the file you
   pass to `--asset` and rewrites the spaces GitHub rewrites, so the manifest
   URL matches the asset that is actually stored (see the space gotcha below).

   `tauri build` does **not** write `latest.json` — upstream only generates it
   inside the GitHub Action this project does not use.
7. **Generate the manifest** (validates the version, the signature and the
   asset URL before anything is uploaded):

   ```bash
   node scripts/make-latest-json.mjs \
     --version <version> \
     --asset "src-tauri/target/release/bundle/nsis/Purple Memo_<version>_x64-setup.exe" \
     --notes-file RELEASE_NOTES.md
   ```

   It writes `latest.json` **next to the installer** it describes — inside
   `target/`, which git ignores — and prints the path. The manifest is a release
   artifact, not source (audit A7): it carries a signature and a timestamp, and
   the repo used to hold a tracked copy, which was a second manifest with the
   same name as the one clients fetch and no check that the two agreed.
   `.gitignore` now covers `/latest.json`, so an accidental `--out latest.json`
   cannot be committed either.

   The `Purple Memo` space is handled for you: GitHub stores it as a dot, and
   the script builds the URL from that stored name.

   Pick **one** installer format and stay with it: the `url` in the manifest
   and the uploaded asset must be the same file, and the `signature` must be
   the contents of *that* file's `.sig`.
8. **Record the checksums, and write them into the notes** — the Windows installer
   has an updater signature (`.sig`) for in-app updates, but no Microsoft code
   signature (Authenticode): Windows may show a SmartScreen warning. The APK is
   a bare file a person sideloads. For both files, the SHA-256 is the way a user
   can confirm the file they hold is the one that was built. Take all three
   values and paste them into `RELEASE_NOTES.md` → "Verify your download" before
   `gh release create` runs, so the release body carries them:

   ```bash
   sha256sum "src-tauri/target/release/bundle/nsis/Purple Memo_<version>_x64-setup.exe"
   sha256sum src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release.apk
   npm run check:android-apk | grep -e "certificate SHA-256" -e "APK SHA-256"
   ```

   `check-android-apk` prints the APK's own SHA-256 as well, so the two commands
   should agree — if they do not, the file changed between the build and the
   check, and that is a stop. The gate pins the release certificate fingerprint,
   unchanged since 0.3.0 (`D5F8786D…D63F2089`), and fails if the APK was signed
   by another key; the printed digest is still kept for the release record.

9. **Publish** — with the GitHub CLI, or the web UI:

   ```bash
   gh release create v<version> \
     --title "Purple Memo <version>" \
     --notes-file RELEASE_NOTES.md \
     "src-tauri/target/release/bundle/nsis/Purple Memo_<version>_x64-setup.exe" \
     "src-tauri/target/release/bundle/nsis/Purple Memo_<version>_x64-setup.exe.sig" \
     "src-tauri/target/release/bundle/nsis/latest.json" \
     "src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release.apk"
   ```

   Upload four assets: the installer, its `.sig`, `latest.json`, and the APK.
   The APK's name has no spaces, so GitHub stores it as
   `app-universal-release.apk`, and no manifest points at it. Do not mark the
   release a draft or a pre-release.
10. **Verify the update path on a real install**: keep the previous release
   installed, open **Settings → Updates → Check for updates**, install, and
   confirm the version changes after restart. A `tauri dev` build cannot
   self-update — only an installed release build can.

   The phone has no updater, so its half is a reinstall over the old one. A
   build already on the phone that is signed by a **different** key (a debug
   build, for instance) must be uninstalled first — Android refuses the upgrade
   with `INSTALL_FAILED_UPDATE_INCOMPATIBLE`:

   ```bash
   adb -s 4c61bf7a install -r app-universal-release.apk
   adb -s 4c61bf7a shell dumpsys package com.minlulin.purplememo | grep versionName
   ```

## If a release ships broken

The updater reads `releases/latest`, so whatever is the newest published release is
what every install finds on its next check. The first hour after a bad publish is
therefore the only hour that matters. The owner decides that a release is broken.
The cases are data loss, a crash on open, an install that then fails to run, and a
manifest that points at a file that is not there.

### 1. Confirm, and stop (first 5 minutes)

Write down what you saw and the commit you built from (`git rev-parse HEAD`). Do not
rebuild yet: a rebuilt 1.0.0 is refused by every install already at 1.0.0, so the
fix is 1.0.1 and it needs the diagnosis first.

Probe the live update path, because a manifest fault is invisible inside the app:

```bash
curl -sI https://github.com/minlulin/PurpleMemo/releases/latest/download/latest.json | head -1
```

### 2. Take the release out of the update path

Make it a draft first. That is one command, it keeps the assets, and it removes the
release from `releases/latest` at once:

```bash
gh release edit v1.0.0 --draft
```

Then prove the updater can no longer find it: the probe above must stop returning
that release — a 404, or the previous version's manifest. If it still answers, the
edit did not take, or a newer published release exists that you forgot.

Delete the release only when its assets must not be downloadable at all:

```bash
gh release delete v1.0.0 --yes
```

### 3. Decide the tag's fate

- **Draft, then publish 1.0.1 — the normal case.** Leave `v1.0.0` and its tag in
  place. The tag records what was built and matches `git rev-parse HEAD`; a
  published 1.0.1 supersedes it.
- **Delete the release, keep the tag.** Do this when the assets are dangerous but
  the commit is a fact worth keeping. `gh release delete` keeps the tag unless you
  pass `--cleanup-tag`; `main`, `dev` and the tag then stay as they are.
- **Never move a tag onto different code, and never rebuild the same version.** An
  installed copy compares versions, not commits, so a second build claiming 1.0.0
  reaches nobody — it is refused as "already up to date". The version goes up.
- **Never sign with another key to get around a bad release.** Every install in the
  field verifies against the pubkey compiled into it, so a build from a different
  pair is refused, and the refusal cannot be undone.

### 4. What people who already updated can do

There is no in-app downgrade: updates only move forward, and the schema moves with
them. The answer is always 1.0.1, and the user's own step depends on how bad 1.0.0
is:

- **It runs, but something in it is wrong.** Nothing to do. 1.0.1 arrives through
  the normal update check. The notes must say what 1.0.0 did wrong.
- **It crashes on open, or cannot open the database.** The database may already
  have been migrated, so keep the data folder untouched and wait for 1.0.1. If
  1.0.1 still cannot open it, restore a backup taken before the update. Reinstalling
  0.9.0 does **not** roll the data back: an older build refuses a v28 database.
- **The phone app.** It has no updater, so the fix is a new APK installed by hand
  over the old one — same signing key, higher `versionCode`, so the data stays. The
  old APK must not be uninstalled first, because that deletes the phone's local
  records and its device-local reminders.
- **A wrong `latest.json` URL** (the v0.1.0 / v0.1.1 failure) is the one case where
  the assets are corrected on the same release instead of shipping a new one: a
  manifest pointing at a file that does not exist cannot be repaired from the app.

### 5. Publish 1.0.1 the same day, from a fixed tree

Cut it from `dev` with the steps above. The notes open by saying what 1.0.0 did
wrong and what 1.0.1 changes: a silent replacement teaches people not to trust the
update line. Then probe the manifest's `url` as the gotcha below describes, and
read the version back out of `latest.json`.

### 6. Write it down

One paragraph in the release report: what broke, how long it was visible, who was
told, and which step should have caught it. If the same fault can happen again, the
paragraph ends with the check that now covers it — or a new entry in
`docs/GATE_LIMITS.md` that says plainly the gate still does not.

## Gotchas that have bitten this project

- **The signature is the file's *contents*.** A path or URL in the manifest's
  `signature` field is rejected; `scripts/make-latest-json.mjs` reads it for you.
- **The signature must carry the version.** `tauri.conf.json` sets the
  updater's `requireSignedVersion: true`, so every artifact's minisign
  trusted comment must carry the version it was signed for. `npm run tauri
  build` does that automatically with the pinned CLI — but `tauri signer
  sign` does **not** unless `--app-version` is passed (the CLI warns when it
  is omitted). Anyone signing by hand — or re-signing an artifact, which the
  updater plugin's own docs describe as the reason to re-publish rather than
  re-sign — will produce a build every client rejects with a
  signature-verification error. Use `tauri build`, or pass `--app-version`
  explicitly.
- **Version mismatch**: `latest.json` version, the tag and the app version must
  all agree, or the updater either ignores the release or loops offering an
  update the user already has.
- **A bumped version makes the APK check fail until the APK is rebuilt.** That
  is the check working, not a broken gate: `check-android-apk` reads
  `app/tauri.properties` and the artefact beside `package.json`, so an older APK
  beside a newer `package.json` is exactly the stale-file case it refuses, on
  every `npm run verify` run on this machine. Rebuild (step 4) instead of
  deleting the artefact or the check — with no APK at the default path the step
  skips, which proves nothing about what gets handed over.
- **Signature mismatch** (wrong keypair, or a manifest paired with another
  build's `.sig`) fails at install time with `signature verification failed`.
- **GitHub rewrites spaces in asset names, and the manifest must agree.**
  Uploading `Purple Memo_0.1.1_x64-setup.exe` stores it as
  `Purple.Memo_0.1.1_x64-setup.exe`; the API refuses to rename it back to the
  spaced form. A manifest URL built from the on-disk name therefore 404s, the
  updater has nothing to download, and the failure is silent from the app's
  side. v0.1.0 and v0.1.1 both shipped that broken URL before it was caught.
  Before trusting a release, probe the manifest's own `url`:

  ```bash
  curl -sSL https://github.com/minlulin/PurpleMemo/releases/latest/download/latest.json \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).platforms["windows-x86_64"].url))'
  ```

  and then `curl -sIL "<that url>"` — it must be 200/206, never 404.
- **Replacing assets after publishing** invalidates anything already cached on
  a user's machine — publish a new version instead. (Correcting a wrong
  `latest.json` is the exception: it is the only way to fix a release whose
  manifest points at a URL that does not exist.)
- The `pubkey` in `tauri.conf.json` is the public half only; there is no
  signing secret in this repository and no hosted secret store.
- **Schema migrations are forward-only, and downgrading is unsupported.** The
  current schema is **v28**: 55 regular tables plus the `notes_fts` FTS5 table
  (its `_data`/`_idx`/`_docsize`/`_config` shadow tables are FTS internals and
  do not count), as `schema.rs`'s module header and `BASELINE_SQL` state. Of
  the 55, 46 are carried in a backup and nine are device-local sync storage —
  `sync_state`, `sync_outbox`,
  `sync_outbox_delivery`, `sync_tombstones`, `sync_tombstone_acks`,
  `sync_peers`, `sync_row_stamps`, `sync_uid_aliases`,
  `sync_tombstone_gc_log`. Only v9, v11 and v12 are device-local; v10's
  `trash_items` rebuild, v13's wallet indexes, v14's month-day index, v15's
  `water_logs`, v16's contact columns, v17's habit columns, v18's `inbox_items`
  rebuild, v19's `saved_filters` and v20's wallet columns and `transfers` all
  concern data a backup carries. v9 adds
  `sync_row_stamps` (the §4.2 stamp
  of the value each row currently holds, backfilled at `migration-8-9` with
  whatever counter the database has, since before v9 there is no per-row
  history); v10 **rebuilds** `trash_items`
  to widen its `entity_type` CHECK with `shopping_list`/`shopping_item`, so a
  Shopping conflict loser has somewhere to land (a rebuild, not an in-place
  change — SQLite cannot widen a CHECK — and nothing else about the row shape,
  ids or timestamps changes); v11 adds `sync_uid_aliases` (the uid a same-name
  fold retired, so an op queued under it still resolves to the winner); v12
  adds `sync_tombstone_gc_log` (the delete a GC pruned, so a stale create at or
  below that counter cannot resurrect a row the user deleted); v13 adds the
  wallet-side ledger indexes both tables were missing, so the per-wallet
  figures stop scanning (`MIGRATION_12_13`); v14 adds the month-day index the
  Memories "On this day" list filters on (`MIGRATION_13_14`); v15 adds the
  water ledger `water_logs` and its `logged_at` index (`MIGRATION_14_15`); v16
  adds the four contact fields a vCard import fills — `contacts.org`, `title`,
  `nickname` and `photo`, each `TEXT NOT NULL DEFAULT ''` — as four
  `ALTER TABLE … ADD COLUMN` steps (`MIGRATION_15_16`), so a contact that
  arrived from a phone keeps its employer, job title, nickname and image. v17
  adds the four habit-schedule columns (`habits.schedule_kind`, `schedule_days`,
  `weekly_target`, `target_amount`) and the two check-in columns a scheduled day
  needs (`habit_logs.skipped`, `amount`) — additive with defaults, so no row is
  rewritten (`MIGRATION_16_17`); v18 **rebuilds** `inbox_items` as the 12-step
  rebuild, because SQLite can neither add a `UNIQUE` constraint nor widen a
  CHECK: the capture gains a cross-device `uid` with its unique index and its
  `converted_type` CHECK admits `expense` as the fourth target, existing
  captures kept with their ids and given a uid by the same expression v7 used
  (`migration_17_18`); v19 adds `saved_filters` — the small named query either
  device may keep — and rebuilds the notes index with the combining-mark class
  so a Burmese syllable is one token (`MIGRATION_18_19`), the index being
  derived from `notes` and repopulated; v20 adds `wallets.kind` and
  `wallets.opening_balance_cents` and the `transfers` table (money out of one
  wallet and into another, the fee written as an ordinary expense row), all
  additive with defaults so no row is rewritten (`MIGRATION_19_20`); v21 adds
  `schedules` — a standing bill that never posts money itself — and
  `schedule_drafts`, the money it owes for a cycle and has not written until
  the person approves it (`MIGRATION_20_21`), both additive so no row is
  rewritten; v22 adds `entry_rules` — a phrase and the category and wallet
  the entry form starts at, a PREFILL that never rewrites an entry — and
  `entry_splits`, the parts of one expense written with it in one batch and
  cascading away with it, the parts summing to the entry's amount
  (`MIGRATION_21_22`), both additive so no row is rewritten; v23 adds
  `category_targets` — one plan per category, either a monthly target or a
  save-by date and its amount, with rollover — additive so no row is
  rewritten (`MIGRATION_22_23`). v18 adds no
  table, v19 and v20 add one each, v21 and v22 add two each and v23 adds
  one; v24 adds the health module's four tables, v25 adds the note-page
  text column and its index (no table), v26 adds `note_versions`, v27 adds
  the additive `job_payments`/`loan_repayments` child tables, and v28
  rebuilds `trash_items` to admit the money types (no table), so the count
  is 55.
  Earlier steps:
  v8 the six original `sync_*` tables of docs/ANDROID_SYNC_PROTOCOL.md —
  outbox, tombstones, peers, cursors/device identity — plus a nullable
  `reminders.created_by_device_id`; v7 the cross-device `uid` columns; v6 the
  hot-path index set; v5 the `photo_refs`/`reminders` indexes; v4
  `inbox_items`, `links`, `trash_items`. An older binary opens a migrated
  database only to refuse it, by design. Every table added after v8 is one of
  the nine `sync_*` tables except v15's `water_logs`, v19's `saved_filters`,
  v20's `transfers`, v21's schedule pair, v22's rule and split tables,
  v23's `category_targets`, v24's health tables, v26's `note_versions` and
  v27's payment child tables;
  those, and every non-sync table
  before them, are why the backup payload is **v5** and not v4. The v16 contact
  columns, v17's habit columns and v18's rebuilt inbox changed no payload: the
  importer writes the columns a row names, so a pre-v16 archive's contact rows
  still insert, v17's columns take their defaults, and v18 leaves
  `inbox_items`' own archive columns as they were (its new `uid` is simply
  absent from an older archive). v19's `saved_filters`, v20's `transfers` and
  v21's `schedules`/`schedule_drafts`, v22's `entry_rules`/`entry_splits` and
  v23's `category_targets`
  are themselves backed-up tables and are
  why the payload is v5; an archive written before them imports with those
  lists empty, and v20's wallet columns take their defaults. The `sync_*` tables are
  device-local and deliberately absent from `BACKUP_TABLES` (§10.3), so a
  schema bump there changes no backup payload version. Release notes must say so, and
  must not imply that reinstalling an older version rolls the data back — the
  database file is untouched, but nothing older than the schema version can open
  it. A user who wants to go back has to restore a backup taken before the
  upgrade. Adding a version means three edits in `src-tauri/src/schema.rs` plus
  `db::migration_step`: bump `SCHEMA_VERSION`, add `MIGRATION_N_N+1` (and the
  same change in `BASELINE_SQL`, since a fresh install lands on the current
  version in one step), then map it in `migration_step`. The step list is
  asserted to cover every gap, so a forgotten entry fails `cargo test`.
- **An additive backed-up table keeps the payload version.** The current
  payload is v5. A new table whose absence in an older archive simply means
  "no rows yet" is listed in `ADDITIVE_TABLES` and filled with `[]` by
  `upgradeBackupData` in `src/lib/backup.ts` — that is how `saved_filters`,
  `transfers`, the schedule pair, the rule/split pair, `category_targets`,
  the health tables, `note_versions`, `job_payments` and `loan_repayments`
  arrived without moving `BACKUP_FORMAT_VERSION`. Only a breaking shape
  change or a removal bumps the payload version. A v1–v3 archive imported
  by v5 gains every later table as an empty list where it did not exist.
  Encryption is *not* a payload bump: that is the container version.
- **Trash is recoverable deletion, not forensic erasure.** Notes, tasks,
  contacts, memories, and journal entries move to Trash. Permanent deletion
  removes local app references and eligible unshared photo files, but OS backups
  may retain copies. Other delete flows remain separately confirmed and are not
  described as recoverable.
- **The database key is not part of a backup, and must never become one.** A
  backup restores rows and photos; the SQLCipher key stays in the OS
  credential store and is exported separately (Settings → Key export). Release
  notes should say so plainly, because "I have a backup" reads as "I can get
  back in" and it is only true when the matching key file exists too. Never add
  the key to the archive, to an export path, or to a diagnostic bundle.
- **Losing the credential-store entry is recoverable with the exported key
  file**. When the database file exists but the OS credential
  store holds no key — Windows profile migration, OS reinstall,
  credential-store corruption — boot refuses (it never mints a key over
  existing data) and the failure dialog offers **Restore exported key…**.
  Pick the `.txt` file from Settings → Key export (64 hex characters plus a
  newline). The app trims and validates the file, then *proves the key opens
  the database* (the SQLCipher `sqlite_master` probe) **before** writing it
  into the credential store; only after that does it record a
  `key-export.log` audit line (never the key itself) and continue into a
  normal boot. A cancelled picker, a malformed file, or a wrong key restores
  *nothing* — the credential store stays untouched and the dialog falls back
  to Retry/Quit, so another attempt (or Quit) always remains available.
  Release notes for any build containing this path should say the recovery
  exists, because the refusal message now names it.
- **Backups hold at most 112 MiB of photos (128 MiB archive cap)** — the photo
  budget is `MAX_EXPORT_PHOTO_BYTES` in `src/lib/backup.ts`: the 128 MiB
  `MAX_BACKUP_ARCHIVE_BYTES` less a 16 MiB margin for the zip's own overhead
  and for text that does not compress. That 16 MiB is a margin, not a manifest
  cap: the manifest is bounded by `MAX_BACKUP_EXPANDED_BYTES` (512 MiB, shared
  with the photos), and `buildBackupZip` measures both the expanded total and
  the finished archive before it returns. Do not add a smaller manifest-only
  limit: audit H2 found that a 16 MiB one refused large text libraries that
  restored fine. That cap was lowered from 256 MiB when the
  password-protected container was added, because a whole-buffer AES-GCM
  export measured ~1.26 GB of process RSS at 256 MiB on the reference
  machine. Changing it means re-measuring with
  `node --expose-gc scripts/measure-backup-limits.mjs <MiB> --rows 100000` and
  re-recording the approved limits here.
- **The encrypted backup container is versioned separately from the backup
  payload.** `PURPLEBK` v1 is fixed (magic, container version, KDF id, cipher
  id, iterations, salt, IV, then AES-GCM with a 16-byte tag). Changing any of
  those fields — including the 600,000 iterations — requires a new container
  version; an unknown version fails closed. Do **not** bump
  `BACKUP_FORMAT_VERSION` for encryption: it versions the zip payload inside.
- **One instance per machine, and that guarantee is the plugin's.** The
  second-launch refusal in `lib.rs` is delegated wholly to
  `tauri-plugin-single-instance`, registered first so a second launch is turned
  away before `setup` and before `boot`. This is stated in the release notes on
  purpose (review P3-4): it is the only thing preventing two copies from racing
  for the database key and the keyring. If the plugin is ever removed or moved
  after `.setup(`, that guarantee is silently gone — nothing in the code would
  fail, and two copies would contend for the same encrypted database. If you
  reorder plugin registration, verify the ordering still holds (it is pinned
  by a source test in `lib.rs`).
- **Release builds abort on panic** (`panic = "abort"` in the release
  profile): the process dies instead of unwinding. The mutex poison-recovery
  paths in `commands.rs` and `photos.rs` therefore serve dev and
  test builds, where unwinding happens — in a release build a poisoned mutex
  cannot be observed, because the app has already aborted.

## Factory reset

Settings → Danger zone → Factory reset removes every piece of
PurpleMemo-owned local state on this machine. The engine (`src-tauri/src/reset.rs`)
stops the pairing listener, closes the database
connection (after which every DB command fails closed), deletes the
SQLCipher database with its `-wal`/`-shm` siblings, the `photos/` tree, the
app-made safety copies under `backups/`, the three logs (`key-export.log`,
`share.log` — the removed LAN share's leftover, `boot-error.log`), and the
database encryption key from the
Windows credential store last. The UI reports "reset complete" only when
every component was removed or already absent; a partial run lists exactly
what was left and offers a retry (the engine is safe to re-run).

- **Ordinary deletion, not forensic erasure.** The reset deletes files and a
  keyring entry; it does not wipe disk sectors, and file-recovery tools may
  still recover remnants of deleted photos and database pages.
- **OS-level backups may retain copies.** Windows backup, File History, or a
  disk image taken before the reset can keep copies of the database, photos,
  or an exported key file. Those copies are outside the app's reach — the
  reset deletes what Purple Memo owns and nothing else — so delete them
  separately if they must go too.
- **A blocked reset never restarts the app and never claims success.** Only a
  fully complete reset leads to the Restart button; after a partial reset the
  user retries, or closes the window and starts the app again — the next
  launch opens with whatever remains, or into first-run setup if the database
  is gone.
- The database key is deleted last and is never part of a backup (see the key
  note above), so a complete reset ends in a genuine first run: a fresh key,
  a fresh database, and a new PIN to set.

## Renderer trust boundary (accepted risk)

`db_key_save`, `backup_save_file`, `export_save_file` and the pre-import
`backup_safety_copy` all write files. The first three take the destination from
the webview; in normal use that string came from the native save dialog, but the
commands cannot prove it did. A renderer that could call `invoke` freely could
ask Rust to write the master key to a path of its choosing, or overwrite any
file the app's user can write.

That is **accepted**, and the acceptance rests on facts the release checklist
re-checks rather than on the dialog:

- The renderer is this repository's own bundle, served from `tauri://localhost`,
  under the CSP in `tauri.conf.json` (`script-src 'self'`, `object-src 'none'`,
  no remote script origin). The two residuals are deliberate:
  `style-src 'unsafe-inline'` because React writes inline styles, and
  `worker-src blob:` because the bundled workers are created from blob URLs;
  tightening either means changing how the UI is built, not just the policy.
  The `additionalBrowserArgs` flags are likewise deliberate: the
  `msWebOOUI,msPdfOOUI,msSmartScreenProtection` disables are wry's defaults
  (kept, since setting the option replaces them), and the three
  background-throttling disables keep reminder timers firing while the
  window is hidden in the tray.
- The UI loads no remote content. Markdown renders to React elements, not HTML;
  `dangerouslySetInnerHTML` and `eval` do not appear in `src/`.
- The opener capability is scoped to `mailto`/`tel`/`http`/`https`.
- A renderer that is already executing arbitrary code can read every row the app
  can read — the data driver is the renderer's. The extra power a forged path
  buys is "write one file" and "exfiltrate the key through it", not "read the
  database".

The key export is the sharpest case: Rust reads the key and writes it, and the
key never crosses IPC, so the *bytes* cannot be read back. A forged destination
still puts the key file somewhere the attacker chose; that is the residual risk.

What would revoke this acceptance: any remote origin in `script-src`, any
`dangerouslySetInnerHTML`, a webview plugin, or a second renderer origin. If one
of those lands, these commands need dialog-issued path tokens (a single-use
token minted by a Rust-side dialog helper) instead. Comments in `db.rs`,
`file_write.rs` and `commands.rs` say the dialog "constrains" the path — read
that as "the dialog is where it comes from"; this section is the real guarantee.

The pre-import safety copy is deliberately *not* on this list in the same way: it
composes its own destination under app-data from a sanitized label, so there is
no caller-supplied path in it at all.

Biometric unlock is a UI gate beside the PIN: it decides who may show the
unlocked screen, it does not unwrap the database key, and the PIN remains the
root unlock.


## Accepted risks at 1.0

These are known and accepted for 1.0.0; each is a condition to re-check, not a
silent gap.

- **Passwordless updater key custody.** The trusted updater key at
  `.keys/updater.key` has no password so existing installs can verify updates.
  Protection is custody of the file on the owner's PC. The owner re-confirms
  custody at the 1.0 cut and never generates a new pair: the pubkey is compiled
  into every installed copy.
- **Biometric is a prompt only.** Biometric unlock gates the UI beside the PIN;
  it never unwraps the database key. The PIN remains the root unlock.
- **PIN throttle is UI-only.** The attempt counter and lockout live in the
  renderer; the security answer has a minimum length enforced at setup. A
  modified client cannot rely on the UI throttle.
- **Desktop reminders need the app running.** Windows tray keeps the app alive
  to fire reminders; reminders do not wake a closed desktop app. The notes and
  settings disclose this.
- **Transfer fee link limit.** A transfer fee linked to its transfer is guarded
  by the repository rules; the link is one-to-one and editing it is limited to
  the same rule as other money links.

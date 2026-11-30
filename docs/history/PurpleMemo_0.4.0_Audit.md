# Purple Memo 0.4.0 — comprehensive audit

**Date:** 2026-11-30
**Scope:** whole working tree at `afba413` (`dev`, post-`949d529 Release 0.4.0`),
including the schema v15 water feature that landed after the release commit:
React/TypeScript frontend, Rust backend, Android companion, backup/sync engine,
release tooling, gate scripts and the release documents.
**Method:** static review of the security-, data- and delivery-critical paths,
plus execution of the **complete** local gate — including the Rust half that
every previous audit left unverified — and reproduction of each numeric finding
in Node rather than reasoning about it.

Status legend: **open** · **fixed in this pass** · **accepted risk**

---

## 1. Summary

The security posture recorded at 0.2.0/0.3.0 is intact: the SQL statement
guard is still an allowlist, the backup ceilings are still enforced on both
sides, the device-local settings border now covers the photo-cleanup records
(F14) and the durable pairing floors, and no `innerHTML`/`eval` sink exists in
the tree. The full gate — frontend **and** Rust — is green.

The findings are about the release that is being prepared on top of 0.4.0: the
new water feature has one data-integrity hole of the same class A3 fixed for
money, its phone delivery path has a semantic gap the desktop does not have,
and the release documents and the sync protocol have not caught up with the
eighteenth synced table.

| ID | Severity | Area | Finding | Status |
|----|----------|------|---------|--------|
| W1 | Medium | Release docs | `RELEASE_NOTES.md` says the build runs **no migration**, then says it moves to v15; the water feature is never announced | fixed |
| W2 | Low–Medium | Integrity | `water_logs.amount_ml` is unbounded and untyped at every write boundary; SQLite accepts `REAL` and even `TEXT` there | fixed |
| W3 | Low–Medium | Sync contract | `docs/ANDROID_SYNC_PROTOCOL.md` §2.1 still defines a **17-table** allowlist; the code ships 18 two-way tables | fixed |
| W4 | Low | Phone delivery | A water slot that elapses with no armed alarm is dropped on Android, though the desktop notifies late; the phone keeps no delivered-slot state | fixed (code path; device run still outstanding) |
| W5 | Low | i18n gate | The new `water.` / `settings.water*` / `mobile.water.*` keys are translated but not pinned by the namespace test the README advertises | fixed |
| W6 | Low | Performance | Startup payload is 306.5 kB gzip preloaded (was ~243 kB at the last audit), and desktop preloads `react-markdown` because the phone shell is a static import | fixed — 262.9 kB |
| W7 | Low | Settings UX | A wake window whose end is at or before its start silently disables every water reminder, with no validation message | fixed |
| W8 | Info | Dependencies | 8 packages behind latest (4 of them previously held on purpose) | updated (biome held) |

Nothing found permits a remote party to read the database, and no new money
column can be written as `REAL` (the A3 guards are intact).

---

## 2. Gate status (measured on this checkout)

| Command | Result |
|---|---|
| `node scripts/check-hooks.mjs` | **PASS** (hook armed) |
| `node scripts/check-references.mjs` | **PASS** — 121 references across 488 tracked files |
| `node scripts/check-versions.mjs` | **PASS** — 0.4.0 in all manifests; Node 26.13.1 / Rust 1.95.0 pinned; notes name schema v15 |
| `node scripts/check-capabilities.mjs` | **PASS** — 3 platforms / 6 permissions; mobile 2 / 3 |
| `node scripts/check-jni-keeps.mjs` | **PASS** — 3 bridge classes keep-ruled |
| `node scripts/check-signing-key.mjs` | **PASS, accepted risk** — the trusted pair opens with an empty password; the check now states this is the owner's 2026-11-16 decision and that custody is the protection |
| `node scripts/check-android-manifest.mjs` | **PASS** — 5 permissions pinned |
| `node scripts/check-android-apk.mjs` | **PASS** — release APK present: `versionCode 4000 / 0.4.0`, arm64-v8a only, 0 undefined EVP/CRYPTO/OPENSSL symbols, SHA-256 `3411A6E3…1FBA` |
| `node scripts/check-android-target.mjs` | **PASS** — real `cargo check --target aarch64-linux-android` |
| `npm run lint` (biome) | **PASS** — 316 files, no diagnostics |
| `npm run token-lint` | **PASS** — 289 files |
| `npm run dead-code` | **PASS** — 285 modules reachable, 1271 exports referenced |
| `npm run typecheck` | **PASS** |
| `npm test` | **PASS** — 1251 tests, 0 failed |
| `cargo test` | **PASS** — 342 tests: 340 passed, 2 ignored (the two are the documented measurement/opt-in tests) |
| `cargo clippy --all-targets -- -D warnings` | **PASS** |
| `cargo fmt --check` | **PASS** |
| `npm run build` | **PASS** — 3.4 s; one Vite warning: the `index` chunk is 496.6 kB (> 500 kB limit) |

This is the first audit in which the Rust suite ran: `cargo test`, clippy and
rustfmt are green on the pinned 1.95.0 toolchain, so the previously unknown
half of the gate is now measured rather than assumed.

---

## 3. Findings

### W1 — Medium — The 0.4.0 release notes contradict themselves, and never announce the release's headline feature

`RELEASE_NOTES.md:9-11`:

> This release adds five more themes, fingerprint or face unlock on the phone, a
> pairing that survives the panel closing, and a line in Settings that tells you
> when you last backed up. Nothing about your data changes: this build runs
> **no database migration**.

`RELEASE_NOTES.md:148-153`:

> **This release moves to schema v15.** The one migration adds the water ledger
> (`water_logs`); it rewrites and removes nothing.

Both sentences are in the shipped notes for the same build, and the second one
is true (`schema::SCHEMA_VERSION` is 15; `check-versions` asserts the notes name
it). Two consequences:

1. **A false safety claim.** "No migration" is exactly the sentence a user
   relies on when deciding whether an older build can still open the database.
   It cannot: the migration is forward-only, and the notes' own later paragraph
   says a rollback needs a pre-upgrade backup. The contradiction removes the
   warning a user needs at the moment it matters.
2. **The release's main feature is undocumented.** The water card, the goal
   formula (weight × 35 ml, hot-climate +15 %, manual override), the one-tap
   cup, the phone setup page and the paced reminders appear nowhere in the
   notes. The only two mentions of the feature are as a schema-table name.
   Grep for `water` in `RELEASE_NOTES.md` returns lines 148-149 only.

The gate's version check verifies that the notes name the schema version; it
cannot see that the notes also deny the migration, or that a feature heading is
missing. Fix: drop the "no database migration" sentence and replace the
four-item feature list with one that names water — the goal, the reminder
behaviour, and that the ledger is a new synced table. If water is meant for the
*next* release instead, the schema-v15 paragraph must move with it; as the tree
stands, both sentences describe one build and cannot both be right.

**Fixed.** The intro now says the build moves to schema v15 and that the one
migration only adds the water table, and a new *Water: a daily goal you can
actually reach* section documents the formula (+15 % hot climate, manual
override), the paced reminders, the phone's OS alarms, and that drinks sync
while the settings stay device-local. `check-versions` still passes with the
notes naming v15.

---

### W2 — Low–Medium — `water_logs.amount_ml` is unbounded and untyped at every write boundary

The schema (`schema.rs:647-655` and the baseline at `:931-938`) is:

```sql
amount_ml  INTEGER NOT NULL CHECK (amount_ml > 0)
```

SQLite columns are not `STRICT`, so that `INTEGER` is affinity, not a
constraint, and `CHECK (amount_ml > 0)` passes for a float and for text. Measured
with `node:sqlite` on the exact DDL:

| value inserted | stored `typeof` | `SUM()` result |
|---|---|---|
| `1e21` (a JS number the UI accepts) | `real` | `1e21` |
| `"abc"` | `text` | `1e21` (text counts as 0) |

Three producers reach the column with no bound:

- `src/lib/water.ts:332-336` (`log`) accepts any finite `> 0` amount:
  `Math.round(1e21)` is still `1e21`, which the Rust value layer
  (`db.rs`, `as_i64` fails, `as_f64` succeeds) binds as a **REAL**.
- `WaterCard.tsx` validates the custom amount and cup size with
  `Number.isFinite(amount) && amount > 0` only, and `<input type="number">`
  accepts exponent notation, so `1e21` is a typed value, not a crafted one.
  `WaterSettingsSection`'s `numberOrNull` and the phone's copy are equally
  unbounded for weight, cup and override.
- The peer path: `src/lib/sync/engine.ts:382-390` guards only fields ending in
  `_cents`, so a peer op may send `amount_ml` as `1e21` or as text. The import
  path (`backup.ts:validateCentsColumns`) has the same `_cents`-only rule.

Consequences, all silent: today's total becomes a float (or a JS
number-and-string concatenation in the `reduce` at `DashboardPage.tsx:226` and
`mobile/dashboard.tsx:68`), the card shows a nonsensical amount, `goalMet`
becomes true forever so reminders stop for the day, and the week bars clamp.

This is the exact defect class A3 fixed for money, in the new table, one
release later. Fix (small, no migration): a `MAX_DRINK_ML` bound (a cup is not
a tank — 10 000 ml is generous) enforced in `log()` and in both setup UIs, and
a safe-integer + range check for `amount_ml` in the sync engine's per-table
field validation and in `parseBackupJson`. A `CHECK` on the column would need
the migration the release notes discuss; the input guards do not.

**Fixed.** `water.ts` exports `MAX_DRINK_ML` (5 000 ml — one drink, not a day)
and ceilings for weight (500 kg), cup (2 000 ml) and manual goal (20 000 ml).
`log()` refuses anything outside it; `parseWaterSettings` caps a hand-edited
stored setting rather than passing it through; both setup UIs bound their
inputs and keep the stored value instead of saving a typo; the sync engine
refuses a `water_logs.amount_ml` that is not a safe integer in range; and
`parseBackupJson` refuses such a row before anything is written. A regression
assertion covers `log()` beyond the ceiling.

---

### W3 — Low–Medium — The normative sync protocol still defines a 17-table allowlist

`docs/ANDROID_SYNC_PROTOCOL.md:110-112` is headed **"§2. Scope boundary: the
17-table allowlist"** and its table lists no `water_logs`. The word "water"
appears in that document only inside "watermark". Meanwhile:

- `src-tauri/src/schema.rs:291` declares `SYNCED_TABLES: [&str; 18]` with
  `water_logs` last;
- `src/lib/sync/engine.ts:58-86` declares eighteen and `water_logs: "two-way"`
  in `protocol.ts:70`;
- `src-tauri/src/pairing_snapshot.rs:354` iterates `SYNCED_TABLES`, so the
  snapshot now carries eighteen.

`docs/ANDROID_SYNC_PROTOCOL.md` is the document the project treats as the
contract ("the harness asserts the boundary", clause citations in tests, and
§5's rule that a mismatch must be refused rather than mis-applied). A table that
is two-way authoritative but absent from §2.1 is a contract gap, not a stale
comment: the next reader implementing or reviewing the phone's write authority
will read the 17-row table and conclude a drink is not part of the core.

The same count is stale in comments that describe the wire: `pairing_snapshot.rs:1`
("the 17 synced tables"), `schema.rs:207` ("Cross-device identity for the 17
synced tables") and `pairing_listener/routes/snapshot.rs:244` ("one row in each
of the 17 tables"), plus the historical narratives in `docs/ANDROID_DESIGN.md`
and `docs/ANDROID_BUILD_TODO.md` (those two are historical records; the code
comments and the protocol are not).

Fix: add the §2.1 row for `water_logs` (two-way, create/delete, a drink is not
content — the same rule as `habit_logs`), restate the heading as eighteen, and
correct the three code comments. `check-references` cannot see this; nothing
does today.

**Fixed.** §2.1 is now headed *the 18 tables and their authority*, carries a
Water row (create, delete — a drink is a row like a habit check-in), and every
normative count in the document (scope heading, §2.4, §4.6, §8.2, §8.4, §8.5
refusal text, convergence rule) reads eighteen. `schema.rs`, `pairing_snapshot.rs`
and the snapshot test's seed comment were corrected, with `UID_TABLES` left at
its true seventeen and explained as the pre-v15 migration list.

---

### W4 — Low — A water slot that passes without an armed alarm is dropped on the phone

Two paths implement one schedule with different semantics:

- **Desktop** (`App.tsx:412-435`): every 30 s it computes the plan, compares
  `plan.slot` with the persisted `water_reminder_last_slot`, and notifies late
  for an overdue slot — once — then records the slot.
- **Phone** (`App.tsx:290-360`): it arms `waterAlarmRow(plan)` through
  `reminder_sync`. `waterReminderSchedule` deliberately clamps `due` to *now*
  when the slot is overdue (`water.ts`: "the arm time moves by design"), but
  `android-reminders.ts:145` documents the bridge contract as **"arms only
  future rows and reports only delivered ids"** — the caller is expected to
  settle past-due rows itself (`missedOutcomes`), which only task rows have.

So on Android, if a slot elapses while no alarm is armed — the phone was off,
the app had not been opened since the previous slot, or the process was killed
before the arm — the plan arrives already overdue, `due` is now, and the bridge
skips it. The app never notifies and never records the slot; the next slot is
armed only when the app next opens. The desktop, in the same scenario, shows one
late notification.

The delivered report gives the app no signal either: a fired water alarm
reports `WATER_REMINDER_ID` in `delivered`, which `deliveredOutcomes` and
`missedOutcomes` deliberately match to no row, and the phone keeps no
`water_reminder_last_slot` row (the mechanism that fixed the desktop
re-notification in `6676f31` exists only on the desktop branch).

This is reported from the code contract, not from a device: the exact
`due == now` boundary and whether the Kotlin bridge re-arms on a changed past
`due` need one hardware run (`docs/ANDROID_DISTRIBUTION.md` §4 already has the
reminder checklist). Fix, once confirmed: persist the notified slot on Android
too, or teach the phone branch to notify once for an overdue slot and record it
before arming the next one, rather than relying on the bridge's future-only
arming for a value the shared schedule deliberately back-dates.

**Fixed in code (device run still outstanding).** `waterAlarmRow` now arms only
a *future* slot. The phone branch splits the plan: a future slot is armed and its
`slot` persisted straight away, so the OS delivery is not repeated by the app;
an already-due slot is notified by the app itself, once, through
`shouldNotifyWater` against the same `water_reminder_last_slot` row the desktop
uses, and recorded after the notification. The remaining unknown is the Kotlin
bridge's own treatment of a past `due`, which no code here can verify without
the Redmi (see the limitations section).

---

### W5 — Low — The namespace test the README advertises does not cover the new water keys

`README.md` (Languages) says the catalogue test "fails if a key in those
namespaces still reads English", and `src/lib/i18n.test.ts` implements that
with one `assertNamespaceTranslated` call per page. The list covers budget,
business, loans, habits, shopping, pairing, gallery, journal, memories, exports,
weekday, month — **not** `water.`, `settings.water*` or `mobile.water.*`.

Every water key is in fact translated into Burmese in
`src/lib/i18n/water.ts` and `src/lib/i18n/mobile.ts`, and key parity is still
enforced by the typed catalogue. The gap is that the newest page has no
not-English guard: a future water string pasted back in English would pass the
gate, which is the drift the README says cannot happen. Fix: two
`assertNamespaceTranslated` calls (`water.`, and `mobile.water.` plus the
`settings.water` prefix), and update the README's page list to name Water.

**Fixed.** `src/lib/i18n.test.ts` now pins three namespaces — `water.` (21
keys), `settings.water*` (18) and `mobile.water.` — with the same not-English
guard as every other page, and the README's page list names Water with those
prefixes. Three calls rather than two, because the Settings side is where the
copy is least likely to be revisited: a `water.`-only test would not notice a
wake-window label or the reminder toggle pasted back in English.

---

### W6 — Low — Startup payload grew to 306.5 kB gzip, and the desktop preloads the markdown renderer for the phone's benefit

Measured from the built `dist/` (gzip level 9) for every file `index.html`
preloads:

| file | raw | gzip |
|---|---|---|
| `index-*.js` | 496.6 kB | 145.0 kB |
| `vendor-react-*.js` | 213.6 kB | 65.8 kB |
| `i18n-*.js` | 268.2 kB | 53.0 kB |
| `vendor-markdown-*.js` | 114.2 kB | 34.3 kB |
| `vendor-crypto-zip-*.js` | 14.8 kB | 7.1 kB |
| `core`, `rolldown-runtime` | 2.7 kB | 1.3 kB |
| **preloaded total** | **1110.2 kB** | **306.5 kB** |

The 0.2.0 audit measured ~243 kB gzip before first paint; this is **+26 %**.
Part of that is legitimate (the catalogs are now their own chunk, and i18n is
needed immediately), and the old "chunk misnamed after android-reminders" issue
is fixed (`a56d75c`). The avoidable part is `vendor-markdown`: `App.tsx:46`
imports `MobileShell` statically, `MobileShell` imports `MobileScreens`
statically, and `mobile/notes.tsx:6` is the only eager `react-markdown`
importer — the desktop's lock screen therefore parses the phone's markdown
renderer (and the phone UI tree) before it can render anything.

Fix: `const MobileShell = lazy(() => import("./components/MobileShell"))`
behind the existing platform check, so the phone chunk and `react-markdown`
leave the desktop's startup graph. That should also bring `index` under Vite's
500 kB warning without changing any page-level code splitting.

**Fixed.** `App.tsx` now imports the phone shell with `lazy()` and renders it
inside the same `Suspense` skeleton the lazy pages use, behind the existing
platform check, so the desktop never requests that chunk. Measured from the
built `dist/` (gzip level 9) over exactly the files `index.html` preloads:

| file | before | after |
|---|---|---|
| `index-*.js` | 509.8 kB / 149.0 kB | 427.7 kB / 132.6 kB |
| `vendor-markdown-*.js` | 117.0 kB / 35.1 kB | not preloaded |
| `vendor-react-*.js` | 218.7 kB / 67.4 kB | 218.2 kB / 67.3 kB |
| `i18n-*.js` | 274.7 kB / 54.3 kB | 274.9 kB / 54.3 kB |
| `vendor-crypto-zip-*.js` | 15.2 kB / 7.3 kB | 15.2 kB / 7.3 kB |
| `core`, `rolldown-runtime` | 2.8 kB / 1.3 kB | 2.8 kB / 1.3 kB |
| **preloaded total** | **1138.1 kB / 314.4 kB** | **938.8 kB / 262.9 kB** |

That is −16.4 % gzip before first paint, and the `index` chunk is under Vite's
500 kB warning again (the build no longer prints it). `MobileShell` is now its
own 77.5 kB / 15.9 kB chunk, loaded once on the phone and never on the desktop;
`vendor-markdown` travels with it and with the first note render on either
platform, which is where it is actually parsed.

---

### W7 — Low — An impossible wake window disables reminders silently

`parseWaterSettings` validates each clock value's shape (`HH:mm`) but never
their order, and neither setup UI compares them. With `wakeEnd` at or before
`wakeStart` (e.g. From 22:00, To 07:00 — a natural mistake for "overnight"),
`waterReminderSchedule` returns `null` for the whole day:

```ts
if (nowMinutes < start || nowMinutes > end) return null;
```

No notification, no error, no hint: the toggle still reads "on". The settings
comment promises that "a hand-edited or older row must never produce a broken
card, a zero-cup button or an alarm at 25:00" — this is the remaining member of
that family. Fix: refuse the save (or clamp with a one-line message) when
`wakeEnd <= wakeStart`, and/or normalise in `parseWaterSettings`.

**Fixed.** Both surfaces now refuse the edit and say why — `settings.waterWakeOrder`,
translated in both languages — and `parseWaterSettings` normalises an
already-stored inverted row back to the whole default window instead of keeping
half of it, so a hand-edited row keeps reminding rather than going silent.
`wakeWindowInvalid` is the single predicate the two edges and the parser share;
`water.test.ts` pins the boundary (`07:00→22:00` valid, `22:00→07:00` and
`09:00→09:00` invalid) and that a normalised row still produces a schedule.

---

### W8 — Info — Dependency drift

`npm outdated` (all patch/minor, none a known vulnerability by its own
changelog): `@biomejs/biome` 2.5.15 → 2.6.9, `@tauri-apps/api` 2.12.5 → 2.13.0,
`@tauri-apps/cli` 2.12.6 → 2.13.0, `@tauri-apps/plugin-dialog` 2.8.2 → 2.8.4,
`@tauri-apps/plugin-updater` 2.13.3 → 2.14.1, `@types/node` 26.6.6 → 26.6.11,
`@types/react` 19.3.0 → 19.3.3, `vite` 8.3.8 → 8.4.0.

The dialog, updater, biome and types holds are the ones the 0.3.0 record left
open deliberately, each with the check that would clear it (open both native
dialogs, one real update rehearsal, the biome rules as their own commit,
`assert.match`'s message argument). Nothing here blocks the release; recording
it so the release-day re-check has a baseline.

**Updated.** Seven of the eight moved to their current release:
`@tauri-apps/api` 2.13.0, `@tauri-apps/cli` 2.13.0,
`@tauri-apps/plugin-dialog` 2.8.4, `@tauri-apps/plugin-updater` 2.14.1,
`@types/node` 26.6.11, `@types/react` 19.3.3 and `vite` 8.4.0. The full gate —
Biome, token-lint, dead code, `tsc`, 1 256 frontend tests, 340 Rust tests,
clippy, rustfmt, `check-android` and the Vite build — is green on them.
`@biomejs/biome` stays on 2.5.15 **on purpose**: 2.6.9 changes markdown
formatting (it re-indents list continuations, which rewrites 18 documents with
no prose change) and turns on two React rules (`noComponentHookFactories` in
`MobilePairingCard.tsx` and `markdownHeadings.ts`, plus `useMathMinMax`), so it
is the "biome rules as their own commit" hold from the 0.3.0 record, now with
the exact work written down. The dialog and updater bumps carry the same
caveat as before: no native dialog was opened and no update was rehearsed in
this pass, so their runtime behaviour is unchanged-by-inspection, not verified.

**Re-checked for the 0.5.0 release build (2026-11-30).** Two of those bumps
could not ship. The Tauri CLI refuses any `tauri build` / `tauri android build`
while an npm package's minor is ahead of its Rust crate, and
`@tauri-apps/api` 2.13.0 / `@tauri-apps/plugin-updater` 2.14.1 were ahead of
`tauri` 2.12.7 / `tauri-plugin-updater` 2.13.3 in `src-tauri/Cargo.toml`: the
0.5.0 Android build aborted in that precheck, before compiling anything.
Moving the crates forward instead does not resolve — `tauri` 2.13.0 needs
`gtk-sys` 0.19 while `rfd` (through `tauri-plugin-dialog`) pins `gtk-sys` 0.18,
and only one package may link `gtk-3`. Both npm packages are back on 2.12.5 and
2.13.3, so each pair shares a minor and the CLI's guard passes.
`@tauri-apps/plugin-dialog` stays at 2.8.4 against the 2.8.2 crate: same minor,
accepted by the guard.

---

## 4. Verified solid (mechanism checked, not assumed)

- **A1 still fixed.** `backup.ts` refuses an export on bytes, largest photo,
  **photo count** (`:360`) and row count (`:407`), and reports the overage in
  words; the same constants are read by the import side.
- **A5 still fixed.** `db.rs:1182-1241` allows only
  `SELECT/INSERT/UPDATE/DELETE/WITH` and three pragmas; `user_version` writes
  and unknown pragmas fail closed. Nothing in `src/` sends `CREATE/DROP/ALTER`.
- **A10 still fixed.** README describes exactly what a backup carries, including
  the excluded device-local rows.
- **F14 fixed.** `DEVICE_LOCAL_SETTING_PREFIXES` now holds
  `gallery.pendingPhotoFile.` and `pairing_counter.`, both applied on export
  *and* import, with a lookalike-key test.
- **Water device-local state is correctly bordered.** `water_reminder_last_slot`
  is in `DEVICE_LOCAL_SETTING_KEYS`, so a restore cannot silence the first
  reminder on a machine that never saw one.
- **Schema v15 is complete and reversible in the safe direction.** Baseline and
  migration DDL agree, the migration test strips and re-adds the table and its
  index, `SYNCED_TABLES` carries it, the snapshot reader iterates that list,
  `UNLOCKED_TABLES` includes it, and backup format v5 upgrades a v4 archive with
  an empty ledger (tested).
- **Sync authority for water is coherent.** `two-way`, a drink is create/delete
  like a habit check-in, `deleteStatements` emits the tombstone op, and
  `store.test.ts` pins `SYNCED_TABLES` order.
- **No XSS sink.** `innerHTML`, `dangerouslySetInnerHTML` and `eval(` return
  zero matches across `src/`, `src-tauri/src/` and `src-tauri/share/`.
- **Android artefact.** The APK on disk is the 0.4.0 release build, signed with
  the release certificate, arm64 only, with no undefined OpenSSL symbols, and
  its `versionCode`/`versionName` match `package.json`.
- **Signing key.** The empty-password key is unchanged, but it is now an
  explicit, documented owner decision in the gate's own output — no longer a
  finding the gate treats as a failure.
- **Rust.** 340 passing tests, clippy clean under `-D warnings`, rustfmt clean.

---

## 5. Performance observations

1. **Startup payload** — see W6. 306.5 kB gzip preloaded; markdown is the
   removable part.
2. **Water settings read** — every reminder poll (30 s on both platforms) calls
   `waterRepo.settings()`, which issues **eight** separate `SELECT`s in a
   `Promise.all`, plus one day read. It is local SQLite and the poll is already
   doing work, so this is cheap; a single `WHERE key IN (…)` would still turn
   nine round trips into two, and the poll is the app's hottest loop.
3. **Water history reads are index-friendly** — `logsForDay` is a range on
   `idx_water_logs_logged_at`; `dailyTotals(7)` is one range + grouped
   `substr`, not seven queries.
4. **Backup shape** unchanged from the last audit: all tables are materialised
   and `JSON.stringify`d in memory (peak RSS ~740 MB recorded then); it remains
   bounded and documented, and streaming the per-table JSON is still the
   improvement with the largest payoff.
5. **LAN share / sync** unchanged in shape; the pairing listener now stays
   bound while the app runs (0.4.0 durable pairing), which is a deliberate
   trade disclosed in the release notes, not a defect.

---

## 6. Coverage and limitations

**Reviewed in depth (this pass):** `water.ts`, `waterReminder.ts`,
`waterEvents.ts`, `WaterCard.tsx`, `WaterSettingsSection.tsx`,
`components/mobile/water.tsx`, the reminder effect and both delivery branches in
`App.tsx`, `android-reminders.ts`, `reminders.rs` (the `reminder_sync`
contract), `backup.ts` (device-local border, ceilings, v1-v5 upgrade,
`validateCentsColumns`), `sync/engine.ts` (allowlist, unlocked set, validation),
`sync/protocol.ts`, `schema.rs` (v15 DDL, baseline, `SYNCED_TABLES`),
`pairing_snapshot.rs`, `db.rs` (statement guard, migration stamping),
`settings.ts`, `i18n/water.ts`, `i18n/mobile.ts`, `i18n.test.ts`, the gate
scripts, `RELEASE_NOTES.md`, `README.md`, `docs/ANDROID_SYNC_PROTOCOL.md` §2,
`.gitignore` and the built `dist/index.html`.

**Not reviewed line-by-line:** `MobileScreens.tsx`, `SyncStore`/`syncSession`
internals, `pairing_listener/` beyond the snapshot route, `reset.rs`,
`key_store/android.rs` (JNI), `trash.ts` purge, and the page components other
than Dashboard/Settings wiring. Previous audits sampled these; this one did not
re-claim them.

**Not verified:** no Tauri window was launched and no page was clicked through
(the audit is static plus Node-level execution of pure functions and the real
SQLite engine). No Android device was connected, so W4's exact device behaviour
is inferred from the bridge's documented contract, not observed. No release
artefact was downloaded or its signature verified against the served manifest.
The two `#[ignore]`d Rust tests (the prepared-statement measurement and its
companion) were not run.

**Environment note:** early in the run `git status` reported one phantom
untracked path, a `PurpleMemo_0.4.0_Pre_Release_Audit.md` under
`docs/history/`, which did not exist on disk and was absent from
`git ls-files --others`. It disappeared on a later status call, so it was a
stale untracked-cache entry, not a file.
Nothing in this audit depends on it.

---

## 7. Recommended order of work

1. **W1** — two sentences in the release notes. It is the only finding that
   misinforms a user at the moment they decide whether their data is safe.
2. **W2** — a bound and two validation calls; prevents a silently corrupt total
   and permanently-muted reminders from one typed number.
3. **W3** — one §2.1 row and three comments; keeps the protocol the contract the
   code is written against.
4. **W4** — confirm on the Redmi, then one persisted slot or one late
   notification on the phone branch.
5. **W7**, **W5** — validation and two test calls; both are a few lines.
6. **W6** — lazy `MobileShell`; measure with `npm run build` before and after.
7. **W8** — release-day dependency re-check, with the four holds as before.

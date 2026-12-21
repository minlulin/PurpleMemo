> **Superseded (2026-12-21):** the FixWave sessions moved the release plan to 1.0.0 and schema v28. This document is kept as history.

# Purple Memo 0.9.0 and 1.0.0 — plan

Written 2026-12-14, after 0.8.0 published. This is the work between 0.8.0 and
the 1.0.0 release on **2027-01-01**. Two releases remain, not three.

## The shape

- **0.9.0 is the last change release.** Fixes and small completions only. No new
  feature, no schema change (stays v26), no sync-protocol change, no new
  dependency.
- **1.0.0 is the same code plus a written promise.** Build it from the commit
  that passed the device test. Change only the version, the notes and the
  README promise. Nothing new ships on the 1st.

Reason: the risk in a release lives in the diff, not in the version number. A
1.0.0 that adds work on its own release day has no time left to find its own
mistakes.

## Dates

| Date | Step | Owner |
|---|---|---|
| 2026-12-14 → 12-20 | The four code items below, on `dev` | agent |
| 2026-12-20 | `npm run verify:release` green, 0.9.0 built and published | agent |
| 2026-12-21 → 12-30 | Device pass on the Redmi, and the desktop update check | owner |
| 2026-12-30 | Freeze: `dev` takes no change except a data-loss or crash fix | both |
| 2026-12-31 | Version bump, notes, README promise, gate, build, publish 1.0.0 | agent |
| 2027-01-01 | Release day: publish, then API-verify the four assets | owner |

If the device pass finds a defect after 0.9.0 ships, the fix goes into 0.9.1 and
1.0.0 is built from 0.9.1. A 0.9.1 costs one day and keeps the rule above.

## 0.9.0 contents

### 1. Device pass list, run before 0.9.0 publishes (owner)

Four things are open in the docs and no test on this PC can cover them. Run
them on the Redmi against the 0.9.0 APK:

- predictive back with the real gesture, and the edge-to-edge insets
  (`docs/DESIGN_PREMIUM_PLAN.md`, "Still open").
- a real Keystore run with biometric unlock, and the home-screen widgets and
  the share sheet (`docs/GATE_LIMITS.md`, "Android is compiled, not
  exercised").
- reset → re-pair → re-adoption (open since the 0.3.0 pre-release findings).
- the desktop update check on a real install, from 0.8.0 to 0.9.0.

Result goes into the release report, not into a code change.

### 2. Refusal text in Burmese — DONE on `dev` (owner read still owed)

`docs/history/Ember_Audit.md` M10: about 38 `throw new Error("…")` sites in
`src/lib/` show English, and `errText` in `src/lib/errors.ts` translates only
keyed errors. A Burmese user reads English exactly when something fails.

- Move the sites a user can reach through the UI onto the existing keyed-error
  mechanism, high-traffic modules first: `src/lib/budget.ts`, `src/lib/trash.ts`,
  `src/lib/business.ts`, `src/lib/backup.ts`.
- Leave the rest and say so in the 1.0 notes rather than half-translating.
- Add no new key without its Burmese line: the catalogue parity tests already
  fail on a missing key.

Done when: a native read of the new Burmese sentences is done by the owner, and
the touched paths say the same thing in both locales.

### 3. Screen-reader fix in the two editors — DONE (fix in 0.8.0, guard in 0.9.0)

`docs/history/Ember_Audit.md` M11 said the Notes and Journal preview was
`aria-live="polite"` and re-rendered on every keystroke, so a screen reader
re-announced the whole document.

- **The fix already shipped in 0.8.0**, as P4-1 of
  `docs/history/Ember_Fix_Plan.md`: both previews are plain regions, and one
  hidden `role="status"` region per editor reads a settled message from
  `src/lib/useSettledMessage.ts` (800 ms after the last keystroke). No page code
  changed in 0.9.0.
- **What was missing was the guard**, and 0.9.0 added it:
  `src/pages/editor-announcement.test.ts` fails if either page grows an
  `aria-live` attribute, if the announcement stops coming from the shared hook,
  if a page renders a second hidden status region, if the word count becomes a
  live region, or if the hook loses its delay.
- Still unproven, and it stays unproven until someone listens: how the
  announcement sounds in a real screen reader. `docs/GATE_LIMITS.md` records
  that gap.

### 4. Remove the last "unfinished build" string (agent)

`budget.viewTodo` reads "the {view} view is part of the in-progress P3b build".
All six Budget views exist, so the fallback branch is unreachable — but the
string still ships in `src/lib/i18n/budget.ts` and `src/lib/i18n/budget.my.ts`.

- Delete the key from both catalogues, and the fallback branch in
  `src/pages/BudgetPage.tsx` (render nothing; the six views are exhaustive).

### 5. Dependency re-check, no dependency change — DONE 2026-12-14

`docs/RELEASE.md` step 1. Confirm each pin is still the max stable one, keep the
Tauri npm/crate major.minor parity that `check-versions` enforces, and leave the
duplicated crates recorded in `src-tauri/Cargo.toml` alone. A dependency move in
0.9.0 is a new risk with no user-visible gain.

What the re-check found (nothing was changed):

- **Held on purpose, not stale.** `@biomejs/biome` 2.5.15 (2.6.11 available: it
  reformats markdown and adds two React rules), `@noble/*` 2.4.0 (2.5.0: a
  crypto move in the last release before 1.0), and the Tauri npm packages that
  must stay on the crate's major.minor — `@tauri-apps/api` 2.12.5,
  `plugin-updater` 2.13.3, `plugin-dialog` 2.8.4. The crates cannot move first:
  `tauri` 2.13 needs `gtk-sys` 0.19 while the dialog plugin's `rfd` pins 0.18.
- **Patch drift only, and it stays.** `@tauri-apps/cli` 2.13.0→2.13.1,
  `@types/node` 26.6.11→26.6.12, `@vitejs/plugin-react` 6.3.0→6.3.1, `fflate`
  0.8.3→0.8.4, `vite` 8.4.0→8.4.2. None is a security fix; a patch bump on the
  compression and crypto path in the release before 1.0 buys nothing.
- **`cargo update --dry-run`** would move a large transitive set, including
  `wry` 0.57.0→0.58.2 and `zip` 4.6.1→9.9.0. That is a Tauri-line move, and
  `src-tauri/Cargo.toml` warns against a broad `cargo update` that changes three
  crates at once. It does not happen in 0.9.0.
- `npm run check:signing-key`, `check-versions` and both audits are green on the
  tree as pinned, so the release ships on exactly these versions.

### 6. Not in 0.9.0, and said plainly in the notes

- Speech-to-text and OCR stay **unmeasured** (`scripts/transcription-report.mjs`,
  `scripts/ocr-report.mjs` both print UNMEASURED on this machine). No language is
  promised, Burmese included.
- No water home-screen widget.
- Page redaction stays PNG-only.
- No new theme, no new module, no new navigation section.

## 1.0.0 contents

Only four things change:

1. **Version** in `package.json`, `src-tauri/tauri.conf.json`,
   `src-tauri/Cargo.toml` and `src-tauri/Cargo.lock` → `1.0.0`. The Android
   versionCode derives from it: 0.8.0 gave 8000, so 1.0.0 gives 10000, which
   installs over every 0.x build.
2. **`RELEASE_NOTES.md`**: heading `# Purple Memo 1.0.0`, a "What 1.0 means"
   section, and the schema named as v26 (`check-versions` fails the gate when the
   notes and `src-tauri/src/schema.rs` disagree).
3. **README**: a "What 1.0 promises" section — **DONE 2026-12-14** (written
   now, so the wording gets read before release day). Short and honest:
   - one offline database per machine, encrypted, no account and no cloud;
   - schema v26, forward-only: an older build refuses a newer database, and
     going back means restoring a backup taken before the upgrade;
   - a backup holds rows and photos, never the database key — export the key
     from Settings → Key export and keep it;
   - Windows 10/11 x64 with in-app updates; Android 8.0+ arm64-v8a sideloaded,
     no updater; Linux and macOS build from source only, no artifact.
4. **`docs/RELEASE.md`**: the step examples move to 1.0.0, and the 1.0 policy is
   recorded there — what a 1.0 patch may change and what needs 1.1.

## Gates

- 0.9.0 and 1.0.0 both go out from `npm run verify:release`, not `npm run
  verify`: the release form requires the advisory audit instead of skipping it.
- Re-read the accepted advisories before each build. Each carries the condition
  that ends it, and 1.0 should not inherit an entry nobody re-read.
- `check-android-apk` must print versionCode 9000 for 0.9.0 and 10000 for 1.0.0,
  the release certificate `D5F8786D…F2089`, and 0 undefined
  EVP/CRYPTO/OPENSSL symbols.
- The pre-push hook runs the gate again; both releases push `main`, `dev` and the
  tag in one push.

## After 1.0

`dev` takes only data-loss and crash fixes until a 1.1 is planned. A feature
waits for 1.1, so a 1.0.1 can always be cut from a known-good tree.

## Open questions for the owner

1. Item 2 above: translate the refusal paths, or disclose them in the 1.0 notes
   and defer to 1.1? My recommendation is to translate the four named modules and
   disclose the rest.
2. Does the README promise need a support line (how to report a problem) before
   1.0? There is none today.

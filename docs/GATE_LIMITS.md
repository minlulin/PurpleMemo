# What `npm run verify` does not prove

The gate is fail-closed for everything it can read: source text, the lockfiles,
the compiled crate, the built bundle. What it cannot read, it cannot pass. This
page lists those gaps in one place, so a green run is read as "these checks
passed" rather than "the app is correct". Reviewers should ask the questions
below directly instead of assuming the gate answered them.

Write down a new limit here when a check is added that deliberately does not
cover something, and keep the reason beside it.

## Interface behaviour

- **No rendered-component tests.** There is no jsdom, no testing-library and no
  `*.test.tsx`. Behaviour that only exists at render time — the `Dialog` focus
  trap, Escape handling, focus restore, form submit states — is pinned by
  reading source text (`i18n-jsx-guard.test.ts`, `raw-date-guard.test.ts`,
  `pages/hint-placement.test.ts`, `reset-gate.test.ts`) or not pinned at all.
  A source-shape test proves a pattern exists; it never proves the component
  behaves.
- **No runtime accessibility check.** `contrast.test.ts` checks colour pairs
  statically. Nothing measures heading order, focus visibility or screen-reader
  output while the app runs. The route heading and the window title are set in
  `App.tsx`, and `app.css` has a `@media (forced-colors: active)` block, but no
  test runs either in a real browser; Windows High Contrast Mode is checked by
  eye when someone remembers.

## Dependencies

- **The audit can be skipped.** `npm run verify` prints a skip line when
  `cargo-audit` is absent and still exits 0; only `npm run verify:release`
  requires it. A green push from a machine without the tool audited nothing.
- **An audit is a snapshot.** It proves what the advisory database held when it
  ran. Nothing in the repository notices a CVE published the next day, and there
  is no scheduled run between releases.
- **Accepted advisories are a decision, not a check.** `check-advisories`
  prints each entry with its reason and fails when the entry goes stale, but the
  reason itself is human judgement.

## Runtime and platform

- **The renderer is trusted.** `db_query`, `db_execute` and `backup_save_file`
  act for whatever calls them; a compromised webview would have the data
  access this design accepts for a single-user offline app (`docs/RELEASE.md`).
- **Android is compiled, not exercised.** `check:android` builds for
  `aarch64-linux-android` and `check-android-apk` reads a release APK and pins
  its signing certificate when one exists. Plain `verify` skips when the APK
  or Android toolchain is absent; `verify:release` makes both checks required.
  The platform-free blob codec and atomic wrapped-blob writer have host unit
  tests, but no emulator or device run covers the Keystore, notifications, the
  share sheet, the back gesture or a real pairing.
- **OCR is measured on rendered samples only.** The Windows built-in reader is
  wired behind the page-text seam and measured in `docs/OCR_MEASUREMENT.md`
  (100.0% on two rendered English pages, en-US recognizer only). No camera
  photograph, Burmese page or Android reader was measured, and the phone has
  no reader at all. The gate proves that page text lands in the search index
  and is cleared when its page is removed (real SQLite, schema's own
  triggers), but it does not run the reader, because the measurement needs
  samples only the owner can supply.
- **Sync is proven on loopback and in fixtures.** The harness exercises real
  crypto and real sockets on one machine; two phones on a real Wi-Fi network,
  with a captive portal or a sleeping device, are not covered.
- **Database encryption is proven with test keys.** The 0.7.0 fixture and the
  frozen fixtures cover the cipher round-trip; no test can hold a real user's
  key, so a real database is only checked by hand (`docs/RELEASE.md`).
- **One machine, one OS.** The gate runs on the release machine. macOS and Linux
  builds are not run here, and the credential store is exercised only on the
  platform that runs the gate.
- **No hosted CI.** Green means green on the machine that ran it. A clone that
  never armed `.githooks` cannot be distinguished from one that did, except by
  `check-hooks` failing.


## Release gate changes (1.0.0)

- **Fresh APK required under the release flag.** With `PM_RELEASE_GATE=1`, the
  release APK's mtime must be newer than the newest source file under `src`,
  `src-tauri/src` and `src-tauri/gen/android/app/src`; an older artefact fails
  as stale. Kotlin is therefore compiled by the build that produces the APK
  rather than by a separate gate step.
- **JNI method names, not only class names.** `check-jni-keeps` reads the
  bridge methods the Rust call sites ask for and fails when a kept class rule
  that names methods (without `*`) omits one.
- **Signing key fails closed under the release flag.** A missing key or Tauri
  CLI is a skip in plain `verify` and a failure when `PM_RELEASE_GATE=1`.
- **Accepted advisories expire.** Every `ACCEPTED` entry carries an `expires:`
  date and fails past it; `npm audit` also runs at high over dev dependencies.
- **No rendered-component tests.** The gate fails if any `*.test.tsx` exists,
  because no runner executes it before jsdom lands.
- **Cargo is locked.** `cargo test` and `cargo clippy` run with `--locked`.

# Purple Memo — Android distribution: sign, install, upgrade, roll back

Phase B, decision 12 in `docs/ANDROID_DESIGN.md`: the phone build ships as a
**signed APK, sideloaded, arm64-v8a only**. In-app updates stay desktop-only
(`docs/RELEASE.md`); the updater plugin is not linked into the mobile build, and
the phone never polls GitHub.

Everything here runs on the PurpleShade PC. Nothing in this document touches
the Redmi: the device steps are a checklist for its owner, and the x86_64
emulator cannot take the release APK at all (decision 11 — release is
arm64-v8a only).

## 1. One-time: create the signing key

The key is **not** in this repository and must never be. Keep it outside the
working tree (for example `%USERPROFILE%\android-keys\`), back up the `.jks`
*and* its passwords somewhere safe, and treat losing them as losing the upgrade
path: Android refuses to install an APK signed by a different key over an
existing one.

```bash
keytool -genkeypair -v \
  -keystore "$USERPROFILE/android-keys/purple-memo-release.jks" \
  -alias purple-memo \
  -keyalg RSA -keysize 4096 -validity 10000
```

Then point the Android project at it through the **gitignored**
`src-tauri/gen/android/key.properties` (the generated project's `.gitignore`
already excludes it):

```properties
storeFile=C:\\Users\\purpl\\android-keys\\purple-memo-release.jks
storePassword=<store password>
keyAlias=purple-memo
keyPassword=<key password>
```

Two facts about the generated project, so nobody hunts for them:

- `src-tauri/gen/android/app/build.gradle.kts` carries the `signingConfigs`
  block itself — the Tauri CLI does **not** read `key.properties`; an earlier
  version of this doc claimed it did, and following it produced an unsigned
  APK. The block loads the gitignored `src-tauri/gen/android/key.properties`
  when it exists and applies it to the release build type. With no
  `key.properties`, a release build is **unsigned** and must never be handed
  to a user.
- Release builds run R8 (`optimization { enable = true }`). The Rust side
  calls `ReminderBridge` and `SensitiveClipboard` by name over JNI, so
  `app/proguard-rules.pro` keeps both classes' public statics; without those
  keeps, reminders and sensitive clipboard copies fail silently in release.
- `key.properties` and any `*.jks`/`*.keystore` are ignored by git; a
  `git status` that shows either is a bug to fix before committing.

## 2. Build the signed release APK

The environment preamble (NDK bin on `PATH`, `CC_/AR_/RANLIB_` for the target,
the perl and `make` shims) is in `docs/ANDROID_TOOLCHAIN.md` — the same recipe
the debug build uses, with the compiler variables named for `aarch64`:

```bash
env CC_aarch64-linux-android=aarch64-linux-android24-clang \
    AR_aarch64-linux-android=llvm-ar \
    RANLIB_aarch64-linux-android=llvm-ranlib \
    npx tauri android build --apk --target aarch64
```

`app/build.gradle.kts` refuses any release build whose ABI list is not exactly
`arm64-v8a`, so `--target x86_64` fails at configuration time rather than
shipping an extra ABI. That refusal covers `assemble` and `build` too: both
package the release variant, and a name test for "Release" used to miss them,
which built the release with the template's default four ABIs. As a second,
structural line, the release build type excludes every other ABI directory from
packaging, so an invocation the request check cannot name — a Gradle
abbreviation such as `./gradlew assemb` — still cannot produce a four-ABI
release. The same file refuses to configure without `app/tauri.properties`: the
CLI regenerates it from the manifests before Gradle runs, and its absence would
otherwise declare `versionCode 1`, an APK no later release can install over.

Output:

```
src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release.apk
```

## 3. Verify before anyone installs it

This is a gate step, not a checklist: `npm run check:android-apk` runs inside
`npm run verify`, and it reads the artefact instead of trusting the command line
that produced it. It fails on

- an APK that is not signed, is signed with the Android **debug** key, or has
  more than one signer;
- any `lib/<abi>/` other than `arm64-v8a`, or a missing
  `lib/arm64-v8a/libpurple_memo_lib.so`;
- a `versionCode`/`versionName` that does not belong to the version in
  `package.json`, read through `app/tauri.properties` — the file the CLI
  regenerates on every build, so a stale one cannot hand over an old code;
- an undefined `EVP_`/`CRYPTO_`/`OPENSSL_`/`SSL_` dynamic symbol in
  `lib/arm64-v8a/libpurple_memo_lib.so`, read with the NDK's `llvm-readelf`.
  That is the failure class of 2026-11-18: the make shim archived `libcrypto.a`
  without its crypto/evp objects, the Rust cdylib linked anyway, and the phone
  was the first thing to notice with `dlopen: cannot locate symbol
  "EVP_MAC_fetch"`. The check is narrow on purpose — the libc/libm/liblog
  symbols a cdylib legitimately leaves to the loader are not failures. An APK
  must never be handed over unverified, so a machine with no `llvm-readelf` to
  find (`ANDROID_NDK_HOME`, the SDK's `ndk/*`, or a system `readelf`) fails
  closed instead of skipping this check.

It skips, with a line saying so, when no APK exists: that is the normal state of
a desktop checkout, and the gate stays green there. Pass `--apk <path>` (or set
`PM_ANDROID_APK`) to check an artefact somewhere else.

Two further Android steps run in the same gate, both about the build rather than
the artefact:

- `npm run check:android` compiles the Rust code for `aarch64-linux-android`,
  which is the only way `cfg(target_os = "android")` code is compiled before an
  APK build. It runs on a machine with the toolchain `docs/ANDROID_TOOLCHAIN.md`
  describes — the release machine has it for the build above anyway — and skips,
  naming the missing piece, on a checkout that cannot cross-compile.
- `npm run check:android-manifest` reads the committed
  `app/src/main/AndroidManifest.xml` and fails unless its `<uses-permission>`
  set is exactly `INTERNET`, `CAMERA`, `POST_NOTIFICATIONS`,
  `SCHEDULE_EXACT_ALARM`, `RECEIVE_BOOT_COMPLETED`, `RECORD_AUDIO` and
  `MODIFY_AUDIO_SETTINGS`. (The last two arrive together: Tauri's generated
  chrome client asks for both in one runtime request when the page starts
  recording, and Android denies a batch naming an undeclared permission.)
  A permission missing from
  the manifest makes a feature degrade silently instead of failing (CAMERA,
  2026-11-11, left the QR scan reporting that it could not reach a camera), and
  one that nothing needs is still granted to the WebView's origin.

On the release machine one command is the whole check, and its output is the
hand-off record — the signer, the certificate digest, the ABI set, the version,
the undefined-OpenSSL-symbol count (0 when the library is whole, beside the
number of undefined symbols scanned) and the APK's own SHA-256, to keep beside
`git rev-parse HEAD`:

```bash
npm run check:android-apk
```

The same facts by hand, if a dispute needs them:

```bash
APK=src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release.apk
$ANDROID_HOME/build-tools/37.0.0/apksigner verify --print-certs "$APK"
unzip -l "$APK" | grep -E "lib/.*/libpurple_memo_lib\.so"
```

**Reproducibility.** Two builds from the same commit use the same commands and
produce APKs with the same signing certificate and the same version code; the
file hashes may differ because AGP stamps build time into the archive. What is
reproducible, and what is checked here, is: the same source builds, the same key
signs, the signature verifies, and the ABI set is unchanged. Record the SHA-256
of the artefact you actually hand over, with its `git rev-parse HEAD`.

## 4. Install on the Redmi (owner's checklist)

Do these on the phone itself; the agent that wrote this document never touched
it.

- [ ] `adb -s 4c61bf7a install -r app-universal-release.apk` — or copy the APK to
      the phone and open it with the file manager, allowing "install unknown
      apps" for that file manager only.
- [ ] Launch **Purple Memo** once and complete first-run setup (PIN).
- [ ] Confirm **Settings → Diagnostics** shows the expected schema version and a
      non-zero database size.
- [ ] Confirm the phone's Keystore backing reads `TEE` (or `strongbox`), not
      `software` — the emulator is the software case.
- [ ] Create one reminder in the Tasks page, lock the phone, and confirm it
      notifies at the set time with the app closed.
- [ ] Turn the screen off and take a screenshot attempt from another app (or
      `adb shell screencap`) and confirm the app's content is blocked
      (`FLAG_SECURE`).

## 5. Upgrading an installed build

1. Bump the version in `package.json`, `src-tauri/tauri.conf.json` and
   `src-tauri/Cargo.toml` (they must agree — `npm run verify` checks this), then
   commit.
2. `npx tauri android build --apk --target aarch64` **with the same
   `key.properties`**. The Android `versionCode` comes from
   `tauri.properties`, which the CLI regenerates from the version, so the new
   APK has a higher code automatically.
3. `adb -s 4c61bf7a install -r app-universal-release.apk` — `-r` reinstalls and
   keeps the app's data.
4. Open the app: the PIN still works, records are intact, and the database
   migrates forward on first open (schema migrations are forward-only; see
   `docs/RELEASE.md`).

An upgrade signed with a **different** key fails with
`INSTALL_FAILED_UPDATE_INCOMPATIBLE`. The only way out is uninstalling (which
deletes the app's data) and restoring a backup — so keep one key.

## 6. Rolling back

Rollback is a deliberate, lossy operation on the phone; there is no in-app
downgrade.

- [ ] Take a **backup** first if the data matters (the desktop's backup covers
      the shared tables; the phone's own reminders and settings are
      device-local and are not part of it).
- [ ] `adb -s 4c61bf7a uninstall com.minlulin.purplememo` (or Settings → Apps →
      Purple Memo → Uninstall). This removes the database, the wrapped key and
      the Keystore entry — the next launch is a genuine first run.
- [ ] Install the older APK: `adb -s 4c61bf7a install app-universal-release.apk`.
- [ ] Complete first-run setup again and re-pair/re-import from the desktop.

A database created by a newer schema **cannot** be opened by an older binary —
`db::migration_step` refuses it by design, and the app fails closed with the
wipe/re-pair message rather than corrupting rows. That is why the rollback path
above starts with an uninstall: reinstalling an older APK over the newer data
does not roll the data back.

## 7. What is not covered

- **Play Store distribution** — not planned; sideload only for now.
- **Automatic updates on the phone** — none. The updater is desktop-only; the
  phone's Settings page says sync is off and offers no updater control.
- **Split APKs / app bundles** — a single universal APK per ABI, one file to
  hand over.
- **Older Android than 8.0 (API 26)** — not supported. `minSdk` is **26**
  (`src-tauri/gen/android/app/build.gradle.kts`), so a device running Android
  7.x or older refuses the APK at install time (decision 11; the pin landed in
  the Phase C build session, 2026-11-12).

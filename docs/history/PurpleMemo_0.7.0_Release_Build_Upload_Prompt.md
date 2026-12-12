# Prompt — PurpleMemo 0.7.0 release build + publish (PC agent)

Build and publish the signed 0.7.0 release from `main` (tag
`v0.7.0`, commit `2f17bdb`). Follow `docs/RELEASE.md` — it wins
on any conflict with this prompt.

## Steps

1. Pull `main`, confirm HEAD is `2f17bdb` and the version reads
   0.7.0 in `package.json`, `src-tauri/tauri.conf.json` and
   `src-tauri/Cargo.toml` (Android versionCode 7000).
2. Run `npm run verify` — must exit 0 before building anything.
   Report the JS and Rust test counts.
3. Build the signed Windows installer (updater key at
   `.keys/updater.key`, pubkey id `1F508CEF1FD5C297` — the trusted
   pair, do NOT generate a new one) and the universal release APK
   (keystore + `key.properties` already in place).
4. Verify: `check-android-apk` passes (cert `D5F8786D…F2089`,
   versionCode 7000, 0 undefined EVP/CRYPTO symbols); the
   installer `.sig` and `latest.json` (version 0.7.0,
   windows-x86_64 URL + signature) are produced.
5. Publish the GitHub release `v0.7.0` with exactly 4 assets:
   `Purple.Memo_0.7.0_x64-setup.exe`, its `.sig`, `latest.json`,
   `app-universal-release.apk`. Release notes from
   `RELEASE_NOTES.md` as written there.
6. Report back: verify counts, each asset's name + size + sha256,
   and the release URL. Stop and report on any failure — do not
   improvise around a red gate or a signing mismatch.

## Rules

- No version bump (already 0.7.0), no merge, no new tag, no CI.
- Do not touch `.keys/` contents beyond reading the trusted key.
- Device install/testing is the owner's, not yours.

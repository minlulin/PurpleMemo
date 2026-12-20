// The phone backup-export commands are a two-file contract like the biometric
// pair: the invoke sites in `android-backup.ts`, the command registrations in
// Rust, and the header/arg names both halves spell. TypeScript cannot check
// across that line, and a name that drifts only fails on the phone.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  BACKUP_EXPORT_CHUNK_BYTES,
  backupFileName,
  backupMimeType,
  exportBackupOnPhone,
} from "./android-backup.ts";

const moduleSrc = readFileSync(
  new URL("./android-backup.ts", import.meta.url),
  "utf8",
);
const driverSrc = readFileSync(
  new URL("../data/driver.ts", import.meta.url),
  "utf8",
);
const libSrc = readFileSync(
  new URL("../../src-tauri/src/lib.rs", import.meta.url),
  "utf8",
);
const rustSrc = readFileSync(
  new URL("../../src-tauri/src/mobile_backup.rs", import.meta.url),
  "utf8",
);
const kotlinSrc = readFileSync(
  new URL(
    "../../src-tauri/gen/android/app/src/main/java/com/minlulin/purplememo/BackupExportBridge.kt",
    import.meta.url,
  ),
  "utf8",
);

function invokedCommands(): string[] {
  return [...moduleSrc.matchAll(/invoke(?:<[^>]*>)?\(\s*"([a-z_]+)"/g)].map(
    (match) => match[1] ?? "",
  );
}

test("it invokes exactly the four mobile backup export commands", () => {
  assert.deepEqual(invokedCommands().sort(), [
    "mobile_backup_export_begin",
    "mobile_backup_export_cancel",
    "mobile_backup_export_chunk",
    "mobile_backup_export_finish",
  ]);
});

test("every invoked command is registered in lib.rs, and nothing else is", () => {
  const registered = [...libSrc.matchAll(/mobile_backup::([a-z_]+),/g)].map(
    (match) => match[1] ?? "",
  );
  assert.deepEqual(
    [...new Set(registered)].sort(),
    [...new Set(invokedCommands())].sort(),
    "registered mobile backup commands and invoke sites must match exactly",
  );
  assert.match(rustSrc, /pub fn mobile_backup_export_begin\(/);
  assert.match(rustSrc, /pub fn mobile_backup_export_chunk\(/);
  assert.match(rustSrc, /pub async fn mobile_backup_export_finish\(/);
  assert.match(rustSrc, /pub fn mobile_backup_export_cancel\(/);
});

test("the JS arguments match the Rust parameter names", () => {
  // Tauri maps camelCase JS keys onto snake_case Rust parameters; a rename on
  // either side would only fail when the user taps Export backup.
  assert.match(
    rustSrc,
    /fn mobile_backup_export_begin\(name: String, mime_type: String\)/,
  );
  assert.match(rustSrc, /fn mobile_backup_export_chunk\(data: String\)/);
  assert.match(
    rustSrc,
    /fn mobile_backup_export_finish\(\s*name: String,\s*mime_type: String,/,
  );
  assert.match(moduleSrc, /name: file\.name,\s*mimeType: file\.mimeType,/);
  assert.match(moduleSrc, /\{\s*data: bytesToB64\(chunk\),?\s*\}/);
});

test("a failed export cancels and removes the cached archive", () => {
  assert.match(
    moduleSrc,
    /async function cancelExport\(\): Promise<void> \{\s*await invoke\("mobile_backup_export_cancel"\)/,
  );
  // Only an export this call began is cancelled by it: a refused begin
  // (another export owns the cache) must not delete that export's archive.
  assert.match(
    moduleSrc,
    /catch \(error\) \{\s*if \(begun\) await cancelExport\(\);\s*throw error;\s*\}/,
  );
});

test("no sweep deletes an in-flight export archive", () => {
  // Kotlin: attach runs on every resume, so the leftover sweep is
  // once-per-process and never while the picker is up.
  assert.match(
    kotlinSrc,
    /if \(sweptOnce\.compareAndSet\(false, true\)\) \{\s*sweepCache\(/,
  );
  assert.match(
    kotlinSrc,
    /fun sweepCache\(context: Context\): Boolean \{\s*if \(busy\.get\(\)\) return false/,
  );
  // Rust: begin claims the cache (a second begin refuses), the boot sweep
  // skips an active export, and finish/cancel release the claim.
  assert.match(rustSrc, /if !EXPORT_GATE\.claim\(\)/);
  assert.match(
    rustSrc,
    /pub fn sweep_cache_at_boot\(\) \{[\s\S]*?if EXPORT_GATE\.is_active\(\) \{\s*return;/,
  );
  assert.match(rustSrc, /EXPORT_GATE\.release\(\);/);
});

test("the Kotlin bridge opens the chosen file in truncating mode", () => {
  assert.match(kotlinSrc, /openOutputStream\(uri, "wt"\)/);
  assert.doesNotMatch(kotlinSrc, /openOutputStream\(uri\)/);
});

test("the bridge class is named in Rust and kept in ProGuard by check-jni-keeps", () => {
  assert.match(
    rustSrc,
    /pub const BRIDGE: &str = "com\.minlulin\.purplememo\.BackupExportBridge"/,
  );
  assert.match(kotlinSrc, /object BackupExportBridge/);
  assert.match(kotlinSrc, /fun cacheDir\(\)/);
  assert.match(
    kotlinSrc,
    /fun save\(sourcePath: String, fileName: String, mimeType: String\)/,
  );
});

test("off the phone the helper answers unavailable without invoking", async () => {
  const outcome = await exportBackupOnPhone({
    name: "purple-memo-backup-2026-12-17.zip",
    mimeType: "application/zip",
    bytes: new Uint8Array([1, 2, 3]),
  });
  assert.equal(outcome, "unavailable");
});

test("file names and MIME types follow the desktop archive shapes", () => {
  assert.equal(
    backupFileName(false, "2026-12-17"),
    "purple-memo-backup-2026-12-17.zip",
  );
  assert.equal(
    backupFileName(true, "2026-12-17"),
    "purple-memo-backup-2026-12-17.pmbk",
  );
  assert.equal(backupMimeType(false), "application/zip");
  assert.equal(backupMimeType(true), "application/vnd.purplememo.backup");
  assert.equal(BACKUP_EXPORT_CHUNK_BYTES % 3, 0);
});

test("the mobile backup commands stay out of the driver's pinned command surface", () => {
  assert.doesNotMatch(
    driverSrc,
    /mobile_backup_export/,
    "driver.ts must not know about the mobile backup commands",
  );
});

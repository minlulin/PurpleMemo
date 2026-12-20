// Saving a backup archive on the phone through the system file picker.
//
// Raw IPC bodies are not supported on Android (Tauri answers JSON there), so
// the archive travels in base64 chunks through ordinary JSON invokes to
// `src-tauri/src/mobile_backup.rs`, which appends them to one cache file and
// hands the path to `BackupExportBridge.kt` (SAF create-document). The bridge
// copies the cache file to the destination the user picked and answers
// `saved`, `cancelled`, `failed` or `unavailable`.
//
// These commands deliberately do NOT go through `src/data/driver.ts`: that file
// is the pinned driver surface (`ipc.test.ts`), and `android-backup.test.ts`
// pins this command set instead — the same split the reminder and biometric
// commands use.

import { invoke } from "@tauri-apps/api/core";
import { isAndroidPlatform } from "./android-reminders.ts";
import {
  ENCRYPTED_BACKUP_EXTENSION,
  ENCRYPTED_BACKUP_MIME,
} from "./backupContainer.ts";
import { bytesToB64 } from "./crypto.ts";

/**
 * Raw archive bytes per chunk. 3 MiB is a multiple of 3, so every chunk's
 * base64 is unpadded except possibly the last one, and one JSON invoke stays
 * small enough for the phone's WebView bridge.
 */
export const BACKUP_EXPORT_CHUNK_BYTES = 3 * 1024 * 1024;

/** What one save through the system picker did. */
export type MobileBackupOutcome =
  | "saved"
  | "cancelled"
  | "failed"
  | "unavailable";

/** The archive's file name, matching the desktop save dialog's default. */
export function backupFileName(encrypted: boolean, today: string): string {
  const extension = encrypted ? ENCRYPTED_BACKUP_EXTENSION : "zip";
  return `purple-memo-backup-${today}.${extension}`;
}

/** The MIME type the picker records for the archive. */
export function backupMimeType(encrypted: boolean): string {
  return encrypted ? ENCRYPTED_BACKUP_MIME : "application/zip";
}

function boundOutcome(value: string): MobileBackupOutcome {
  return value === "saved" ||
    value === "cancelled" ||
    value === "failed" ||
    value === "unavailable"
    ? value
    : "failed";
}

/**
 * Drop the cache file after a failed export (FixWave Session 4). `finish`
 * deletes it in every outcome it reaches; if `begin`, a chunk or the finish
 * call itself throws, nothing else would remove the plaintext archive from
 * the app cache. Errors here are swallowed — the caller rethrows the original
 * failure, which is the one the user needs to see.
 */
async function cancelExport(): Promise<void> {
  await invoke("mobile_backup_export_cancel").catch(() => undefined);
}

/**
 * Save one archive on the phone. Non-Android callers get `unavailable` and no
 * invoke is made; the phone Settings screen is the only caller.
 */
export async function exportBackupOnPhone(file: {
  name: string;
  mimeType: string;
  bytes: Uint8Array;
}): Promise<MobileBackupOutcome> {
  if (!isAndroidPlatform()) return "unavailable";
  // Only an export THIS call began may be cancelled by it: `begin` is
  // refused while another export owns the cache file, and cancelling then
  // would delete that export's in-flight archive.
  let begun = false;
  try {
    await invoke("mobile_backup_export_begin", {
      name: file.name,
      mimeType: file.mimeType,
    });
    begun = true;
    for (
      let offset = 0;
      offset < file.bytes.byteLength;
      offset += BACKUP_EXPORT_CHUNK_BYTES
    ) {
      const chunk = file.bytes.subarray(
        offset,
        offset + BACKUP_EXPORT_CHUNK_BYTES,
      );
      await invoke("mobile_backup_export_chunk", { data: bytesToB64(chunk) });
    }
    const outcome = await invoke<string>("mobile_backup_export_finish", {
      name: file.name,
      mimeType: file.mimeType,
    });
    return boundOutcome(outcome);
  } catch (error) {
    if (begun) await cancelExport();
    throw error;
  }
}

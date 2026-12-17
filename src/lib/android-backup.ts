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
// pins this trio instead — the same split the reminder and biometric commands
// use.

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
 * Save one archive on the phone. Non-Android callers get `unavailable` and no
 * invoke is made; the phone Settings screen is the only caller.
 */
export async function exportBackupOnPhone(file: {
  name: string;
  mimeType: string;
  bytes: Uint8Array;
}): Promise<MobileBackupOutcome> {
  if (!isAndroidPlatform()) return "unavailable";
  await invoke("mobile_backup_export_begin", {
    name: file.name,
    mimeType: file.mimeType,
  });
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
}

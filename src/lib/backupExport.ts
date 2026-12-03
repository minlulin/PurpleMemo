// One export, shared by Settings → Backup and the "back up now" on Today:
// ask where to save, build the archive, write it, then record it as this
// device's last backup. The banner's button and the Settings button are then
// the same action, not two that could drift apart (one recording the backup
// and the other forgetting to).
//
// The dialog comes first: a cancelled save costs nothing, and the extension
// the user sees follows the password toggle rather than the export's result.

import { save } from "@tauri-apps/plugin-dialog";
import { backupRepo, settingsRepo } from "../data/app.ts";
import { ENCRYPTED_BACKUP_EXTENSION } from "./backupContainer.ts";
import type { LastBackupRecord } from "./backupHistory.ts";
import { todayLocal } from "./dates.ts";

/** One finished export, as the caller shows it. */
export interface ExportedBackup {
  /** The file the archive was written to. */
  path: string;
  rows: number;
  photos: number;
  /** Whether the archive was sealed with the password. */
  encrypted: boolean;
  /** The record as it was saved, so the caller can show the new age at once. */
  record: LastBackupRecord;
}

/**
 * Run one export and record it. `null` when the user cancelled the save
 * dialog — nothing was written, so nothing is recorded. Throws what the
 * export or the write threw; a failed *record* write is logged and
 * swallowed, because the backup IS on disk and telling the user otherwise
 * invites a second export over a good file.
 */
export async function exportBackupToFile(options: {
  /** Save dialog title, in the reader's language. */
  title: string;
  /** The name the save dialog shows for the filter. */
  filterName: string;
  /** Set to seal the archive; omitted for a plain zip. */
  password?: string;
}): Promise<ExportedBackup | null> {
  const extension =
    options.password === undefined ? "zip" : ENCRYPTED_BACKUP_EXTENSION;
  const path = await save({
    title: options.title,
    defaultPath: `purple-memo-backup-${todayLocal()}.${extension}`,
    filters: [{ name: options.filterName, extensions: [extension] }],
  });
  if (path === null) return null;
  const { bytes, summary, encrypted } = await backupRepo.exportBackup(
    options.password,
  );
  await backupRepo.saveBackupFile(path, bytes);
  const record: LastBackupRecord = {
    at: summary.exportedAt,
    rows: summary.rowCount,
    photos: summary.photoCount,
  };
  try {
    await settingsRepo.setLastBackup(record);
  } catch (e) {
    console.error("[backup] could not record the last backup", e);
  }
  return {
    path,
    rows: summary.rowCount,
    photos: summary.photoCount,
    encrypted,
    record,
  };
}

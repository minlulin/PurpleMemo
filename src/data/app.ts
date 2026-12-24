// Composition root of the data layer: the one production Tauri driver
// wired into the per-domain repositories. Pages import the repos from here —
// they never touch the driver or Tauri IPC directly.
//
// The SHELL's repos and the boot handshake live in `boot.ts` (audit M7), so a
// launch does not parse the notes, budget, gallery, backup and sync modules
// before the lock screen appears. This file keeps the rest for the page chunks,
// and re-exports the boot module's names so a page still has one import.

import { createAudioRepo } from "../lib/audio.ts";
import { createBackupRepo } from "../lib/backup.ts";
import { createBudgetRepo } from "../lib/budget.ts";
import { createBusinessRepo } from "../lib/business.ts";
import type { CalendarSource } from "../lib/calendar.ts";
import { type ContactInsert, insertContacts } from "../lib/contactImport.ts";
import { createContactsRepo } from "../lib/contacts.ts";
import { encodeCsvTemplate } from "../lib/csv.ts";
import { addDays, monthRange } from "../lib/dates.ts";
import { createDocumentsRepo } from "../lib/documents.ts";
import { createEntityLinksRepo } from "../lib/entityLinks.ts";
import { createExportsRepo } from "../lib/exports.ts";
import { createGalleryRepo } from "../lib/gallery.ts";
import { globalSearch, type SearchOptions } from "../lib/globalSearch.ts";
import { createJournalRepo } from "../lib/journal.ts";
import { createLoansRepo } from "../lib/loans.ts";
import { createMemoriesRepo } from "../lib/memories.ts";
import { mobileSearch } from "../lib/mobileSearch.ts";
import { databaseBytes } from "../lib/mobileSettings.ts";
import { createNotesRepo } from "../lib/notes.ts";
import {
  createDocumentTextRepo,
  loadDeviceOcrEngine,
  type OcrEngine,
} from "../lib/ocr.ts";
import { createSavedFiltersRepo } from "../lib/savedFilters.ts";
import { createShoppingRepo } from "../lib/shopping.ts";
import { createMobilePairingRepo } from "../lib/sync/mobilePairing.ts";
import { holdsLocalData } from "../lib/sync/pairingWarning.ts";
import { createSyncRepo } from "../lib/sync/syncSession.ts";
import { insertTasks, type TaskInsert } from "../lib/taskImport.ts";
import { createTranscriptionRepo } from "../lib/transcription.ts";
import { convertVoiceCapture, type VoiceCapture } from "../lib/voiceCapture.ts";
import { dailyGoalMl } from "../lib/water.ts";
import {
  driver,
  habitsRepo,
  inboxRepo,
  tasksRepo,
  trashRepo,
  vaultRepo,
  waterRepo,
} from "./boot.ts";

// One import for a page: everything the shell owns is re-exported here.
export {
  BOOT_WAIT_TIMEOUT_MS,
  ensurePairedPhoneReachableNow,
  forgetPinnedPeer,
  habitsRepo,
  healthRepo,
  inboxRepo,
  lastPairedPhoneOutcome,
  localDeviceId,
  pairedPhoneReachabilityEnabled,
  pairingRepo,
  publishUiLocale,
  readBootStatus,
  retryBoot,
  settingsRepo,
  tasksRepo,
  trashRepo,
  vaultRepo,
  waitForBoot,
  waterRepo,
} from "./boot.ts";

export const notesRepo = createNotesRepo(driver, trashRepo);
/** A note's page text (derived from its photos, kept on this device). */
export const documentTextRepo = createDocumentTextRepo(driver);
/**
 * The device's text reader, or the refusing engine when this device has none
 * (Android today). Bound here so the card never touches the driver or IPC.
 */
export function loadOcrEngine(): Promise<OcrEngine> {
  return loadDeviceOcrEngine(driver);
}
/** A note's pages, in attach order, and the photo library's budget. */
export const documentsRepo = createDocumentsRepo(driver);
export const journalRepo = createJournalRepo(driver, trashRepo);
export const budgetRepo = createBudgetRepo(driver);
export const businessRepo = createBusinessRepo(driver);
export const loansRepo = createLoansRepo(driver);
export const savedFiltersRepo = createSavedFiltersRepo(driver);

/**
 * The tasks CSV import's batch write, bound to the one driver here.
 *
 * `insertTasks` takes a driver so its one-batch/rollback contract is unit
 * tested; pages never touch the driver themselves, so this is the seam they
 * call instead of importing the driver or building a second one.
 */
export function insertImportedTasks(rows: TaskInsert[]): Promise<void> {
  return insertTasks(driver, rows);
}

/**
 * Convert a voice capture: the inbox's own claim, then the clips it carries.
 *
 * Bound here because the two halves live in different libraries and the batch
 * needs THE driver: a page calling this never touches IPC directly.
 */
export function convertVoiceCaptureHere(capture: VoiceCapture) {
  return convertVoiceCapture(driver, inboxRepo, capture);
}

/** The contacts CSV import's batch write, bound to the same one driver. */
export function insertImportedContacts(rows: ContactInsert[]): Promise<void> {
  return insertContacts(driver, rows);
}

/**
 * Write a CSV import template (UTF-8 with BOM) through Rust's atomic export
 * file writer — `<a href="data:... " download>` is blocked by `navigation.rs`.
 */
export function saveCsvTemplate(
  path: string,
  templateCsv: string,
): Promise<void> {
  return driver.saveExportFile(path, encodeCsvTemplate(templateCsv));
}

export const shoppingRepo = createShoppingRepo(driver);
export const contactsRepo = createContactsRepo(driver, trashRepo);
export const entityLinksRepo = createEntityLinksRepo(driver);
export const exportsRepo = createExportsRepo(driver, {
  notes: notesRepo,
  loans: loansRepo,
});
export const memoriesRepo = createMemoriesRepo(driver, trashRepo);
export const galleryRepo = createGalleryRepo(driver);
/** Voice notes: clips stored through the gallery, counted in the same budget. */
export const audioRepo = createAudioRepo(driver, galleryRepo);
/** The words taken from a note's recordings (derived, device-local, indexed). */
export const transcriptionRepo = createTranscriptionRepo(driver);
/**
 * The backup repo, wired to the vault (J5). `importBackup` replaces every
 * table, so the vault's in-memory `CryptoKey` cache — whose keys belong to
 * rows that are about to be gone — must die with them. The hook runs at the
 * top of `importBackup`, before the first write, so the invalidation holds
 * for EVERY caller of `importBackup`, not only the Settings confirm step
 * (which already reloads). Declared after `vaultRepo` because the hook
 * names it.
 */
export const backupRepo = createBackupRepo(driver, {
  onBeforeImport: () => vaultRepo.lockVault(),
});
/** The phone's side of pairing: redeem, wire, then pin (§11.6.1, Session 7 T2). */
export const mobilePairingRepo = createMobilePairingRepo(driver);
export const syncRepo = createSyncRepo(driver);

/**
 * Whether this phone holds records of its own — the third fact behind the line
 * the pairing card shows before Trust (F1 Task 2). Bound here for the same
 * reason as every other read: the component never holds the driver, and the
 * question itself is answered in `lib/sync/pairingWarning.ts`, where a fresh
 * install's shipped seeds are subtracted instead of counted.
 */
export function phoneHoldsLocalData(): Promise<boolean> {
  return holdsLocalData(driver);
}

export function searchWorkspace(input: string, options?: SearchOptions) {
  return globalSearch(driver, input, options);
}

/**
 * The phone's search, scoped to its allowlist (`lib/mobileSearch.ts`). Bound to
 * the same one driver here so no component ever holds the driver itself; the
 * allowlist is applied inside the query, not to its results.
 */
export function searchMobileWorkspace(
  input: string,
  options?: Omit<SearchOptions, "types"> & { types?: readonly string[] },
) {
  return mobileSearch(driver, input, options);
}

/**
 * The database facts the phone's Settings screen reports.
 *
 * Read from SQLite's own counters rather than by touching a file: the driver
 * is the only thing that may talk to the database, and `page_count *
 * page_size` is the size SQLite itself believes it occupies. Nothing here is
 * user data, and an unreadable counter answers zero rather than failing the
 * whole screen.
 */
export interface MobileDiagnostics {
  schemaVersion: number;
  databaseBytes: number;
}

/**
 * One month's calendar rows, read together: open tasks, the month's journal
 * days, its check-ins, money by day, water and the goal in force.
 *
 * Both the desktop calendar and the phone's paint from this, so the two
 * surfaces cannot load a different range or compute a different total.
 * `monthRange`'s `to` is exclusive; its last day ends the water window.
 */
export async function calendarMonthSource(
  yearMonth: string,
): Promise<CalendarSource> {
  const { from, to } = monthRange(yearMonth);
  const lastDay = addDays(to, -1);
  const dayCount = Number(lastDay.slice(8, 10));
  const [tasks, journalDates, habitCheckIns, money, water, settings] =
    await Promise.all([
      tasksRepo.listTasks(),
      journalRepo.datesInMonth(yearMonth),
      habitsRepo.checkInsInRange(from, to),
      budgetRepo.dailyMoneyTotals(from, to),
      waterRepo.dailyTotals(dayCount, lastDay),
      waterRepo.settings(),
    ]);
  return {
    tasks,
    journalDates,
    habitCheckIns,
    money,
    water,
    waterGoalMl: dailyGoalMl(settings),
  };
}

export async function readMobileDiagnostics(): Promise<MobileDiagnostics> {
  const [version] = await driver.query<{ user_version: number }>(
    "PRAGMA user_version",
  );
  // The table-valued forms, not `PRAGMA page_size`: under SQLCipher the
  // pragma's column is named `cipher_page_size` and comes back as a string,
  // so the plain pragma read "0 B" while the database was 384 KB. These forms
  // keep the documented column names and are parsed with `Number`.
  const [pages] = await driver.query<{ page_count: number | string }>(
    "SELECT page_count FROM pragma_page_count",
  );
  const [size] = await driver.query<{ page_size: number | string }>(
    "SELECT page_size FROM pragma_page_size",
  );
  return {
    schemaVersion: Number(version?.user_version ?? 0),
    databaseBytes: databaseBytes(
      Number(pages?.page_count ?? 0),
      Number(size?.page_size ?? 0),
    ),
  };
}

// Settings repository: typed access to the key-value
// `settings` table. Values are stored as JSON text; this module is the only
// place that knows the key names.

import type { BatchStatement, DataDriver } from "../data/driver.ts";
import { type LastBackupRecord, parseLastBackup } from "./backupHistory.ts";
import { isLocale, type Locale } from "./i18n.ts";
import {
  type NotesViewMode,
  parseCollectionsCollapsed,
  parseViewMode,
} from "./notesView.ts";
import { parseReachableSetting } from "./sync/durablePairing.ts";
import {
  parseRememberedEndpoints,
  type RememberedEndpoints,
  withoutRememberedEndpoint,
  withRememberedEndpoint,
} from "./sync/rememberedEndpoint.ts";
import { parsePrompts, type TemplateKind } from "./templates.ts";
import type { SettingRow } from "./types.ts";

export const SETTING_KEYS = {
  theme: "theme",
  locale: "locale",
  onboardingDismissed: "onboarding_dismissed",
  pinHash: "pin_hash",
  securityQuestion: "security_question",
  securityAnswerHash: "security_answer_hash",
  /**
   * The vault's own marker/verifier rows. They live here because this module
   * is the only place that knows key names; `vault.ts`
   * re-exports them under its longer-standing names.
   */
  vaultSetup: "vault_setup",
  vaultVerify: "vault_verify",
  /**
   * The vault's PASSWORD generation (§12.3, Stage 3): 1 when the vault is set
   * up, +1 at every password change. Deliberately not the §10 data generation
   * (`sync_state.data_generation`) — a different counter, a different line.
   */
  vaultGeneration: "vault_generation",
  /**
   * Prefix of the durable photo-cleanup records gallery.ts writes. The value
   * is the one already stored in existing databases — renaming it would hide
   * every record written by an older build and orphan those files.
   */
  photoCleanupPrefix: "gallery.pendingPhotoFile.",
  autoLockMinutes: "auto_lock_minutes",
  notificationPreview: "notification_preview",
  closeToTray: "close_to_tray",
  /** Whether the paired phone may stay connected while this app runs
   * (durable pairing). DEVICE-LOCAL in `backup.ts`: it grants the network
   * reachability of THIS machine, so a restore must not switch it on. */
  pairedPhoneReachable: "paired_phone_reachable",
  /**
   * The journal prompts the writer edited (`templates.ts`), one JSON array.
   * An absent row shows the built-in set; an empty array means they removed
   * every prompt. Ordinary preferences of this installation, like the theme
   * — `settings` never syncs, so a phone and a desktop may differ.
   */
  journalPrompts: "journal_prompts",
  /** The note prompts, with the same contract as `journalPrompts`. */
  notePrompts: "note_prompts",
  notesViewMode: "notes_view_mode",
  notesCollectionsCollapsed: "notes_collections_collapsed",
  /**
   * The last successful export this device made (`backupHistory.ts`).
   * DEVICE-LOCAL in `backup.ts`: a backup is a fact about this machine's
   * files, so neither an export nor a restore may carry another machine's
   * claim about when it was last protected.
   */
  lastBackupAt: "last_backup_at",
  /**
   * Whether this phone offers its fingerprint/face prompt beside the app PIN.
   * DEVICE-LOCAL in `backup.ts`: it is a fact about this handset's sensor, not
   * about the library, so a backup must not carry it and a restore must not
   * turn it on.
   */
  biometricUnlock: "biometric_unlock",
  /**
   * Water reminder settings (schema v15). Ordinary preferences of this
   * installation, like the theme: the `settings` table never syncs, so a phone
   * and a desktop may pace themselves differently. `water.ts` owns their
   * meaning and their validation.
   */
  waterWeightKg: "water_weight_kg",
  waterHotClimate: "water_hot_climate",
  waterGoalOverrideMl: "water_goal_override_ml",
  waterCupSizeMl: "water_cup_size_ml",
  waterWakeStart: "water_wake_start",
  waterWakeEnd: "water_wake_end",
  waterIntervalHours: "water_interval_hours",
  waterRemindersEnabled: "water_reminders_enabled",
  /**
   * The pace slot this device last showed a water notification for
   * (`water_reminder_last_slot`). DELIVERY state, not a preference —
   * DEVICE-LOCAL in `backup.ts` like `last_backup_at`. It lives outside the
   * reminder effect on purpose: the effect re-runs on every lock/unlock, and
   * a closure-local marker would let the same overdue slot notify again.
   */
  waterLastReminderSlot: "water_reminder_last_slot",
  /**
   * The medicine reminder's own switch (Batch 5, Session 3), separate from the
   * water one: a person may want to be nudged about a dose and not about a
   * glass of water. Absent reads as on, like every other unset switch here.
   */
  medRemindersEnabled: "med_reminders_enabled",
  /**
   * The dose slot this device last showed a medicine notification for
   * (`med_reminder_last_slot`). DELIVERY state, DEVICE-LOCAL in `backup.ts` for
   * the same reason as the water slot: a restored copy must not silence the
   * first reminder on a machine that never saw one. The slot is the medicine
   * and the instant shown, so a snooze — which moves the instant — shows once
   * more, and only once.
   */
  medLastReminderSlot: "med_reminder_last_slot",
  /**
   * The medicine slots the phone's alarms already showed, or its fallback pass
   * already covered (`med_notified_slots`). DELIVERY state, DEVICE-LOCAL in
   * `backup.ts`: the whole day is armed at once, so one slot is not enough to
   * remember which doses on the phone have already been announced.
   */
  medNotifiedSlots: "med_notified_slots",
  /**
   * The address each pinned desktop was last reached at (F7), as one JSON map
   * `{ [desktopDeviceId]: endpoint }`. DEVICE-LOCAL in `backup.ts`: it names a
   * place on THIS phone's network, so neither a backup nor a restore may carry
   * another machine's address.
   */
  syncEndpoints: "sync_endpoints",
} as const;

// Four themes (Phase 4, docs/DESIGN_PREMIUM_PLAN.md). Midnight, Forest, Sepia
// and Clean were full token sets that drifted from the core palette; a stored
// value of one of them now reads as null and the shell falls back to dark,
// which `getTheme` already did for any unknown value. `ember` is an accent
// swap on the dark base, so it adds no second palette to keep in step.
export type Theme = "dark" | "light" | "oled" | "ember";

export interface ThemeOption {
  value: Theme;
  /** i18n key suffix: rendered under `settings.*` on desktop and under
   *  `mobile.settings.*` on mobile, so one definition serves both pickers. */
  key: string;
}

export const THEMES: readonly ThemeOption[] = [
  { value: "dark", key: "themeDark" },
  { value: "light", key: "themeLight" },
  { value: "oled", key: "themeOled" },
  { value: "ember", key: "themeEmber" },
] as const;

/**
 * The one upsert for this table, as a batch statement.
 *
 * `setJSON`, `setManyJSON` and the batch writers in `gallery.ts` used to spell
 * this INSERT out four times, which is how one copy
 * drifted from the others. `value` is the raw stored text — JSON for typed
 * settings, a bare string for the photo-cleanup records.
 */
export function settingsUpsertStatement(
  key: string,
  value: string,
): BatchStatement {
  return {
    sql: `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    params: [key, value],
  };
}

export function createSettingsRepo(driver: DataDriver) {
  return {
    async getJSON<T>(key: string): Promise<T | null> {
      const raw = await this.getRaw(key);
      if (raw === undefined) return null;
      try {
        return JSON.parse(raw) as T;
      } catch {
        return null;
      }
    },

    /**
     * The raw stored value: `undefined` when the row does not exist, the
     * unparsed string when it does.
     *
     * `getJSON` deliberately collapses "no row" and "unparseable JSON" into a
     * single `null`, which is fine for ordinary settings but NOT for the lock
     * shell: `classifyPin` must be able to tell a PIN that was never set
     * (first-run setup is allowed) from one that is stored but unreadable
     * (setup must be refused).
     */
    async getRaw(key: string): Promise<string | undefined> {
      const rows = await driver.query<SettingRow>(
        "SELECT key, value FROM settings WHERE key = ?",
        [key],
      );
      return rows[0]?.value;
    },

    async setJSON(key: string, value: unknown): Promise<void> {
      const stmt = settingsUpsertStatement(key, JSON.stringify(value));
      await driver.execute(stmt.sql, stmt.params);
    },

    /**
     * Store a value that is already text — no JSON encoding. Used by the
     * photo-cleanup records, whose value is a file path.
     */
    async setRaw(key: string, value: string): Promise<void> {
      const stmt = settingsUpsertStatement(key, value);
      await driver.execute(stmt.sql, stmt.params);
    },

    /**
     * Every row under `prefix`, key ascending.
     *
     * A prefix scan is not a setting anyone looks up by name, so the SQL stays
     * here with the key names instead of in the caller.
     */
    async listByPrefix(prefix: string): Promise<SettingRow[]> {
      return driver.query<SettingRow>(
        "SELECT key, value FROM settings WHERE key LIKE ? ORDER BY key",
        [`${prefix}%`],
      );
    },

    /** Atomically update related settings values. */
    async setManyJSON(
      entries: { key: string; value: unknown }[],
    ): Promise<void> {
      await driver.batch(
        entries.map(({ key, value }) =>
          settingsUpsertStatement(key, JSON.stringify(value)),
        ),
      );
    },

    async remove(key: string): Promise<void> {
      await driver.execute("DELETE FROM settings WHERE key = ?", [key]);
    },

    // -- Typed helpers -----------------------------------------------------------
    /**
     * The stored appearance — one of the seven theme values, else `null` (M4).
     *
     * `getJSON` parses ANY JSON: `{}`, `true` and `"blue"` all come back as
     * values, and the shell's fallback is nullish (`theme ?? "dark"`), so a
     * parseable non-theme row used to sail through and get rendered as a
     * React child — "Objects are not valid as a React child" unmounted the
     * whole root — while an unknown string silently bypassed the "dark"
     * default. Absent, unparseable and non-theme values all normalise to
     * `null`, the documented fallback: the caller applies its own default.
     */
    async getTheme(): Promise<Theme | null> {
      const value = await this.getJSON<unknown>(SETTING_KEYS.theme);
      return (THEMES as readonly { value: Theme }[]).some(
        (o) => o.value === value,
      )
        ? (value as Theme)
        : null;
    },

    async setTheme(theme: Theme): Promise<void> {
      await this.setJSON(SETTING_KEYS.theme, theme);
    },

    /** Presentation language only; domain rows are never rewritten. */
    async getLocale(): Promise<Locale | null> {
      const stored = await this.getJSON<string>(SETTING_KEYS.locale);
      return isLocale(stored) ? stored : null;
    },

    async setLocale(locale: Locale): Promise<void> {
      await this.setJSON(SETTING_KEYS.locale, locale);
    },

    /**
     * The first-run guide is dismissed and never shown again. Only the
     * dismissal is persisted — the guide itself is static copy.
     */
    async getOnboardingDismissed(): Promise<boolean> {
      return (
        (await this.getJSON<boolean>(SETTING_KEYS.onboardingDismissed)) === true
      );
    },

    async setOnboardingDismissed(dismissed: boolean): Promise<void> {
      await this.setJSON(SETTING_KEYS.onboardingDismissed, dismissed);
    },

    /**
     * The saved prompt list for one kind, or `null` when none was saved.
     *
     * `null` and `[]` mean different things here (`templates.ts` explains
     * why): absent shows the built-ins, empty shows none.
     */
    async getPrompts(kind: TemplateKind): Promise<string[] | null> {
      return parsePrompts(
        await this.getJSON<unknown>(
          kind === "journal"
            ? SETTING_KEYS.journalPrompts
            : SETTING_KEYS.notePrompts,
        ),
      );
    },

    /** Replace one kind's prompt list with the writer's own. */
    async setPrompts(kind: TemplateKind, prompts: string[]): Promise<void> {
      await this.setJSON(
        kind === "journal"
          ? SETTING_KEYS.journalPrompts
          : SETTING_KEYS.notePrompts,
        prompts,
      );
    },

    async getAutoLockMinutes(): Promise<number | null> {
      return this.getJSON<number>(SETTING_KEYS.autoLockMinutes);
    },

    async setAutoLockMinutes(minutes: number): Promise<void> {
      await this.setJSON(SETTING_KEYS.autoLockMinutes, minutes);
    },

    /**
     * Whether OS notifications may carry reminder text. Default OFF.
     *
     * `=== true` is deliberate: a fresh install, an install that predates the
     * key, and an unreadable row all answer "no content" — the private
     * direction. A privacy default that depends on a migration having run is
     * not a default.
     */
    async getNotificationPreview(): Promise<boolean> {
      return (
        (await this.getJSON<boolean>(SETTING_KEYS.notificationPreview)) === true
      );
    },

    async setNotificationPreview(enabled: boolean): Promise<void> {
      await this.setJSON(SETTING_KEYS.notificationPreview, enabled);
    },

    /**
     * Whether closing the window hides Purple Memo to the system tray instead
     * of quitting it. Default ON — the inverted sibling of the preview
     * default: this flag guards "the reminder poll keeps running", so a
     * missing row (every install that predates the key), a corrupt row and an
     * unreadable row must all keep today's behaviour without a migration.
     *
     * `!== false` is deliberate: only an explicit JSON `false` turns it off.
     * The Rust close handler (`close_to_tray_enabled` in `src-tauri/src/lib.rs`)
     * parses the same raw row with the same rule — the two must never disagree
     * about what "absent" means.
     */
    async getCloseToTray(): Promise<boolean> {
      return (await this.getJSON<boolean>(SETTING_KEYS.closeToTray)) !== false;
    },

    async setCloseToTray(enabled: boolean): Promise<void> {
      await this.setJSON(SETTING_KEYS.closeToTray, enabled);
      // D1: Rust's close handler keeps this decision in memory, because it
      // runs on the event loop where the connection lock is held for whole
      // operations. Publishing here is what makes the toggle apply to the very
      // next close; the row is already written, so a delivery failure is
      // reported but cannot lose the setting — the next boot reads it back.
      await driver.syncCloseToTray?.(enabled);
    },

    /**
     * Whether the paired phone may stay connected while this app runs
     * (durable pairing). A missing row is ON — every install that predates the
     * key inherits the durable default without a migration — but a row that
     * exists and cannot be read as `true`/`false` is OFF: an unreadable
     * setting must not be what opens a port on the local network (audit R7).
     * Rust's window-close handler reads this decision from memory (the
     * `paired_reachable_set` mirror, same contract as `close_to_tray_set`), and
     * the lock and background paths read it through this repo when deciding
     * whether to close the pairing port at all.
     */
    async getPairedPhoneReachable(): Promise<boolean> {
      // `getRaw`, not `getJSON`: the latter collapses "no row" and "corrupt
      // row" into one null, and only the first of those means ON.
      return parseReachableSetting(
        await this.getRaw(SETTING_KEYS.pairedPhoneReachable),
      );
    },

    async setPairedPhoneReachable(enabled: boolean): Promise<void> {
      await this.setJSON(SETTING_KEYS.pairedPhoneReachable, enabled);
      // D1-style mirror: the row is written first, so a delivery failure is
      // reported but cannot lose the setting — the next boot reads it back.
      await driver.syncPairedReachable?.(enabled);
    },

    /**
     * The Notes editor view mode (Edit | Split | Read). Default SPLIT —
     * the side-by-side layout the app shipped with, so an absent row, a
     * corrupt row and a pre-view-mode install all land on today's behaviour.
     * Parsing lives in `notesView.ts` so the fallback is unit-tested pure.
     */
    async getNotesViewMode(): Promise<NotesViewMode> {
      return parseViewMode(
        await this.getJSON<unknown>(SETTING_KEYS.notesViewMode),
      );
    },

    async setNotesViewMode(mode: NotesViewMode): Promise<void> {
      await this.setJSON(SETTING_KEYS.notesViewMode, mode);
    },

    /** Whether the Collections sidebar was collapsed by the writer. */
    async getNotesCollectionsCollapsed(): Promise<boolean> {
      return parseCollectionsCollapsed(
        await this.getJSON<unknown>(SETTING_KEYS.notesCollectionsCollapsed),
      );
    },

    async setNotesCollectionsCollapsed(collapsed: boolean): Promise<void> {
      await this.setJSON(SETTING_KEYS.notesCollectionsCollapsed, collapsed);
    },

    /**
     * The last successful export, or `null` when there is none to trust — no
     * row yet, or a row that is not the shape `backupHistory.ts` writes. Both
     * mean the same thing to the reader: this device has no backup history it
     * can vouch for, which is what the warning says.
     */
    async getLastBackup(): Promise<LastBackupRecord | null> {
      return parseLastBackup(
        await this.getJSON<unknown>(SETTING_KEYS.lastBackupAt),
      );
    },

    /** Record one successful export — written once the file is on disk. */
    async setLastBackup(record: LastBackupRecord): Promise<void> {
      await this.setJSON(SETTING_KEYS.lastBackupAt, record);
    },

    /**
     * Whether the lock screen may show the phone's biometric prompt. Default
     * OFF.
     *
     * `=== true` is deliberate: a fresh install, a desktop (where the prompt
     * does not exist), and an install that predates the key all answer "no".
     * Turning it on is a deliberate act behind the current PIN, so anything
     * short of a recorded `true` must not offer the shortcut.
     */
    async getBiometricUnlock(): Promise<boolean> {
      return (
        (await this.getJSON<boolean>(SETTING_KEYS.biometricUnlock)) === true
      );
    },

    async setBiometricUnlock(enabled: boolean): Promise<void> {
      await this.setJSON(SETTING_KEYS.biometricUnlock, enabled);
    },

    /**
     * Every remembered sync address (F7). A missing, corrupt or hand-edited row
     * reads as an empty map — the card then asks for a pairing code, which is
     * exactly the behaviour before this setting existed.
     */
    async getSyncEndpoints(): Promise<RememberedEndpoints> {
      return parseRememberedEndpoints(
        await this.getJSON<unknown>(SETTING_KEYS.syncEndpoints),
      );
    },

    /**
     * Remember one peer's address after a flow reached it.
     *
     * Called only on success: a desktop that is closed must not erase the
     * address that worked last time, or the next sync would need a fresh scan
     * for no reason at all.
     */
    async rememberSyncEndpoint(
      desktopDeviceId: string,
      endpoint: string,
    ): Promise<void> {
      const endpoints = withRememberedEndpoint(
        await this.getSyncEndpoints(),
        desktopDeviceId,
        endpoint,
      );
      await this.setJSON(SETTING_KEYS.syncEndpoints, endpoints);
    },

    /**
     * Forget the remembered address for one desktop (durable pairing) — the
     * “Forget this desktop” act on the phone. A stale address that is never
     * dialed is worse than a missing one: it fails for a reason the person
     * cannot see, after they deliberately unpaired.
     */
    async forgetSyncEndpoint(desktopDeviceId: string): Promise<void> {
      const endpoints = withoutRememberedEndpoint(
        await this.getSyncEndpoints(),
        desktopDeviceId,
      );
      await this.setJSON(SETTING_KEYS.syncEndpoints, endpoints);
    },

    /**
     * Write the DB encryption key to `path` for the Settings key-export step
     *. The UI copies nothing and holds nothing: the key is read,
     * written and dropped inside Rust, so it never reaches this process. The
     * key still never goes into the backup zip.
     */
    async saveDatabaseKeyFile(path: string): Promise<void> {
      await driver.saveDbKeyFile(path);
    },
  };
}

// Settings page: theme, PIN + security question change, auto-lock
// window, vault entry point, encryption key export, backup & restore, about.
// No accounts, no sync, no cloud settings — they never exist
// The PIN change verifies the current PIN first and re-hashes with
// PBKDF2-SHA256 (600k); the PIN itself is never stored.
// Backup exports/imports a zip of all data + photos — the encryption
// key is never inside it; a password optionally seals that zip in its own
// container (.pmbk); import replaces ALL current data, so the UI confirms
// before applying and reloads afterwards.

import { save } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useRef, useState } from "react";
import { ConfirmButton } from "../components/ConfirmButton.tsx";
import { HelpTip } from "../components/HelpTip.tsx";
import {
  IconArrowRight,
  IconDownload,
  IconFilter,
  IconMoon,
  IconSettings,
  IconSpinner,
  IconSun,
  IconUpload,
} from "../components/icons.tsx";
import { PairingPanel } from "../components/PairingPanel.tsx";
import { TemplatesSection } from "../components/TemplatesSection.tsx";
import { useToast } from "../components/Toast.tsx";
import { useLocale, usePlural, useT } from "../components/useTranslation.ts";
import { WaterSettingsSection } from "../components/WaterSettingsSection.tsx";
import {
  backupRepo,
  ensurePairedPhoneReachableNow,
  forgetPinnedPeer,
  lastPairedPhoneOutcome,
  pairingRepo,
  publishUiLocale,
  settingsRepo,
} from "../data/app.ts";
import { factoryReset, type SafetyCopyInfo } from "../data/driver.ts";
import {
  AUTO_LOCK_CHOICES,
  classifyPin,
  MIN_PIN_LENGTH,
  pinChangeProblem,
  pinStateProblem,
  securityReloadNeeded,
} from "../lib/appLock.ts";
import {
  MAX_BACKUP_ARCHIVE_BYTES,
  MAX_ENCRYPTED_BACKUP_BYTES,
} from "../lib/backup.ts";
import {
  ENCRYPTED_BACKUP_EXTENSION,
  ENCRYPTED_BACKUP_MIME,
  isEncryptedBackup,
  MIN_BACKUP_PASSWORD_LENGTH,
} from "../lib/backupContainer.ts";
import { exportBackupToFile } from "../lib/backupExport.ts";
import {
  BACKUP_STALE_DAYS,
  describeBackupAge,
  type LastBackupRecord,
} from "../lib/backupHistory.ts";
import { hashAnswer, hashPin, verifyPin } from "../lib/crypto.ts";
import { localISODateTime } from "../lib/dates.ts";
import { errText } from "../lib/errors.ts";
import { formatDateTime, formatNumber } from "../lib/format.ts";
import {
  isLocale,
  LOCALE_LABELS,
  LOCALES,
  type Locale,
  loadLocaleCatalogue,
  type MessageKey,
  setLocale,
} from "../lib/i18n.ts";
import type { PageKey } from "../lib/navigation.ts";
import {
  type ResetAttempt,
  resetAttemptFromError,
  resetAttemptFromOutcome,
} from "../lib/reset.ts";
import { SETTING_KEYS, THEMES, type Theme } from "../lib/settings.ts";
import { durablePin } from "../lib/sync/durablePairing.ts";
import type { PeerRow } from "../lib/sync/store.ts";
import { applyThemeChrome } from "../lib/themeChrome.ts";
import {
  checkForUpdate,
  installUpdate,
  notesExcerpt,
  type UpdateHandle,
} from "../lib/update.ts";

interface SettingsPageProps {
  theme: Theme;
  autoLockMinutes: number;
  /** Reload boot state (theme/auto-lock) after a settings write. */
  onChanged: () => void;
  /** Navigate to another section (the vault entry point). */
  onNavigate: (key: PageKey) => void;
  /**
   * Hand a finished factory-reset attempt (resolved outcome OR throw) to
   * the shell. The shell holds it in top-level state and
   * swaps the whole workspace for the terminal result screen — this page is
   * never seen again after the call, so it never re-enters its own UI.
   */
  onResetFinished: (attempt: ResetAttempt) => void;
}

/**
 * Anchors for the sticky sub-nav; the ids live on the sections below.
 *
 * The labels are keys, not text (D6): the nav, the section headings and the
 * filter then read one source, so a Burmese reader does not see an English
 * skeleton around translated controls.
 */
const SETTINGS_SECTIONS: readonly { id: string; labelKey: MessageKey }[] = [
  { id: "appearance", labelKey: "settings.section.appearance" },
  { id: "lock", labelKey: "settings.section.lock" },
  { id: "notifications", labelKey: "settings.section.notifications" },
  { id: "water", labelKey: "settings.section.water" },
  { id: "prompts", labelKey: "templates.settingsHeading" },
  { id: "vault", labelKey: "settings.section.vault" },
  { id: "key-export", labelKey: "settings.section.keyExport" },
  { id: "backup", labelKey: "settings.section.backup" },
  { id: "pairing", labelKey: "settings.section.pairing" },
  { id: "paired-phone", labelKey: "settings.section.pairedPhone" },
  { id: "updates", labelKey: "settings.section.updates" },
  { id: "about", labelKey: "settings.section.about" },
  { id: "danger", labelKey: "reset.dangerZone" },
];

/**
 * Extra search terms per section (review P3-31).
 *
 * The filter matched only the eight nav titles, so the words people actually
 * type — "theme", "dark", "idle", "restore", "zip", "lan" — all returned
 * `No settings match`. A search box that cannot find the thing you can see on
 * screen reads as broken, and it is the one control on this page with no
 * affordance for discovering its vocabulary.
 *
 * Derived from each section's own copy rather than invented separately, so
 * these cannot drift from the text they are supposed to match.
 */
const SETTINGS_ALIASES: Record<string, string[]> = {
  appearance: [
    "theme",
    "dark",
    "light",
    "colour",
    "color",
    "palette",
    "language",
    "locale",
    "burmese",
    "myanmar",
    "english",
  ],
  lock: ["pin", "idle", "auto", "lock", "timeout", "security"],
  notifications: [
    "reminder",
    "notification",
    "preview",
    "toast",
    "alert",
    "tray",
  ],
  water: [
    "water",
    "hydration",
    "drink",
    "goal",
    "weight",
    "cup",
    "reminder",
    "wake",
  ],
  vault: ["secret", "password", "encrypt", "aes"],
  "key-export": ["key", "backup key", "encryption", "master"],
  backup: ["restore", "import", "export", "zip", "archive", "recovery"],
  pairing: ["qr", "code", "phone", "sync", "pair", "fingerprint"],
  "paired-phone": [
    "paired phone",
    "reachability",
    "stay connected",
    "always on",
    "bluetooth",
    "forget phone",
    "remove phone",
    "paired device",
  ],
  updates: ["update", "version", "release", "download", "upgrade"],
  about: ["version", "info", "offline", "open source"],
  danger: ["factory", "reset", "erase", "wipe", "delete everything"],
};

export default function SettingsPage(p: SettingsPageProps) {
  const t = useT();
  const plural = usePlural();
  const locale = useLocale();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Confirmations are transient by nature — they were a dismiss-less banner
  // before; a toast says the same thing without parking on the page.
  const toast = useToast();
  const [query, setQuery] = useState("");
  const [pin, setPin] = useState({
    current: "",
    next: "",
    confirm: "",
    question: "",
    answer: "",
  });
  /**
   * Whether OS notifications may carry reminder text.
   * Read on mount rather than passed through boot: this is a page concern,
   * and re-reading keeps the toggle truthful if an import replaced settings.
   */
  const [preview, setPreview] = useState(false);
  /**
   * Whether closing the window hides to the tray instead of quitting.
   * Default ON, matching the settings repo and the Rust close handler; read
   * on mount for the same reason as `preview`.
   */
  const [closeToTray, setCloseToTray] = useState(true);
  /**
   * Durable pairing: whether the pinned phone may stay connected while this
   * app runs (default ON). Read on mount, like `closeToTray` — the Rust
   * mirror seeds from the same row at boot.
   */
  const [reachable, setReachable] = useState(true);
  /**
   * The last reachability attempt's outcome, so the toggle never says ON
   * over a dead port without the row saying so too. `null` until the first
   * attempt this session (unlock usually makes it before Settings opens).
   */
  const [reachableOutcome, setReachableOutcome] =
    useState<ReturnType<typeof lastPairedPhoneOutcome>>(null);
  /**
   * Durable pairing: the pin the phone is remembered by, if any. `undefined`
   * is "not read yet", `null` is "nothing pinned" — the section renders
   * nothing decisive until one of the two is known.
   */
  const [pairedPhone, setPairedPhone] = useState<PeerRow | null | undefined>(
    undefined,
  );
  /** §11.4: undelivered outbox ops addressed to the pinned phone — read so
   * the Forget confirmation can name the number it would drop, never
   * silently. */
  const [pairedPhonePending, setPairedPhonePending] = useState(0);
  const [forgetNote, setForgetNote] = useState<string | null>(null);
  /**
   * The last successful export this device recorded. `null` is "never backed
   * up"; `undefined` is "not read yet", so a backup having happened is never
   * contradicted by a warning that merely rendered first.
   */
  const [lastBackup, setLastBackup] = useState<
    LastBackupRecord | null | undefined
  >(undefined);

  useEffect(() => {
    let cancelled = false;
    void settingsRepo
      .getNotificationPreview()
      .then((enabled) => {
        if (!cancelled) setPreview(enabled);
      })
      // A failed read leaves the toggle at the safe default (OFF).
      .catch(() => undefined);
    void settingsRepo
      .getCloseToTray()
      .then((enabled) => {
        if (!cancelled) setCloseToTray(enabled);
      })
      // A failed read leaves the toggle at the default (ON).
      .catch(() => undefined);
    void settingsRepo
      .getPairedPhoneReachable()
      .then((enabled) => {
        if (!cancelled) {
          setReachable(enabled);
          setReachableOutcome(lastPairedPhoneOutcome());
        }
      })
      // A failed read leaves the toggle at the default (ON).
      .catch(() => undefined);
    void (async () => {
      try {
        const pin = durablePin(await pairingRepo.peers());
        if (cancelled) return;
        setPairedPhone(pin);
        if (pin !== null) {
          const pending = await pairingRepo
            .pendingFor(pin.device_id)
            .catch(() => 0);
          if (!cancelled) setPairedPhonePending(pending);
        }
      } catch {
        if (!cancelled) {
          setPairedPhone(null);
          setPairedPhonePending(0);
        }
      }
    })();
    void settingsRepo
      .getLastBackup()
      .then((record) => {
        if (!cancelled) setLastBackup(record);
      })
      // A failed read leaves the row unloaded, which renders nothing: a
      // database error is not evidence that no backup exists.
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  /** Section filter — matches the nav labels, so search and nav agree. An id
   * missing from the table stays visible rather than vanishing. Aliases widen
   * the vocabulary to the words people type (review P3-31). */
  const needle = query.trim().toLowerCase();
  const shows = (id: string) => {
    if (needle === "") return true;
    const section = SETTINGS_SECTIONS.find((s) => s.id === id);
    if (!section) return true;
    // The label is translated, so the filter matches what is on screen as well
    // as the English aliases below — a Burmese reader searching in Burmese and
    // an English speaker searching in English both find the section.
    const terms = [t(section.labelKey), ...(SETTINGS_ALIASES[id] ?? [])];
    return terms.some((term) => term.toLowerCase().includes(needle));
  };

  const setTheme = async (theme: Theme) => {
    try {
      await settingsRepo.setTheme(theme);
      document.documentElement.dataset.theme = theme;
      applyThemeChrome(theme);
      p.onChanged();
    } catch (e) {
      setError(errText(e));
    }
  };

  /**
   * Presentation only: switch immediately so the UI is
   * readable in the chosen language, then persist. A failed write is reported
   * but does not silently snap the interface back.
   */
  const changeLocale = async (next: Locale) => {
    if (!isLocale(next)) return;
    // Burmese lives in its own chunk (M7): load it before the switch, so the
    // page never paints one English frame for a Burmese reader.
    await loadLocaleCatalogue(next);
    setLocale(next);
    // The tray and the boot-failure dialogs cannot read this catalogue, so
    // they are told the choice (D7) — before the write, because the switch is
    // presentation and a failed write must not leave them in the old language.
    publishUiLocale(next);
    try {
      await settingsRepo.setLocale(next);
    } catch (e) {
      setError(errText(e));
    }
  };

  const setAutoLock = async (minutes: number) => {
    try {
      await settingsRepo.setAutoLockMinutes(minutes);
      p.onChanged();
    } catch (e) {
      setError(errText(e));
    }
  };

  const changePreview = async (enabled: boolean) => {
    try {
      await settingsRepo.setNotificationPreview(enabled);
      setPreview(enabled);
    } catch (e) {
      setError(errText(e));
    }
  };

  const changeCloseToTray = async (enabled: boolean) => {
    try {
      await settingsRepo.setCloseToTray(enabled);
      setCloseToTray(enabled);
      // The repo publishes the new value to Rust's in-memory mirror after
      // writing the row, so the very next close obeys it: no restart, and no
      // database read on the close path.
    } catch (e) {
      setError(errText(e));
    }
  };

  /**
   * Durable pairing: the reachability toggle. Applies at the very next lock,
   * unlock, background or close — and on this switch it applies now: an
   * unlocked workspace binds on enable, and disabling closes the port the
   * phone had been talking through.
   */
  const changePairedReachable = async (enabled: boolean) => {
    try {
      await settingsRepo.setPairedPhoneReachable(enabled);
      setReachable(enabled);
      if (enabled) {
        void ensurePairedPhoneReachableNow()
          .then(() => setReachableOutcome(lastPairedPhoneOutcome()))
          .catch(() => undefined);
      } else {
        setReachableOutcome(null);
        await pairingRepo.close().catch(() => undefined);
      }
    } catch (e) {
      setError(errText(e));
    }
  };

  /**
   * Durable pairing: forget the pinned phone entirely — the peer row and
   * this device's §7.2 floor rows in one batch. The staged window keeps its
   * own pin clone, so it is closed explicitly; a forgotten phone must not
   * keep syncing until the next lock screen. Undelivered outbox ops
   * addressed to the phone are dropped as one act, with the count named in
   * the confirmation rather than hidden.
   */
  const forgetPairedPhone = async () => {
    const pin = pairedPhone;
    if (pin === undefined || pin === null) return;
    setForgetNote(null);
    try {
      const dropped =
        pairedPhonePending > 0 ? await pairingRepo.discard(pin.device_id) : 0;
      // Close the listener BEFORE deleting the pin: a window keeping its own
      // pin clone must not keep syncing for a pairing that is being forgotten.
      await pairingRepo.close().catch(() => undefined);
      await forgetPinnedPeer(pin.device_id, pin.pairing_id);
      setPairedPhone(null);
      setPairedPhonePending(0);
      setForgetNote(t("settings.pairedPhoneForgotten", { count: dropped }));
      p.onChanged();
    } catch (e) {
      setError(errText(e));
    }
  };

  const changePin = async () => {
    setError(null);
    try {
      // Read the RAW value and classify it (review P3-18), rather than
      // `getJSON<PinHash>`. `getJSON` returns null both when no PIN was ever set
      // and when the stored row is unparseable, so this path could not tell
      // "no PIN yet" from "corrupt PIN" — and it never checked the stored
      // iteration count at all. Boot already fail-closes on a weak hash, so this
      // is unreachable today; it is fixed because it is a second trust root
      // reaching the same secret, and a trust root that validates nothing should
      // not be one. Same function, same rule, two callers.
      const state = classifyPin(
        await settingsRepo.getRaw(SETTING_KEYS.pinHash),
      );
      if (state.kind !== "stored") {
        // Absent and unreadable both fail closed; the reason is a key chosen
        // beside the classifier (D6), shared with the phone's Settings form.
        setError(t(pinStateProblem(state) ?? "settings.pinAbsent"));
        return;
      }
      if (!(await verifyPin(pin.current, state.hash))) {
        setError(t("settings.pinWrong"));
        return;
      }
      // The question/answer change is optional — empty fields keep the old
      // ones (the fallback must never be silently wiped). Validate the pair
      // BEFORE any write so a half-filled change writes nothing at all.
      const problem = pinChangeProblem(pin);
      if (problem !== null) {
        setError(t(problem, { count: MIN_PIN_LENGTH }));
        return;
      }
      const question = pin.question.trim();
      const answer = pin.answer.trim();
      setBusy(true);
      const changes: { key: string; value: unknown }[] = [
        { key: SETTING_KEYS.pinHash, value: await hashPin(pin.next) },
      ];
      if (question.length > 0) {
        changes.push(
          { key: SETTING_KEYS.securityQuestion, value: question },
          {
            key: SETTING_KEYS.securityAnswerHash,
            value: await hashAnswer(answer),
          },
        );
      }
      await settingsRepo.setManyJSON(changes);
      setPin({ current: "", next: "", confirm: "", question: "", answer: "" });
      // Re-read the security state: the shell's `boot.pin` is what
      // the lock screen verifies against, and without this the next lock
      // rejected the PIN just set and accepted the previous one.
      if (securityReloadNeeded(changes.map((c) => c.key))) p.onChanged();
      toast.success(t("settings.pinUpdated"));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const [keyBusy, setKeyBusy] = useState(false);
  const [keyAck, setKeyAck] = useState(false);

  /**
   * The pinned double-submit guard, shared by every
   * async action on this page — export, import, key export,
   * update check/install. One flag is enough because
   * `shows(section)` means only one section is mounted at a time, so two
   * guarded handlers can never be in flight together; the per-handler
   * busy states stay for the buttons, this ref is what refuses the second
   * click before React has re-rendered.
   */
  const savingRef = useRef(false);

  // -- Backup & restore ----------------------------------------------------
  const [backupBusy, setBackupBusy] = useState(false);
  const [importBusy, setImportBusy] = useState(false);
  /**
   * The export password. It lives here only while a dialog or an export is in
   * flight and is cleared in `finally` — a password kept in component state
   * after the dialog closes would outlive the operation in a long-lived
   * renderer, which is exactly what delivery rule 9 forbids.
   */
  const [backupPassword, setBackupPassword] = useState("");
  const [backupPasswordConfirm, setBackupPasswordConfirm] = useState("");
  const [passwordBackup, setPasswordBackup] = useState(false);
  const [safetyCopies, setSafetyCopies] = useState<SafetyCopyInfo[] | null>(
    null,
  );
  const loadSafetyCopies = useCallback(async () => {
    try {
      setSafetyCopies(await backupRepo.listSafetyCopies());
    } catch {
      setSafetyCopies([]);
    }
  }, []);
  useEffect(() => {
    void loadSafetyCopies();
  }, [loadSafetyCopies]);
  const deleteSafetyCopy = async (name: string) => {
    try {
      await backupRepo.deleteSafetyCopy(name);
      await loadSafetyCopies();
    } catch (e) {
      setError(errText(e));
    }
  };
  /**
   * A picked file waiting for its password, before it can be inspected. Held
   * as bytes, never as a promise to decrypt later, so the password is used
   * once and dropped.
   */
  const [lockedFile, setLockedFile] = useState<Uint8Array | null>(null);
  const [importPassword, setImportPassword] = useState("");
  /**
   * The answer to "check this backup file": OK with its counts, or the
   * reason the importer's own validation refused it. `null` is "not run".
   */
  const [checkResult, setCheckResult] = useState<{
    ok: boolean;
    name: string;
    detail: string;
  } | null>(null);
  const [checkBusy, setCheckBusy] = useState(false);
  const [pending, setPending] = useState<{
    /** The authenticated zip, ready for `importBackup`. */
    bytes: Uint8Array;
    summary: {
      exportedAt: string;
      tableCount: number;
      rowCount: number;
      photoCount: number;
    };
  } | null>(null);

  const doExport = async () => {
    if (savingRef.current) return;
    setError(null);
    setPending(null);
    if (passwordBackup && backupPassword !== backupPasswordConfirm) {
      setError(t("settings.passwordMismatch"));
      return;
    }
    if (passwordBackup && backupPassword === "") {
      setError(t("settings.passwordRequired"));
      return;
    }
    if (passwordBackup && backupPassword.length < MIN_BACKUP_PASSWORD_LENGTH) {
      setError(
        t("settings.passwordTooShort", { min: MIN_BACKUP_PASSWORD_LENGTH }),
      );
      return;
    }
    savingRef.current = true;
    setBackupBusy(true);
    try {
      // The save dialog, the export and the record are ONE shared
      // operation (`backupExport.ts`), so Today's "back up now" performs
      // exactly this action instead of a second copy that could drift.
      // `null` is a cancelled dialog: nothing was written.
      const exported = await exportBackupToFile({
        title: t("settings.saveBackupTitle"),
        filterName: passwordBackup
          ? t("settings.encryptedBackupFilter")
          : t("settings.backupFilter"),
        password: passwordBackup ? backupPassword : undefined,
      });
      if (exported === null) return;
      setLastBackup(exported.record);
      toast.success(
        t(
          exported.encrypted
            ? "settings.backupSavedEncrypted"
            : "settings.backupSaved",
          {
            path: exported.path,
            rows: exported.rows,
            photos: exported.photos,
          },
        ),
      );
    } catch (e) {
      setError(errText(e));
    } finally {
      savingRef.current = false;
      // The key was derived for this one operation and is dropped with it.
      setBackupPassword("");
      setBackupPasswordConfirm("");
      setBackupBusy(false);
    }
  };

  /** Inspect a picked archive and hold the result for the confirm step. */
  const inspectPicked = async (bytes: Uint8Array, password?: string) => {
    const { summary, inner } = await backupRepo.inspectBackup(bytes, password);
    setPending({ bytes: inner, summary });
    setLockedFile(null);
  };

  /**
   * Check a picked file with the SAME validation the import runs, and
   * report the answer without touching a row: `inspectBackup` opens the
   * container, parses the manifest, upgrades an old payload version and
   * validates every row, so a file this accepts is one the import would
   * accept — no second validator to drift. A password-protected file is
   * reported, never guessed at: its password belongs to the import's step.
   */
  const onCheckFile = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    setError(null);
    setCheckResult(null);
    if (file.size > MAX_ENCRYPTED_BACKUP_BYTES) {
      setError(t("settings.tooLarge", { limit: MAX_ENCRYPTED_BACKUP_BYTES }));
      return;
    }
    setCheckBusy(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (isEncryptedBackup(bytes)) {
        setCheckResult({
          ok: false,
          name: file.name,
          detail: t("settings.checkEncrypted"),
        });
        return;
      }
      const { summary } = await backupRepo.inspectBackup(bytes);
      setCheckResult({
        ok: true,
        name: file.name,
        detail: t("settings.checkOk", {
          rows: formatNumber(locale, summary.rowCount),
          photos: formatNumber(locale, summary.photoCount),
          date: formatDateTime(locale, summary.exportedAt),
        }),
      });
    } catch (e) {
      setCheckResult({
        ok: false,
        name: file.name,
        detail: t("settings.checkBad", { error: errText(e) }),
      });
    } finally {
      setCheckBusy(false);
    }
  };

  const onPickBackup = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    setError(null);
    setPending(null);
    setLockedFile(null);
    setImportPassword("");
    // Refuse on the reported size BEFORE reading: the largest acceptable file
    // of either kind is the sealed cap, so nothing bigger is ever pulled into
    // the renderer just to be rejected.
    if (file.size > MAX_ENCRYPTED_BACKUP_BYTES) {
      setError(t("settings.tooLarge", { limit: MAX_ENCRYPTED_BACKUP_BYTES }));
      return;
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (isEncryptedBackup(bytes)) {
        // Already inside the sealed cap; ask for the password and stop.
        setLockedFile(bytes);
        return;
      }
      if (bytes.byteLength > MAX_BACKUP_ARCHIVE_BYTES) {
        throw new Error(
          t("settings.tooLarge", { limit: MAX_BACKUP_ARCHIVE_BYTES }),
        );
      }
      await inspectPicked(bytes);
    } catch (e) {
      setError(errText(e));
    } finally {
      setImportPassword("");
    }
  };

  const unlockPicked = async () => {
    if (!lockedFile) return;
    setImportBusy(true);
    setError(null);
    try {
      await inspectPicked(lockedFile, importPassword);
    } catch (e) {
      setError(errText(e));
    } finally {
      // Cleared either way: the password was used for this one attempt, and a
      // failed attempt leaves the file in place for another try.
      setImportPassword("");
      setImportBusy(false);
    }
  };

  const confirmImport = async () => {
    if (savingRef.current) return;
    if (!pending) return;
    savingRef.current = true;
    setImportBusy(true);
    setError(null);
    try {
      // Before anything is deleted, copy what is about to be gone.
      // This throws on failure, which leaves `pending` in place and the
      // data untouched — an import with no undo is the thing being removed
      // here, so a copy that could not be taken cancels the import.
      const safetyCopy = await backupRepo.saveSafetyCopy(
        localISODateTime(new Date()),
      );
      const result = await backupRepo.importBackup(pending.bytes);
      setPending(null);
      toast.success(
        t("settings.imported", {
          rows: result.rows,
          photos: result.photos,
          path: safetyCopy,
        }),
      );
      // The imported backup carries its own settings (theme, PIN, …), so
      // the app re-boots from the database instead of trusting live state.
      window.setTimeout(() => window.location.reload(), 900);
    } catch (e) {
      setError(errText(e));
      setImportBusy(false);
    } finally {
      savingRef.current = false;
    }
  };

  /**
   * Export the encryption key to a file the user picks.
   *
   * One step, and the key is never displayed, copied to the clipboard, or held
   * in component state: Rust reads it from the credential store, writes it and
   * drops it. The previous flow rendered the plaintext key into a `<textarea>`
   * and offered a clipboard copy — the clipboard survives the app being closed
   * and is readable by any other program, which is a strictly worse place for
   * the master key than the file the user chose.
   */
  const exportKey = async () => {
    if (savingRef.current) return;
    setError(null);
    if (!keyAck) {
      setError(t("settings.keyExportAckRequired"));
      return;
    }
    savingRef.current = true;
    setKeyBusy(true);
    try {
      const path = await save({
        title: t("settings.keySaveTitle"),
        defaultPath: "purple-memo-db-key.txt",
        filters: [{ name: t("settings.keyTextFile"), extensions: ["txt"] }],
      });
      if (path === null) return;
      await settingsRepo.saveDatabaseKeyFile(path);
      toast.success(t("settings.keySaved", { path }));
      // The disclosure is now on record; make the user restart from the gate so
      // the acknowledgement cannot be reused silently for a second export.
      setKeyAck(false);
    } catch (e) {
      setError(errText(e));
    } finally {
      savingRef.current = false;
      setKeyBusy(false);
    }
  };

  // -- In-app updates ------------------------------------------------------
  const [update, setUpdate] = useState<UpdateHandle | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateChecked, setUpdateChecked] = useState(false);
  const [updatePercent, setUpdatePercent] = useState<number | null>(null);
  const [updateDone, setUpdateDone] = useState(false);

  // The About section shows the real bundle version, read through the Tauri
  // runtime — a hard-coded string goes stale with the
  // first release. Imported dynamically like the updater plugin, so the web
  // build never pulls the API in; the section renders without the version if
  // the runtime is absent (plain `npm run dev` in a browser).
  const [appVersion, setAppVersion] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const { getVersion } = await import("@tauri-apps/api/app");
        const v = await getVersion();
        if (!cancelled) setAppVersion(v);
      } catch {
        // Cosmetic only — the About copy stands on its own.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const checkUpdates = async () => {
    if (savingRef.current) return;
    setError(null);
    setUpdateDone(false);
    setUpdatePercent(null);
    // D4: "no newer release" is a claim about a check that succeeded, so the
    // answer is recorded only once the updater gave one — a failed check is the
    // error banner and nothing else. Cleared up front as well, so a stale
    // "no newer release" from an earlier success cannot sit under a fresh
    // failure.
    setUpdateChecked(false);
    savingRef.current = true;
    setUpdateBusy(true);
    try {
      setUpdate(await checkForUpdate());
      setUpdateChecked(true);
    } catch (e) {
      // No release published yet is the expected answer before the first
      // hand-made release — report it plainly instead of hiding it.
      setUpdate(null);
      setError(t("settings.checkFailed", { error: errText(e) }));
    } finally {
      savingRef.current = false;
      setUpdateBusy(false);
    }
  };

  const installNow = async () => {
    if (savingRef.current) return;
    if (update === null) return;
    setError(null);
    savingRef.current = true;
    setUpdateBusy(true);
    setUpdateDone(false);
    try {
      await installUpdate(update, setUpdatePercent);
      setUpdateDone(true);
    } catch (e) {
      setError(t("settings.updateFailed", { error: errText(e) }));
    } finally {
      savingRef.current = false;
      setUpdateBusy(false);
    }
  };

  // -- Factory reset ------------------------------------------
  const [resetAck, setResetAck] = useState(false);
  const [resetting, setResetting] = useState(false);
  /** The pinned double-submit guard (see the GUARDS table): a ref, raised
   *  before the first await, so a second engine run cannot race the first
   *  one's file deletions before React has re-rendered. */
  const resettingRef = useRef(false);

  // The acknowledgement is transient: it is a statement the user made about
  // THIS reset, not a preference, so it returns to unchecked whenever the
  // section unmounts and whenever an attempt finishes (the `finally` below)
  // — the engine is re-runnable and a retry must be re-acknowledged.
  useEffect(() => () => setResetAck(false), []);

  /**
   * The DESKTOP's call site of `factoryReset()` — the other one is the phone
   * Settings' danger zone; both are pinned by `src/reset-gate.test.ts`,
   * because the policy gate is frontend-only by design and the tests are what
   * keep it true. Both halves of the gate are enforced here as well as drawn
   * on screen: the permanent-destruction checkbox (`resetAck`) is checked
   * before the engine is invoked, and the action is only reachable through the
   * two-step `ConfirmButton`.
   *
   * The attempt — resolved outcome OR throw — goes straight to the shell,
   * which replaces the workspace with the terminal result screen. This page
   * never restarts the app: on a complete outcome the result screen offers
   * Restart behind the complete-check; a blocked reset never restarts.
   */
  const runFactoryReset = async () => {
    if (resettingRef.current) return;
    if (!resetAck) return;
    resettingRef.current = true;
    setResetting(true);
    try {
      // The engine stops the listener, closes the DB connection (after which
      // every DB command fails closed), deletes the files, and deletes the
      // keyring key last. Either way the session is over — the shell's
      // terminal screen takes it from here.
      p.onResetFinished(resetAttemptFromOutcome(await factoryReset()));
    } catch (e) {
      // An IPC failure is an incomplete attempt, never a success: no report
      // arrived, so nothing may be assumed about what was removed.
      p.onResetFinished(resetAttemptFromError(errText(e)));
    } finally {
      resettingRef.current = false;
      setResetting(false);
      setResetAck(false);
    }
  };

  /**
   * The recorded backup and its age, or `null` when this device has none it
   * can trust. `lastBackup === undefined` (not read yet) is not "none": it
   * must stay silent rather than warn while the read is in flight.
   */
  const backupHistory =
    lastBackup === null || lastBackup === undefined
      ? null
      : (() => {
          const described = describeBackupAge(locale, lastBackup.at);
          return described === null
            ? null
            : { ...described, record: lastBackup };
        })();
  const backupStale =
    backupHistory !== null && backupHistory.days > BACKUP_STALE_DAYS;

  const currentTheme = THEMES.find((option) => option.value === p.theme);

  return (
    <div className="budget-page">
      <header className="page-header">
        <div className="page-header-main">
          <div className="page-title-row">
            <span className="page-icon-badge">
              <IconSettings className="icon" />
            </span>
            <div>
              <h2 className="editor-title">{t("settings.title")}</h2>
            </div>
          </div>
        </div>
      </header>

      {error !== null && (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      )}

      <span className="input-icon-wrap">
        <input
          className="input"
          type="search"
          placeholder={t("settings.filterPlaceholder")}
          aria-label={t("settings.filterLabel")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <IconFilter className="icon input-icon" />
      </span>

      <nav className="settings-nav" aria-label={t("settings.sectionsLabel")}>
        {SETTINGS_SECTIONS.filter((s) => shows(s.id)).map((s) => (
          <a
            key={s.id}
            className="settings-nav-link"
            href={`#settings-${s.id}`}
          >
            {t(s.labelKey)}
          </a>
        ))}
      </nav>

      {needle !== "" && SETTINGS_SECTIONS.every((s) => !shows(s.id)) && (
        <p className="empty-state">
          {t("settings.noMatches", { query: query.trim() })}
        </p>
      )}

      <section
        className="settings-section"
        id="settings-appearance"
        hidden={!shows("appearance")}
      >
        <div className="dash-card-head">
          <h3 className="settings-heading">
            {t("settings.section.appearance")}
          </h3>
          <span className="badge badge-accent">
            {t(`settings.${currentTheme?.key ?? "themeDark"}` as MessageKey)}
          </span>
        </div>
        <fieldset className="theme-segmented">
          <legend className="visually-hidden">{t("settings.theme")}</legend>
          {THEMES.map((option) => {
            const on = p.theme === option.value;
            const icon =
              option.value === "light" ? (
                <IconSun className="icon" />
              ) : (
                <IconMoon className="icon" />
              );
            return (
              <button
                key={option.value}
                type="button"
                className={on ? "btn is-on" : "btn"}
                aria-pressed={on}
                onClick={() => void setTheme(option.value)}
              >
                {icon} {t(`settings.${option.key}` as MessageKey)}
              </button>
            );
          })}
        </fieldset>
        <div className="side-form">
          <label>
            {t("settings.language")}
            <select
              className="select"
              value={locale}
              onChange={(e) => void changeLocale(e.target.value as Locale)}
            >
              {LOCALES.map((code) => (
                <option key={code} value={code}>
                  {LOCALE_LABELS[code]}
                </option>
              ))}
            </select>
          </label>
        </div>
      </section>

      <section
        className="settings-section settings-section-expanded"
        id="settings-lock"
        hidden={!shows("lock")}
      >
        <div className="dash-card-head">
          <h3 className="settings-heading">{t("settings.section.lock")}</h3>
          <span className="badge">PBKDF2-SHA256</span>
        </div>
        <div className="side-form">
          <label>
            {t("settings.autoLock")}
            <select
              className="select"
              value={p.autoLockMinutes}
              onChange={(e) => void setAutoLock(Number(e.target.value))}
            >
              {AUTO_LOCK_CHOICES.map((m) => (
                <option key={m} value={m}>
                  {m === 0
                    ? t("settings.autoLockNever")
                    : plural("settings.autoLockMinutes", m)}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t("settings.currentPin")}
            <input
              className="input"
              type="password"
              autoComplete="current-password"
              value={pin.current}
              onChange={(e) => setPin({ ...pin, current: e.target.value })}
            />
          </label>
          <div className="form-grid">
            <label>
              {t("settings.newPin", { count: MIN_PIN_LENGTH })}
              <input
                className="input"
                type="password"
                autoComplete="new-password"
                value={pin.next}
                onChange={(e) => setPin({ ...pin, next: e.target.value })}
              />
            </label>
            <label>
              {t("settings.confirmNewPin")}
              <input
                className="input"
                type="password"
                autoComplete="new-password"
                value={pin.confirm}
                onChange={(e) => setPin({ ...pin, confirm: e.target.value })}
              />
            </label>
          </div>
          <label>
            {t("settings.newQuestion")}
            <input
              className="input"
              value={pin.question}
              onChange={(e) => setPin({ ...pin, question: e.target.value })}
            />
          </label>
          <label>
            {t("settings.newAnswer")}
            <input
              className="input"
              value={pin.answer}
              onChange={(e) => setPin({ ...pin, answer: e.target.value })}
            />
          </label>
          <div className="editor-row">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void changePin()}
            >
              {busy ? t("settings.changingPin") : t("settings.changePin")}
            </button>
          </div>
        </div>
      </section>

      <section
        className="settings-section settings-section-compact"
        id="settings-notifications"
        hidden={!shows("notifications")}
      >
        <div className="dash-card-head">
          <h3 className="settings-heading">
            {t("settings.section.notifications")}
          </h3>
          <div className="dash-card-head-actions">
            <span className={preview ? "badge badge-accent" : "badge"}>
              {preview ? t("settings.previewsOn") : t("settings.previewsOff")}
            </span>
            <HelpTip
              text={`${t("settings.previewHint")}\n\n${t("settings.closeToTrayHint")}`}
            />
          </div>
        </div>
        <label className="check-label">
          <input
            type="checkbox"
            checked={preview}
            onChange={(e) => void changePreview(e.target.checked)}
          />
          {t("settings.previewLabel")}
        </label>
        <label className="check-label">
          <input
            type="checkbox"
            checked={closeToTray}
            onChange={(e) => void changeCloseToTray(e.target.checked)}
          />
          {t("settings.closeToTray")}
        </label>
      </section>

      <WaterSettingsSection hidden={!shows("water")} />

      <TemplatesSection hidden={!shows("prompts")} />

      <section
        className="settings-section settings-section-compact"
        id="settings-vault"
        hidden={!shows("vault")}
      >
        <div className="dash-card-head">
          <h3 className="settings-heading">{t("settings.section.vault")}</h3>
          <span className="badge badge-accent">AES-256-GCM</span>
        </div>
        <div className="editor-row">
          <button
            type="button"
            className="btn"
            onClick={() => p.onNavigate("vault")}
          >
            {t("settings.openVault")} <IconArrowRight className="icon" />
          </button>
        </div>
      </section>

      <section
        className="settings-section"
        id="settings-key-export"
        hidden={!shows("key-export")}
      >
        <div className="dash-card-head">
          <h3 className="settings-heading">{t("settings.keyExportTitle")}</h3>
          <span className="badge badge-warn">{t("settings.sensitive")}</span>
        </div>
        <p className="muted">{t("settings.keyExportWarn")}</p>
        <label className="settings-check">
          <input
            type="checkbox"
            checked={keyAck}
            onChange={(e) => setKeyAck(e.target.checked)}
          />
          {t("settings.keyExportAck")}
        </label>
        <div className="editor-row">
          <button
            type="button"
            className="btn btn-primary"
            disabled={keyBusy}
            onClick={() => void exportKey()}
          >
            {keyBusy ? t("settings.keyWriting") : t("settings.keySave")}
          </button>
        </div>
      </section>

      <section
        className="settings-section settings-section-expanded"
        id="settings-backup"
        hidden={!shows("backup")}
      >
        <div className="dash-card-head">
          <h3 className="settings-heading">{t("settings.backupTitle")}</h3>
          <span className="badge">{t("settings.backupBadge")}</span>
        </div>
        {lastBackup !== undefined && backupHistory === null && (
          <p className="alert alert-warn" role="status">
            {t("settings.lastBackupNever")}
          </p>
        )}
        {backupHistory !== null && (
          <p
            className={backupStale ? "alert alert-warn" : "muted"}
            role="status"
          >
            {t(
              backupStale
                ? "settings.lastBackupStale"
                : "settings.lastBackupAge",
              {
                age: backupHistory.age,
                date: formatDateTime(locale, backupHistory.record.at),
                rows: formatNumber(locale, backupHistory.record.rows),
                photos: formatNumber(locale, backupHistory.record.photos),
                days: BACKUP_STALE_DAYS,
              },
            )}
          </p>
        )}
        <label className="check-label">
          <input
            type="checkbox"
            checked={passwordBackup}
            disabled={backupBusy || pending !== null}
            onChange={(e) => {
              setPasswordBackup(e.target.checked);
              setBackupPassword("");
              setBackupPasswordConfirm("");
            }}
          />{" "}
          {t("settings.protectBackup", { ext: ENCRYPTED_BACKUP_EXTENSION })}
        </label>
        {!passwordBackup && (
          <p className="alert alert-warn" role="status">
            {t("settings.backupPlainWarning")}
          </p>
        )}
        {passwordBackup && (
          <div className="form-grid">
            <label>
              {t("settings.backupPassword")}
              <input
                className="input"
                type="password"
                autoComplete="new-password"
                disabled={backupBusy}
                value={backupPassword}
                onChange={(e) => setBackupPassword(e.target.value)}
              />
            </label>
            <label>
              {t("settings.confirmBackupPassword")}
              <input
                className="input"
                type="password"
                autoComplete="new-password"
                disabled={backupBusy}
                value={backupPasswordConfirm}
                onChange={(e) => setBackupPasswordConfirm(e.target.value)}
              />
            </label>
          </div>
        )}
        <div className="editor-row">
          <button
            type="button"
            className={`btn btn-primary${backupBusy ? " btn-loading" : ""}`}
            disabled={backupBusy || pending !== null}
            onClick={() => void doExport()}
          >
            <IconDownload className="icon" />
            {backupBusy && <IconSpinner />}
            {backupBusy ? t("settings.exporting") : t("settings.exportBackup")}
          </button>
          <label className="btn">
            <IconUpload className="icon" />
            {importBusy ? t("settings.importing") : t("settings.importBackup")}
            <input
              className="visually-hidden"
              type="file"
              accept={`.zip,.${ENCRYPTED_BACKUP_EXTENSION},application/zip,application/x-zip-compressed,${ENCRYPTED_BACKUP_MIME}`}
              disabled={importBusy || pending !== null || lockedFile !== null}
              onChange={(e) => {
                void onPickBackup(e.target.files);
                e.target.value = "";
              }}
            />
          </label>
        </div>
        <div className="safety-copies">
          <h4 className="side-heading">{t("settings.safetyCopiesTitle")}</h4>
          <p className="muted">{t("settings.safetyCopiesNote")}</p>
          {safetyCopies !== null && safetyCopies.length > 0 ? (
            <>
              <p className="muted">
                {t("settings.safetyCopiesSummary", {
                  count: formatNumber(locale, safetyCopies.length),
                  size: `${(
                    safetyCopies.reduce(
                      (sum, copy) => sum + copy.sizeBytes,
                      0,
                    ) /
                      (1024 * 1024)
                  ).toFixed(1)} MB`,
                })}
              </p>
              <ul className="safety-copy-list">
                {safetyCopies.map((copy) => (
                  <li key={copy.name} className="safety-copy-row">
                    <span>{copy.name}</span>{" "}
                    <span className="muted">
                      {(copy.sizeBytes / (1024 * 1024)).toFixed(1)} MB
                    </span>{" "}
                    <ConfirmButton
                      what={t("settings.safetyCopiesTitle")}
                      onConfirm={() => deleteSafetyCopy(copy.name)}
                    >
                      {t("settings.safetyCopyDelete")}
                    </ConfirmButton>
                  </li>
                ))}
              </ul>
            </>
          ) : safetyCopies !== null ? (
            <p className="muted">{t("settings.safetyCopiesNone")}</p>
          ) : null}
        </div>
        <div className="editor-row">
          <label className="btn">
            {checkBusy
              ? t("settings.checkingBackup")
              : t("settings.checkBackup")}
            <input
              className="visually-hidden"
              type="file"
              accept={`.zip,.${ENCRYPTED_BACKUP_EXTENSION},application/zip,application/x-zip-compressed,${ENCRYPTED_BACKUP_MIME}`}
              disabled={checkBusy}
              onChange={(e) => {
                void onCheckFile(e.target.files);
                e.target.value = "";
              }}
            />
          </label>
          <HelpTip text={t("settings.checkBackupHint")} />
        </div>
        {checkResult !== null && (
          <p
            className={checkResult.ok ? "alert alert-note" : "alert alert-warn"}
            role="status"
          >
            <strong>{checkResult.name}</strong> — {checkResult.detail}
          </p>
        )}
        {lockedFile !== null && (
          <div>
            <label>
              {t("settings.backupPassword")}
              <input
                className="input"
                type="password"
                autoComplete="current-password"
                disabled={importBusy}
                value={importPassword}
                onChange={(e) => setImportPassword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void unlockPicked();
                }}
              />
            </label>
            <div className="editor-row">
              <button
                type="button"
                className={`btn btn-primary${importBusy ? " btn-loading" : ""}`}
                disabled={importBusy}
                onClick={() => void unlockPicked()}
              >
                {importBusy && <IconSpinner />}
                {importBusy ? t("settings.opening") : t("settings.openBackup")}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                disabled={importBusy}
                onClick={() => {
                  setLockedFile(null);
                  setImportPassword("");
                }}
              >
                {t("common.cancel")}
              </button>
            </div>
          </div>
        )}
        {pending !== null && (
          <div>
            <p className="alert alert-note">
              {t("settings.summary", {
                date: formatDateTime(locale, pending.summary.exportedAt),
                rows: pending.summary.rowCount,
                tables: pending.summary.tableCount,
                photos: pending.summary.photoCount,
              })}
            </p>
            <div className="editor-row">
              <button
                type="button"
                className={`btn btn-danger${importBusy ? " btn-loading" : ""}`}
                disabled={importBusy}
                onClick={() => void confirmImport()}
              >
                {importBusy && <IconSpinner />}
                {importBusy
                  ? t("settings.importing")
                  : t("settings.replaceAll")}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                disabled={importBusy}
                onClick={() => setPending(null)}
              >
                {t("common.cancel")}
              </button>
            </div>
          </div>
        )}
      </section>

      <section
        className="settings-section"
        id="settings-pairing"
        hidden={!shows("pairing")}
      >
        <div className="dash-card-head">
          <h3 className="settings-heading">{t("settings.pairTitle")}</h3>
          <div className="dash-card-head-actions">
            <span className="badge">{t("settings.protocolBadge")}</span>
            <HelpTip text={t("pairing.listenNotice")} />
          </div>
        </div>
        {/* A filtered-away section must unmount, not just hide: `hidden` left
            the panel mounted and its listener serving a code nobody can see
            (§11.5, N4). */}
        {shows("pairing") ? <PairingPanel /> : null}
      </section>

      <section
        className="settings-section settings-section-compact"
        id="settings-paired-phone"
        hidden={!shows("paired-phone")}
      >
        <div className="dash-card-head">
          <h3 className="settings-heading">{t("settings.pairedPhoneTitle")}</h3>
          <div className="dash-card-head-actions">
            <span
              className={
                pairedPhone === undefined || pairedPhone === null
                  ? "badge"
                  : "badge badge-accent"
              }
            >
              {pairedPhone === undefined
                ? "…"
                : pairedPhone === null
                  ? t("settings.pairedPhoneNoneBadge")
                  : t("settings.pairedPhoneTrustedBadge")}
            </span>
            <HelpTip text={t("settings.pairedPhoneReachableHint")} />
          </div>
        </div>
        <label className="check-label">
          <input
            type="checkbox"
            checked={reachable}
            onChange={(e) => void changePairedReachable(e.target.checked)}
          />
          {t("settings.pairedPhoneReachable")}
        </label>
        {reachable && reachableOutcome === "opened" ? (
          <p className="muted">{t("settings.pairedPhoneStatusReachable")}</p>
        ) : null}
        {reachable && reachableOutcome === "failed" ? (
          <p className="muted">{t("settings.pairedPhoneStatusUnreachable")}</p>
        ) : null}
        {pairedPhone === null ? (
          <p className="muted">{t("settings.pairedPhoneNoneBody")}</p>
        ) : null}
        {pairedPhone !== undefined && pairedPhone !== null ? (
          <div className="paired-phone">
            <dl className="pairing-facts">
              <div>
                <dt>{t("settings.pairedPhoneName")}</dt>
                <dd>
                  {pairedPhone.display_name ||
                    t("settings.pairedPhoneNameFallback")}
                </dd>
              </div>
              <div>
                <dt>{t("settings.pairedPhoneDeviceId")}</dt>
                <dd className="pairing-fingerprint">
                  {pairedPhone.device_id.slice(0, 13)}…
                </dd>
              </div>
            </dl>
            {pairedPhonePending > 0 ? (
              <p className="muted" role="status">
                {t("settings.pairedPhonePending", {
                  count: pairedPhonePending,
                })}
              </p>
            ) : null}
            <div className="editor-row">
              <ConfirmButton
                what={
                  pairedPhonePending > 0
                    ? t("settings.pairedPhoneForgetWhatPending", {
                        count: pairedPhonePending,
                      })
                    : t("settings.pairedPhoneForgetWhat")
                }
                className="btn btn-danger"
                disabled={busy}
                onConfirm={() => void forgetPairedPhone()}
              >
                {t("settings.pairedPhoneForget")}
              </ConfirmButton>
            </div>
          </div>
        ) : null}
        {forgetNote !== null ? (
          <p className="muted" role="status">
            {forgetNote}
          </p>
        ) : null}
      </section>

      <section
        className="settings-section"
        id="settings-updates"
        hidden={!shows("updates")}
      >
        <div className="dash-card-head">
          <h3 className="settings-heading">{t("settings.section.updates")}</h3>
          <span className="badge">{t("settings.signedReleases")}</span>
        </div>
        <div className="editor-row">
          <button
            type="button"
            className="btn btn-primary"
            disabled={updateBusy}
            onClick={() => void checkUpdates()}
          >
            {updateBusy && update === null
              ? t("common.checking")
              : t("settings.checkUpdates")}
          </button>
          {update !== null && (
            <button
              type="button"
              className={`btn btn-primary${updateBusy ? " btn-loading" : ""}`}
              disabled={updateBusy}
              onClick={() => void installNow()}
            >
              {updateBusy && <IconSpinner />}
              {updateBusy
                ? t("settings.downloading")
                : t("settings.installVersion", { version: update.version })}
            </button>
          )}
        </div>
        {update !== null && (
          <div>
            <p className="alert alert-note">
              {t("settings.backupBeforeUpdate")}
            </p>
            <p className="figure">
              {t("settings.updateAvailable", {
                version: update.version,
                current: update.currentVersion,
              })}
            </p>
            {update.date ? (
              <p className="muted">
                {t("settings.published", {
                  date: new Date(update.date).toLocaleString(locale),
                })}
              </p>
            ) : null}
            {notesExcerpt(update.body).length > 0 && (
              <pre className="update-notes">{notesExcerpt(update.body)}</pre>
            )}
            {updateBusy && (
              <p className="muted">
                {updatePercent === null
                  ? t("settings.downloading")
                  : t("settings.downloadingPercent", {
                      percent: updatePercent,
                    })}
              </p>
            )}
          </div>
        )}
        {updateChecked && update === null && !updateDone && (
          <p className="muted">{t("settings.noNewerRelease")}</p>
        )}
        {updateDone && (
          <p className="alert alert-note">{t("settings.updateInstalled")}</p>
        )}
      </section>

      <section
        className="settings-section settings-section-compact"
        id="settings-about"
        hidden={!shows("about")}
      >
        <div className="dash-card-head">
          <h3 className="settings-heading">{t("settings.section.about")}</h3>
          <span className="badge badge-accent">{t("settings.openSource")}</span>
        </div>
        {appVersion !== null && (
          <p className="muted" data-testid="app-version">
            {t("settings.version", { version: appVersion })}
          </p>
        )}
      </section>

      <section
        className="settings-section settings-section-danger"
        id="settings-danger"
        hidden={!shows("danger")}
        aria-busy={resetting}
      >
        <div className="dash-card-head">
          <h3 className="settings-heading">{t("reset.dangerZone")}</h3>
          <span className="badge badge-danger">
            {t("reset.dangerZoneBadge")}
          </span>
        </div>
        <h4 className="side-heading">{t("reset.factoryReset")}</h4>
        <p className="muted">{t("reset.irreversible")}</p>
        <label className="settings-check">
          <input
            type="checkbox"
            checked={resetAck}
            disabled={resetting}
            onChange={(e) => setResetAck(e.target.checked)}
          />
          {t("reset.acknowledge")}
        </label>
        {resetting && (
          <p className="alert alert-warn" role="status">
            {t("reset.running")}
          </p>
        )}
        <div className="editor-row">
          {/* The checkbox plus this two-step ConfirmButton are both required
              before the engine can run (owner decision) — the
              second click names its own consequence. */}
          <ConfirmButton
            what={t("reset.confirmWhat")}
            className="btn btn-danger"
            disabled={!resetAck || resetting}
            onConfirm={runFactoryReset}
          >
            {t("reset.run")}
          </ConfirmButton>
        </div>
      </section>
    </div>
  );
}

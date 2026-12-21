// The phone's Settings screen: the pairing card, the reminder and
// diagnostics facts, and the danger zone's two-step factory reset (F-1).
// This is the one driver call among the phone's screens —
// `src/reset-gate.test.ts` pins it as one of exactly two call sites.

import { invoke } from "@tauri-apps/api/core";
import {
  isPermissionGranted,
  requestPermission,
} from "@tauri-apps/plugin-notification";
import { useEffect, useRef, useState } from "react";
import {
  publishUiLocale,
  readMobileDiagnostics,
  settingsRepo,
} from "../../data/app.ts";
import { factoryReset } from "../../data/driver.ts";
import {
  type BiometricStatus,
  biometricStatus,
} from "../../lib/android-biometric.ts";
import { isAndroidPlatform } from "../../lib/android-reminders.ts";
import {
  classifyPin,
  MIN_PIN_LENGTH,
  type PinChangeDraft,
  type PinState,
  pinChangeProblem,
  pinStateProblem,
  securityReloadNeeded,
} from "../../lib/appLock.ts";
import {
  BIOMETRIC_TOGGLE_REASON,
  biometricToggleBlock,
} from "../../lib/biometricUnlock.ts";
import {
  hashAnswer,
  hashPin,
  type PinHash,
  verifyPin,
} from "../../lib/crypto.ts";
import { errText } from "../../lib/errors.ts";
import {
  isLocale,
  LOCALE_LABELS,
  LOCALES,
  type Locale,
  loadLocaleCatalogue,
  type MessageKey,
  setLocale,
} from "../../lib/i18n.ts";
import { formatBytes } from "../../lib/mobileSettings.ts";
import {
  type ResetAttempt,
  resetAttemptFromError,
  resetAttemptFromOutcome,
  resetPinAccepted,
} from "../../lib/reset.ts";
import { SETTING_KEYS, THEMES, type Theme } from "../../lib/settings.ts";
import { applyThemeChrome } from "../../lib/themeChrome.ts";
import { Dialog } from "../Dialog.tsx";
import { HelpTip } from "../HelpTip.tsx";
import { MobilePairingCard } from "../MobilePairingCard.tsx";
import { useToast } from "../Toast.tsx";
import { useLocale, useT } from "../useTranslation.ts";
import { MobileBackupCard } from "./backup.tsx";
import { LoadingMessage } from "./common.tsx";
import { MobileScreen } from "./ui.tsx";

type ExactState = "exact" | "inexact" | "unknown";

/**
 * The reset act's step: no dialog open, the consequence disclosure (with the
 * PIN gate), or the second, explicit "Erase everything" confirmation.
 */
type ResetStage = "idle" | "confirm" | "erase";

interface SettingsFacts {
  /** The bundle version this APK carries — the phone has no About screen. */
  appVersion: string | null;
  schemaVersion: number | null;
  databaseBytes: number | null;
  backing: string | null;
  exact: ExactState;
  notifications: boolean | null;
  /**
   * The lock screen's own classification of `pin_hash`, read here rather than
   * re-derived: `null` means "not read yet", which is what keeps the reset act
   * disabled until the question has actually been answered — a PIN state the
   * screen assumed could only ever fail open.
   */
  pin: PinState | null;
}

const EMPTY_FACTS: SettingsFacts = {
  appVersion: null,
  schemaVersion: null,
  databaseBytes: null,
  backing: null,
  exact: "unknown",
  notifications: null,
  pin: null,
};

/**
 * The phone's Settings (Phase B session 4, H.1).
 *
 * Every claim here is read from the device, never assumed: the sync status is
 * honestly off, the pairing block is a labelled prototype, the permission rows
 * ask the OS, and the diagnostics come from SQLite's counters and the wrapped
 * key's own header. Controls that belong to the desktop (tray, key export,
 * updater) are absent rather than disabled.
 *
 * The danger zone at the bottom is the phone half of F-1's fix: a deliberate
 * act that runs the SAME engine the desktop's Settings and Android's key-loss
 * flow use, behind the consequence disclosure, the app PIN (when one is set)
 * and a second explicit confirmation.
 */
export function SettingsScreen({
  onOpenWater,
  onResetFinished,
  onSecurityChanged,
}: {
  /**
   * The phone's own water setup page. Water settings are device-local, so the
   * desktop's goal never reaches this phone and this entry is the way in.
   */
  onOpenWater: () => void;
  /**
   * Where a finished attempt lands — the shell's top-level handler, which
   * replaces the workspace with the terminal result screen. Same seam the
   * desktop's Settings page uses, so both paths end in one place.
   */
  onResetFinished: (attempt: ResetAttempt) => void;
  /**
   * Re-reads the shell's security state after a PIN or security-question
   * change, so the next lock verifies against the new hash.
   */
  onSecurityChanged: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const [facts, setFacts] = useState<SettingsFacts>(EMPTY_FACTS);
  const [loaded, setLoaded] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [theme, setThemeState] = useState<Theme>("dark");
  const [diagnosticsFailed, setDiagnosticsFailed] = useState(false);
  const [asking, setAsking] = useState(false);
  const [opening, setOpening] = useState(false);
  const [languageFailed, setLanguageFailed] = useState(false);

  // The reset act's two-step state machine: `confirm` is the consequence
  // disclosure (plus the PIN gate), `erase` is the second, explicit
  // confirmation that actually runs the engine. `idle` is the only state with
  // no dialog on screen.
  const [resetStage, setResetStage] = useState<ResetStage>("idle");
  // One dialog for both steps (see the danger-zone comment): the heading id
  // follows the stage so `aria-labelledby` always names what is on screen.
  const resetTitleId =
    resetStage === "erase" ? "mobile-reset-erase-title" : "mobile-reset-title";
  const [pinEntry, setPinEntry] = useState("");
  const [pinWrong, setPinWrong] = useState(false);
  const [checkingPin, setCheckingPin] = useState(false);
  /** The pinned double-submit guard for the PIN check (submit-guards): a ref,
   *  raised before the first `await`, so a second tap cannot start a second
   *  PBKDF2 derivation before React has re-rendered. */
  const checkingPinRef = useRef(false);
  const [resetting, setResetting] = useState(false);
  /** The pinned double-submit guard for the engine itself: a second engine run
   *  would race the first one's file deletions mid-flight. */
  const resettingRef = useRef(false);

  /**
   * Biometric unlock: the phone's answer, the stored choice, and the PIN
   * confirmation D3 requires before the choice can be switched on.
   *
   * `biometric === null` is "not read yet": the row renders nothing rather
   * than a toggle with an assumed reason.
   */
  const [biometric, setBiometric] = useState<BiometricStatus | null>(null);
  const [biometricOn, setBiometricOn] = useState(false);
  const [bioConfirm, setBioConfirm] = useState(false);
  const [bioPin, setBioPin] = useState("");
  const [bioPinWrong, setBioPinWrong] = useState(false);
  const [bioBusy, setBioBusy] = useState(false);
  /** Synchronous half of the double-submit rule: PIN verification costs a
   *  600k-iteration derivation, so a second tap must be refused before React
   *  has re-rendered. */
  const bioBusyRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    setDiagnosticsFailed(false);
    // One fact per promise: a permission or diagnostic that cannot be read
    // must not blank the ones that can.
    void (async () => {
      const [
        appVersion,
        diagnostics,
        backing,
        exact,
        permission,
        rawPin,
        storedTheme,
        bioStatus,
        bioEnabled,
      ] = await Promise.all([
        // Dynamic, like the desktop's About line: no Tauri API in a browser build.
        import("@tauri-apps/api/app")
          .then(({ getVersion }) => getVersion())
          .catch(() => null),
        readMobileDiagnostics().catch(() => null),
        invoke<string>("keystore_backing").catch(() => null),
        invoke<string>("reminder_exact_state").catch(() => null),
        isPermissionGranted().catch(() => null),
        settingsRepo.getRaw(SETTING_KEYS.pinHash).then(
          (value) => value,
          () => null,
        ),
        settingsRepo.getTheme().catch(() => null),
        // The phone's own answer, and this device's stored choice. A failed
        // read of either is not an error state: the toggle simply stays off,
        // which is the safe direction.
        biometricStatus().catch(() => null),
        settingsRepo.getBiometricUnlock().catch(() => false),
      ]);
      if (cancelled) return;
      setThemeState(storedTheme ?? "dark");
      setBiometric(bioStatus);
      setBiometricOn(bioEnabled);
      setDiagnosticsFailed(diagnostics === null);
      setFacts({
        appVersion,
        schemaVersion: diagnostics?.schemaVersion ?? null,
        databaseBytes: diagnostics?.databaseBytes ?? null,
        backing,
        exact: exact === "exact" || exact === "inexact" ? exact : "unknown",
        notifications: permission,
        pin:
          rawPin === null
            ? { kind: "unreadable", reason: "corrupt" }
            : classifyPin(rawPin),
      });
      setLoaded(true);
    })().catch(() => {
      if (!cancelled) {
        setDiagnosticsFailed(true);
        setLoaded(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  /**
   * F-4: the phone's theme control. The theme itself is device-local
   * (§2.2 — settings never sync), stored by the same settings repo the
   * desktop uses, and App's boot already applies it to both shells; the
   * phone simply had no control that could change it, so it sat on the
   * dark default forever. Presentation first (the desktop language
   * switch's rule): repaint at once, persist after; a failed persist
   * restores the previous theme rather than leaving the screen
   * claiming a choice that would not survive a restart.
   */
  const applyTheme = async (next: Theme) => {
    if (next === theme) return;
    const previous = theme;
    setThemeState(next);
    document.documentElement.dataset.theme = next;
    applyThemeChrome(next);
    setSaveFailed(false);
    try {
      await settingsRepo.setTheme(next);
    } catch {
      setThemeState(previous);
      document.documentElement.dataset.theme = previous;
      applyThemeChrome(previous);
      setSaveFailed(true);
    }
  };

  /**
   * Presentation first, like the desktop language switch: load the Burmese
   * catalogue, switch the store, tell the tray/boot dialogs, then persist. A
   * failed persist shows a plain line and keeps the readable language on screen.
   */
  const changeLocale = async (next: Locale) => {
    if (!isLocale(next)) return;
    setLanguageFailed(false);
    try {
      await loadLocaleCatalogue(next);
    } catch {
      setLanguageFailed(true);
      return;
    }
    setLocale(next);
    publishUiLocale(next);
    try {
      await settingsRepo.setLocale(next);
    } catch {
      setLanguageFailed(true);
    }
  };

  const askNotifications = async () => {
    setAsking(true);
    setSaveFailed(false);
    try {
      const answer = await requestPermission();
      setFacts((current) => ({
        ...current,
        notifications: answer === "granted",
      }));
    } catch {
      setFacts((current) => ({ ...current, notifications: null }));
      setSaveFailed(true);
    } finally {
      setAsking(false);
    }
  };

  const openExact = async () => {
    setOpening(true);
    setSaveFailed(false);
    try {
      await invoke("reminder_open_exact_alarm_settings");
    } catch {
      // The OS screen may refuse; say so instead of pretending it opened.
      setSaveFailed(true);
    } finally {
      setOpening(false);
    }
  };

  /** Close whichever dialog is open, and forget the half-typed PIN with it. */
  const closeResetDialog = () => {
    setResetStage("idle");
    setPinEntry("");
    setPinWrong(false);
  };

  /**
   * Step 1 → step 2: the PIN gate (F-1 — a borrowed phone must not be
   * wipeable from Settings). The decision is `lib/reset.ts`'s pure
   * `resetPinAccepted`: no PIN set needs no proof, an unreadable PIN fails
   * closed, a stored PIN must verify. This is only the wiring around it —
   * advance the stage on `true`, say so on `false`.
   */
  const advancePastPin = async () => {
    if (checkingPinRef.current) return;
    const pin = facts.pin;
    // Not read yet. The Continue button is disabled in that state; this return
    // is what keeps a keyboard path from advancing on an assumed answer.
    if (pin === null) return;
    checkingPinRef.current = true;
    setCheckingPin(true);
    setPinWrong(false);
    try {
      if (!(await resetPinAccepted(pin, pinEntry))) {
        setPinWrong(true);
        return;
      }
      setResetStage("erase");
    } finally {
      checkingPinRef.current = false;
      setCheckingPin(false);
    }
  };

  /**
   * Step 2 → the engine: the SECOND sanctioned call site of `factoryReset()`
   * in the app (the desktop's guarded Settings handler is the first; both are
   * pinned by `src/reset-gate.test.ts`, because the policy gate is
   * frontend-only by design and the tests are what keep it true).
   *
   * Reachable from the erase dialog's button alone, and refused here unless
   * the stage machine says the PIN gate already passed — the same shape as the
   * desktop's `runFactoryReset`, down to the double-submit ref and the attempt
   * handed straight to the shell. The attempt, resolved outcome OR throw, ends
   * up on the terminal result screen, which owns the restart behind the
   * complete-check; this screen never restarts the app itself.
   */
  const runPhoneReset = async () => {
    if (resettingRef.current) return;
    if (resetStage !== "erase") return;
    resettingRef.current = true;
    setResetting(true);
    try {
      onResetFinished(resetAttemptFromOutcome(await factoryReset()));
    } catch (e) {
      // An IPC failure is an incomplete attempt, never a success: no report
      // arrived, so nothing may be assumed about what was removed.
      onResetFinished(resetAttemptFromError(errText(e)));
    } finally {
      resettingRef.current = false;
      setResetting(false);
    }
  };

  /**
   * The Settings toggle's two sides (D3).
   *
   * Turning OFF is immediate and free: the shortcut is coming off, and asking
   * for proof to disable something is how a lockout becomes permanent. Turning
   * ON verifies the current PIN first — it stands beside the PIN lock, so
   * whoever is merely holding an unlocked phone must not be able to arm it.
   * A wrong PIN changes nothing and says so.
   */
  const changeBiometric = async (next: boolean) => {
    if (bioBusyRef.current) return;
    if (!next) {
      bioBusyRef.current = true;
      setBioBusy(true);
      try {
        setSaveFailed(false);
        await settingsRepo.setBiometricUnlock(false);
        setBiometricOn(false);
        setBioConfirm(false);
        setBioPin("");
        setBioPinWrong(false);
      } catch {
        // A failed write leaves the toggle where it was and says so.
        setSaveFailed(true);
      } finally {
        bioBusyRef.current = false;
        setBioBusy(false);
      }
      return;
    }
    const pin = facts.pin;
    if (pin === null || pin.kind !== "stored") return;
    bioBusyRef.current = true;
    setBioBusy(true);
    setBioPinWrong(false);
    try {
      if (!(await verifyPin(bioPin, pin.hash))) {
        setBioPinWrong(true);
        return;
      }
      setSaveFailed(false);
      await settingsRepo.setBiometricUnlock(true);
      setBiometricOn(true);
      setBioConfirm(false);
      setBioPin("");
    } catch {
      // Same rule as turning off: nothing changes unless the row was written,
      // and the screen says the save failed.
      setSaveFailed(true);
    } finally {
      bioBusyRef.current = false;
      setBioBusy(false);
    }
  };

  const pinSet = facts.pin?.kind === "stored";
  const biometricBlock =
    biometric === null
      ? null
      : biometricToggleBlock({ pinSet, status: biometric });

  const pinText =
    facts.pin === null
      ? ""
      : facts.pin.kind === "stored"
        ? t("mobile.settings.pinStored")
        : facts.pin.kind === "absent"
          ? t("mobile.settings.pinAbsent")
          : t("mobile.settings.pinUnreadable");

  // No control is drawn before the stored values arrive: a pre-load theme
  // button or fact row would state a choice the phone has not read yet.
  if (!loaded) {
    return (
      <MobileScreen>
        <LoadingMessage loading />
      </MobileScreen>
    );
  }

  return (
    <MobileScreen>
      {saveFailed ? (
        <p className="mobile-error" role="alert">
          {t("mobile.settings.saveFailed")}
        </p>
      ) : null}
      <h2 className="mobile-section-title">
        {t("mobile.settings.appearanceHeading")}
      </h2>
      <div className="mobile-card">
        <fieldset className="theme-segmented">
          <legend className="visually-hidden">
            {t("mobile.settings.appearanceHeading")}
          </legend>
          {THEMES.map((option) => {
            const on = theme === option.value;
            return (
              <button
                key={option.value}
                type="button"
                className={on ? "btn is-on" : "btn"}
                aria-pressed={on}
                onClick={() => void applyTheme(option.value)}
              >
                {t(`mobile.settings.${option.key}` as MessageKey)}
              </button>
            );
          })}
        </fieldset>
      </div>

      <h2 className="mobile-section-title">{t("settings.language")}</h2>
      <div className="mobile-card">
        <select
          className="input"
          aria-label={t("settings.language")}
          value={locale}
          onChange={(event) => void changeLocale(event.target.value as Locale)}
        >
          {LOCALES.map((option) => (
            <option key={option} value={option}>
              {LOCALE_LABELS[option]}
            </option>
          ))}
        </select>
        {languageFailed ? (
          <p className="mobile-error" role="alert">
            {t("mobile.settings.languageFailed")}
          </p>
        ) : null}
      </div>

      <div className="mobile-section-head">
        <h2 className="mobile-section-title">{t("settings.section.water")}</h2>
        <HelpTip text={t("mobile.settings.waterBody")} />
      </div>
      <div className="mobile-card">
        <button type="button" className="btn" onClick={onOpenWater}>
          {t("mobile.settings.waterOpen")}
        </button>
      </div>

      <h2 className="mobile-section-title">
        {t("mobile.settings.pairHeading")}
      </h2>
      <MobilePairingCard />

      <h2 className="mobile-section-title">
        {t("mobile.settings.permissionsHeading")}
      </h2>
      <div className="mobile-card">
        <div className="mobile-section-head">
          <p className="mobile-fact-term">
            {t("mobile.settings.notifications")}
          </p>
          <HelpTip text={t("mobile.settings.notificationsNote")} />
        </div>
        <p className="mobile-row-text">
          {facts.notifications === null
            ? t("mobile.settings.notificationsUnknown")
            : facts.notifications
              ? t("mobile.settings.notificationsOn")
              : t("mobile.settings.notificationsOff")}
        </p>
        {facts.notifications === false ? (
          <button
            type="button"
            className="btn btn-primary"
            disabled={asking}
            onClick={() => void askNotifications()}
          >
            {t("mobile.settings.enableNotifications")}
          </button>
        ) : null}
      </div>
      <div className="mobile-card">
        <p className="mobile-fact-term">{t("mobile.settings.exactAlarms")}</p>
        <p className="mobile-row-text">
          {facts.exact === "exact"
            ? t("mobile.settings.exactOn")
            : facts.exact === "inexact"
              ? t("mobile.settings.exactOff")
              : t("mobile.settings.exactUnknown")}
        </p>
        {facts.exact === "inexact" ? (
          <button
            type="button"
            className="btn btn-ghost"
            disabled={opening}
            onClick={() => void openExact()}
          >
            {t("mobile.settings.openExact")}
          </button>
        ) : null}
      </div>

      <div className="mobile-section-head">
        <h2 className="mobile-section-title">
          {t("mobile.settings.securityHeading")}
        </h2>
        <HelpTip
          text={`${t("mobile.settings.encryption")} ${t("mobile.settings.keyLoss")}`}
        />
      </div>
      <ul className="mobile-list">
        {pinText !== "" ? <li className="mobile-row-text">{pinText}</li> : null}
        <li className="mobile-row-text">{t("mobile.settings.screenshots")}</li>
      </ul>
      <div className="mobile-card">
        {facts.pin?.kind === "stored" ? (
          <ChangePinForm
            onSecurityChanged={onSecurityChanged}
            onPinHashChanged={(hash) =>
              // Refresh this screen's copy at once: the biometric-enable and
              // factory-reset gates verify against `facts.pin`, and a stale
              // hash kept accepting the OLD PIN until Settings was left.
              setFacts((current) => ({
                ...current,
                pin: { kind: "stored", hash },
              }))
            }
          />
        ) : (
          <button type="button" className="btn" disabled>
            {t("settings.changePin")}
          </button>
        )}
      </div>
      {/* The phone's Settings is the Android shell (App.tsx picks MobileShell
          on the same platform signal), so desktop never renders this block. */}
      {isAndroidPlatform() && biometric !== null ? (
        <div className="mobile-card">
          <div className="mobile-section-head">
            <p className="mobile-fact-term">{t("settings.biometric.label")}</p>
            <HelpTip text={t("settings.biometric.description")} />
          </div>
          {biometricBlock !== null ? (
            <>
              <p className="mobile-row-text">
                {t(BIOMETRIC_TOGGLE_REASON[biometricBlock])}
              </p>
              <button
                type="button"
                className="btn"
                disabled
                aria-pressed={false}
              >
                {t("settings.biometric.label")}
              </button>
            </>
          ) : bioConfirm && !biometricOn ? (
            <>
              <label>
                {t("settings.biometric.pinPrompt")}
                <input
                  className="input"
                  type="password"
                  autoComplete="current-password"
                  value={bioPin}
                  disabled={bioBusy}
                  onChange={(event) => {
                    setBioPin(event.target.value);
                    setBioPinWrong(false);
                  }}
                />
              </label>
              {bioPinWrong ? (
                <p className="mobile-error" role="alert">
                  {t("settings.biometric.wrongPin")}
                </p>
              ) : null}
              <div className="row-actions">
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={bioBusy}
                  onClick={() => {
                    setBioConfirm(false);
                    setBioPin("");
                    setBioPinWrong(false);
                  }}
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={bioBusy || bioPin === ""}
                  onClick={() => void changeBiometric(true)}
                >
                  {bioBusy
                    ? t("common.checking")
                    : t("settings.biometric.turnOn")}
                </button>
              </div>
            </>
          ) : (
            <button
              type="button"
              className={biometricOn ? "btn is-on" : "btn"}
              aria-pressed={biometricOn}
              disabled={bioBusy}
              onClick={() => {
                if (biometricOn) {
                  void changeBiometric(false);
                  return;
                }
                setBioPin("");
                setBioPinWrong(false);
                setBioConfirm(true);
              }}
            >
              {biometricOn
                ? t("settings.biometric.turnOff")
                : t("settings.biometric.turnOn")}
            </button>
          )}
        </div>
      ) : null}

      <MobileBackupCard />

      <details>
        <summary className="mobile-section-title">
          {t("mobile.settings.diagnosticsHeading")}
        </summary>
        {diagnosticsFailed ? (
          <p className="mobile-error" role="alert">
            {t("mobile.settings.diagnosticsFailed")}
          </p>
        ) : null}
        <dl className="mobile-facts">
          <dt>{t("mobile.settings.appVersion")}</dt>
          <dd>{facts.appVersion ?? t("mobile.settings.unknown")}</dd>
          <dt>{t("mobile.settings.schemaVersion")}</dt>
          <dd>{facts.schemaVersion ?? t("mobile.settings.unknown")}</dd>
          <dt>{t("mobile.settings.databaseSize")}</dt>
          <dd>
            {facts.databaseBytes === null
              ? t("mobile.settings.unknown")
              : formatBytes(facts.databaseBytes)}
          </dd>
          <dt>{t("mobile.settings.keystoreBacking")}</dt>
          <dd>{facts.backing ?? t("mobile.settings.unknown")}</dd>
        </dl>
      </details>

      {/* F-1's phone-side act. Two steps in ONE dialog on purpose: this
          button only opens the disclosure (consequences + the app PIN when
          one is set), and the engine stays unreachable until the second
          step's own button — which `src/reset-gate.test.ts` pins from the
          source. One dialog, not two: swapping dialogs raced the phone
          history trap (the first dialog's cleanup `history.back()` is async
          and popped the second dialog's entry, closing it instantly), so
          the stage swaps content inside a single Dialog and its one history
          entry. */}
      <h2 className="mobile-section-title">{t("mobile.reset.title")}</h2>
      <div className="mobile-card">
        <p className="mobile-row-text">{t("mobile.reset.lead")}</p>
        {/* Disabled until the PIN question has actually been ANSWERED:
            `facts.pin === null` means "not read yet", and an act that must
            fail closed may not start from an assumed answer. */}
        <button
          type="button"
          className="btn btn-danger"
          disabled={facts.pin === null || resetting}
          onClick={() => {
            setPinEntry("");
            setPinWrong(false);
            setResetStage("confirm");
          }}
        >
          {t("mobile.reset.action")}
        </button>
      </div>

      {resetStage !== "idle" ? (
        <Dialog
          sheet
          labelledBy={resetTitleId}
          onClose={closeResetDialog}
          locked={checkingPin || resetting}
        >
          {resetStage === "confirm" ? (
            <>
              <h2 className="editor-title" id={resetTitleId}>
                {t("mobile.reset.dialogTitle")}
              </h2>
              <ul className="mobile-list">
                <li className="mobile-row-text">
                  {t("mobile.reset.consequenceDatabase")}
                </li>
                <li className="mobile-row-text">
                  {t("mobile.reset.consequencePairing")}
                </li>
                <li className="mobile-row-text">
                  {t("mobile.reset.consequenceFirstRun")}
                </li>
                <li className="mobile-row-text">
                  {t("mobile.reset.consequenceDesktop")}
                </li>
                <li className="mobile-row-text">
                  {t("mobile.reset.consequenceLost")}
                </li>
              </ul>
              {facts.pin?.kind === "unreadable" ? (
                <p className="mobile-error" role="alert">
                  {t("mobile.reset.pinUnreadable")}
                </p>
              ) : null}
              {facts.pin?.kind === "stored" ? (
                <label>
                  {t("mobile.reset.pinLabel")}
                  <input
                    className="input"
                    type="password"
                    autoComplete="current-password"
                    value={pinEntry}
                    disabled={checkingPin || resetting}
                    onChange={(event) => {
                      setPinEntry(event.target.value);
                      setPinWrong(false);
                    }}
                  />
                </label>
              ) : null}
              {pinWrong ? (
                <p className="mobile-error" role="alert">
                  {t("mobile.reset.pinWrong")}
                </p>
              ) : null}
              <div className="row-actions">
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={checkingPin || resetting}
                  onClick={closeResetDialog}
                >
                  {t("common.cancel")}
                </button>
                {/* Continue is unreachable while the PIN state is unknown or
                  unreadable — both fail closed — and needs an entry to check. */}
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={
                    checkingPin ||
                    resetting ||
                    facts.pin === null ||
                    facts.pin.kind === "unreadable" ||
                    (facts.pin.kind === "stored" && pinEntry === "")
                  }
                  onClick={() => void advancePastPin()}
                >
                  {checkingPin
                    ? t("common.checking")
                    : t("mobile.reset.continue")}
                </button>
              </div>
            </>
          ) : (
            <>
              <h2 className="editor-title" id={resetTitleId}>
                {t("mobile.reset.confirmTitle")}
              </h2>
              <p className="muted">{t("mobile.reset.confirmBody")}</p>
              <ul className="mobile-list">
                <li className="mobile-row-text">
                  {t("mobile.reset.consequenceDesktop")}
                </li>
                <li className="mobile-row-text">
                  {t("mobile.reset.consequenceLost")}
                </li>
              </ul>
              {resetting ? (
                <p className="alert alert-warn" role="status">
                  {t("mobile.reset.running")}
                </p>
              ) : null}
              <div className="row-actions">
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={resetting}
                  onClick={closeResetDialog}
                >
                  {t("common.cancel")}
                </button>
                {/* The one entry to the engine on this screen — and only while the
                  stage machine says the PIN gate above has already passed. */}
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={resetting}
                  onClick={() => void runPhoneReset()}
                >
                  {t("mobile.reset.erase")}
                </button>
              </div>
            </>
          )}
        </Dialog>
      ) : null}
    </MobileScreen>
  );
}

const EMPTY_PIN_DRAFT: PinChangeDraft = {
  current: "",
  next: "",
  confirm: "",
  question: "",
  answer: "",
};

/**
 * Change the app PIN and (optionally) the security question/answer pair.
 *
 * An inline card, not a bottom sheet: the phone's Settings edits save on tap,
 * so the form has one button that writes at once and no Cancel step. Same
 * rules as the desktop form: the stored PIN is classified, the current PIN is
 * verified against it, `pinChangeProblem` validates the new PIN and pair, and
 * one `setManyJSON` writes the hash rows together. The shell's security state
 * is reloaded through `onSecurityChanged` so the next lock verifies against
 * the new hash.
 */
function ChangePinForm({
  onSecurityChanged,
  onPinHashChanged,
}: {
  onSecurityChanged: () => void;
  /** Hands the new stored hash back so the screen's gates verify against it. */
  onPinHashChanged: (hash: PinHash) => void;
}) {
  const t = useT();
  const toast = useToast();
  const [draft, setDraft] = useState<PinChangeDraft>(EMPTY_PIN_DRAFT);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  const setField = (field: keyof PinChangeDraft, value: string) => {
    setDraft((current) => ({ ...current, [field]: value }));
    setError(null);
  };

  const submit = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const state = classifyPin(
        await settingsRepo.getRaw(SETTING_KEYS.pinHash),
      );
      if (state.kind !== "stored") {
        setError(t(pinStateProblem(state) ?? "settings.pinAbsent"));
        return;
      }
      let matches = false;
      try {
        matches = await verifyPin(draft.current, state.hash);
      } catch {
        matches = false;
      }
      if (!matches) {
        setError(t("settings.pinWrong"));
        return;
      }
      const problem = pinChangeProblem(draft);
      if (problem !== null) {
        setError(t(problem, { count: MIN_PIN_LENGTH }));
        return;
      }
      const question = draft.question.trim();
      const answer = draft.answer.trim();
      const changes: { key: string; value: unknown }[] = [
        { key: SETTING_KEYS.pinHash, value: await hashPin(draft.next) },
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
      onPinHashChanged(changes[0]?.value as PinHash);
      setDraft(EMPTY_PIN_DRAFT);
      // Re-read the security state: the shell's `boot.pin` is what the lock
      // screen verifies against, so without this the next lock rejects the PIN
      // just set and accepts the previous one.
      if (securityReloadNeeded(changes.map((change) => change.key))) {
        onSecurityChanged();
      }
      toast.success(t("settings.pinUpdated"));
    } catch {
      setError(t("mobile.settings.changePinFailed"));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <form
      className="mobile-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label className="mobile-field">
        <span>{t("settings.currentPin")}</span>
        <input
          className="input"
          type="password"
          autoComplete="current-password"
          value={draft.current}
          disabled={busy}
          onChange={(event) => setField("current", event.currentTarget.value)}
        />
      </label>
      <label className="mobile-field">
        <span>{t("settings.newPin", { count: MIN_PIN_LENGTH })}</span>
        <input
          className="input"
          type="password"
          autoComplete="new-password"
          value={draft.next}
          disabled={busy}
          onChange={(event) => setField("next", event.currentTarget.value)}
        />
      </label>
      <label className="mobile-field">
        <span>{t("settings.confirmNewPin")}</span>
        <input
          className="input"
          type="password"
          autoComplete="new-password"
          value={draft.confirm}
          disabled={busy}
          onChange={(event) => setField("confirm", event.currentTarget.value)}
        />
      </label>
      <label className="mobile-field">
        <span>{t("settings.newQuestion")}</span>
        <input
          className="input"
          type="text"
          value={draft.question}
          disabled={busy}
          onChange={(event) => setField("question", event.currentTarget.value)}
        />
      </label>
      <label className="mobile-field">
        <span>{t("settings.newAnswer")}</span>
        <input
          className="input"
          type="password"
          autoComplete="off"
          value={draft.answer}
          disabled={busy}
          onChange={(event) => setField("answer", event.currentTarget.value)}
        />
      </label>
      {error !== null ? (
        <p className="mobile-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="mobile-actions">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? t("settings.changingPin") : t("settings.changePin")}
        </button>
      </div>
    </form>
  );
}

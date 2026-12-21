// P3f lock screens: first-run PIN setup (required — never
// skippable) and the lock screen with its security-question fallback.
// The PIN is stored only as a salted PBKDF2-SHA256 hash (600k iterations)
// in the settings table; the fallback stores the same kind of hash for the
// answer. There is NO online recovery and the UI says so plainly

import { useCallback, useEffect, useRef, useState } from "react";
import { publishUiLocale, settingsRepo } from "../data/boot.ts";
import {
  type BiometricStatus,
  biometricAuthenticate,
  biometricStatus,
} from "../lib/android-biometric.ts";
import { isAndroidPlatform } from "../lib/android-reminders.ts";
import {
  LOCK_RETRY_DELAY_MS,
  lockRetryDelayMs,
  MIN_PIN_LENGTH,
  type PinResetBlock,
  type PinUnreadable,
  pinResetBlocked,
} from "../lib/appLock.ts";
import {
  BIOMETRIC_OUTCOME_MESSAGE,
  biometricOffer,
} from "../lib/biometricUnlock.ts";
import {
  hashAnswer,
  hashPin,
  type PinHash,
  verifyAnswer,
  verifyPin,
} from "../lib/crypto.ts";
import { errText } from "../lib/errors.ts";
import {
  isLocale,
  LOCALE_LABELS,
  LOCALES,
  type Locale,
  loadLocaleCatalogue,
  type MessageKey,
  setLocale,
} from "../lib/i18n.ts";
import { SETTING_KEYS, THEMES, type Theme } from "../lib/settings.ts";
import { applyThemeChrome } from "../lib/themeChrome.ts";
import { HelpTip } from "./HelpTip.tsx";
import { type Translate, useLocale, useT } from "./useTranslation.ts";

/**
 * Language choice on every lock screen: someone who cannot read the PIN prompt
 * must be able to switch before they type anything. Presentation first, like
 * Settings; a failed save keeps the readable language on screen.
 */
function LockLanguage() {
  const t = useT();
  const locale = useLocale();
  const change = async (next: string) => {
    if (!isLocale(next)) return;
    await loadLocaleCatalogue(next);
    setLocale(next);
    publishUiLocale(next);
    await settingsRepo.setLocale(next).catch(() => undefined);
  };
  return (
    <div className="editor-actions">
      <label className="muted">
        {t("lock.language")}{" "}
        <select
          className="input"
          value={locale}
          onChange={(e) => void change(e.target.value)}
        >
          {LOCALES.map((code: Locale) => (
            <option key={code} value={code}>
              {LOCALE_LABELS[code]}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

/**
 * One sentence per refusal from `pinResetBlocked`, in the order that function
 * checks them. `unacknowledged` is the gate: the reset replaces the PIN
 * and the operator has not yet said they understand that.
 */
function resetProblemText(t: Translate, block: PinResetBlock): string {
  switch (block) {
    case "no-answer":
      return t("lock.reset.noAnswer");
    case "short-pin":
      return t("lock.reset.shortPin", { count: MIN_PIN_LENGTH });
    case "mismatch":
      return t("lock.error.pinMismatch");
    case "unacknowledged":
      return t("lock.reset.unacknowledged");
  }
}

/** Progress dots for PIN entry. Decorative — the input keeps the real value. */
function PinDots({ length }: { length: number }) {
  const slots = MIN_PIN_LENGTH;
  const filled = Math.min(length, slots);
  return (
    <div className="pin-dots" aria-hidden="true">
      {Array.from({ length: slots }, (_, i) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed-length progress
          key={`pin-dot-${i}`}
          className={`pin-dot${i < filled ? " is-filled" : ""}`}
        />
      ))}
      {length > slots ? (
        <span className="pin-dots-overflow">+{length - slots}</span>
      ) : null}
    </div>
  );
}

/** First-run flow: PIN + security question, both required. */
export function SetupScreen({
  onDone,
  initialTheme = "dark",
}: {
  initialTheme?: Theme;
  /** Entering the workspace is async (the shell re-reads its security state
   *  first); `submit` awaits it so a rejected entry surfaces here instead of
   *  as a floating rejection (G4). */
  onDone: () => Promise<void> | void;
}) {
  const t = useT();
  const [draft, setDraft] = useState({
    pin: "",
    confirm: "",
    question: "",
    answer: "",
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The pinned double-submit guard: hashing and writing
  // the first PIN is not idempotent from the user's side — a second click
  // before React re-renders would race the first write, and the screen that
  // follows unmounts this form anyway.
  const submittingRef = useRef(false);
  // Desktop first run: language + theme BEFORE the PIN, so the PIN form is
  // read in the chosen language and look. The phone keeps its existing
  // single screen (its lock language picker is already there).
  const [step, setStep] = useState<"welcome" | "pin">(
    isAndroidPlatform() ? "pin" : "welcome",
  );
  const [theme, setThemeChoice] = useState<Theme>(initialTheme);
  const chooseTheme = async (next: Theme) => {
    setThemeChoice(next);
    document.documentElement.dataset.theme = next;
    applyThemeChrome(next);
    await settingsRepo.setTheme(next).catch(() => undefined);
  };

  const submit = async () => {
    if (submittingRef.current) return;
    if (draft.pin.length < MIN_PIN_LENGTH) {
      setError(t("lock.error.pinShort", { count: MIN_PIN_LENGTH }));
      return;
    }
    if (draft.pin !== draft.confirm) {
      setError(t("lock.error.pinMismatch"));
      return;
    }
    if (draft.question.trim().length === 0) {
      setError(t("lock.error.questionRequired"));
      return;
    }
    if (draft.answer.trim().length === 0) {
      setError(t("lock.error.answerRequired"));
      return;
    }
    submittingRef.current = true;
    setBusy(true);
    try {
      const [pinHash, answerHash] = await Promise.all([
        hashPin(draft.pin),
        hashAnswer(draft.answer),
      ]);
      await settingsRepo.setManyJSON([
        { key: SETTING_KEYS.pinHash, value: pinHash },
        {
          key: SETTING_KEYS.securityQuestion,
          value: draft.question.trim(),
        },
        { key: SETTING_KEYS.securityAnswerHash, value: answerHash },
      ]);
      // Awaited (G4): the shell's entry re-reads security state before it
      // unlocks, and a failure there is an error on THIS form, not a
      // silently-dropped promise.
      await onDone();
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    } finally {
      submittingRef.current = false;
    }
  };

  if (step === "welcome") {
    return (
      <div className="lock-wrap">
        <div className="entry-form vault-narrow">
          <div className="lock-brand-head">
            <img
              className="lock-brand-mark"
              src="/brand/purple-memo-mark.png"
              alt=""
            />
            <h2 className="editor-title">{t("lock.setup.title")}</h2>
            <p className="page-subtitle">{t("lock.setup.appearance")}</p>
          </div>
          <LockLanguage />
          <fieldset className="theme-segmented">
            <legend className="visually-hidden">{t("settings.theme")}</legend>
            {THEMES.map((option) => (
              <button
                key={option.value}
                type="button"
                className={theme === option.value ? "btn is-on" : "btn"}
                aria-pressed={theme === option.value}
                onClick={() => void chooseTheme(option.value)}
              >
                {t(`settings.${option.key}` as MessageKey)}
              </button>
            ))}
          </fieldset>
          <div className="editor-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setStep("pin")}
            >
              {t("lock.setup.continue")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="lock-wrap">
      <form
        className="entry-form vault-narrow"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <LockLanguage />
        <div className="lock-brand-head">
          <img
            className="lock-brand-mark"
            src="/brand/purple-memo-mark.png"
            alt=""
          />
          <h2 className="editor-title">{t("lock.setup.title")}</h2>
          <p className="page-subtitle">{t("lock.setup.intro")}</p>
        </div>
        {error ? (
          <p className="alert alert-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="setup-step">
          <div className="setup-step-head">
            <span className="setup-step-indicator" aria-hidden="true">
              1
            </span>
            <div>
              <div className="setup-step-title">
                {t("lock.setup.choosePin")}
              </div>
              <p className="setup-step-note">
                {t("lock.setup.pinNote", { count: MIN_PIN_LENGTH })}
              </p>
            </div>
          </div>
          <PinDots length={draft.pin.length} />
          <div className="form-grid">
            <label>
              {t("lock.setup.pinLabel", { count: MIN_PIN_LENGTH })}
              <input
                className="input"
                type="password"
                autoComplete="new-password"
                placeholder="••••••"
                value={draft.pin}
                onChange={(e) => setDraft({ ...draft, pin: e.target.value })}
              />
            </label>
            <label>
              {t("lock.setup.confirmPin")}
              <input
                className="input"
                type="password"
                autoComplete="new-password"
                placeholder="••••••"
                value={draft.confirm}
                onChange={(e) =>
                  setDraft({ ...draft, confirm: e.target.value })
                }
              />
            </label>
          </div>
        </div>
        <div className="setup-step">
          <div className="setup-step-head">
            <span className="setup-step-indicator" aria-hidden="true">
              2
            </span>
            <div>
              <div className="setup-step-title">
                {t("lock.setup.recoveryTitle")}
              </div>
              <p className="setup-step-note">{t("lock.setup.recoveryNote")}</p>
            </div>
          </div>
          <label>
            {t("lock.setup.question")}
            <input
              className="input"
              placeholder={t("lock.setup.questionPlaceholder")}
              value={draft.question}
              onChange={(e) => setDraft({ ...draft, question: e.target.value })}
            />
          </label>
          <label>
            {t("lock.setup.answer")}
            <input
              className="input"
              placeholder={t("lock.setup.answerPlaceholder")}
              value={draft.answer}
              onChange={(e) => setDraft({ ...draft, answer: e.target.value })}
            />
          </label>
        </div>
        <div className="editor-actions">
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? t("lock.setup.busy") : t("lock.setup.submit")}
          </button>
        </div>
      </form>
    </div>
  );
}

interface LockScreenProps {
  /**
   * `undefined` only when the shell could not classify a stored PIN — the
   * `locked` gate in `lockGate` normally routes that case to `LockedScreen`
   * instead. It stays optional so this screen fails closed on its own too: it
   * renders the unrecoverable notice and never calls `verifyPin`.
   */
  pinHash: PinHash | undefined;
  question: string;
  /**
   * May be null when the stored settings lost the answer hash (corrupt row or
   * an import that replaced settings). The screen then fails closed: the PIN
   * is still required and the recovery fallback is simply unavailable —
   * never a route back to first-run setup.
   */
  answerHash: PinHash | null;
  /**
   * Entering the workspace is async (the shell re-reads its security state
   * before unlocking). Both submit paths await it, so a rejected entry lands
   * in their `catch` and shows an error instead of floating — and `busy`
   * stays raised until it settles (G4).
   */
  onUnlock: () => Promise<void> | void;
}

/**
 * Shown when a PIN **is** stored but cannot be read or trusted.
 * Deliberately offers nothing: no setup (that would overwrite the existing
 * PIN without verifying anything) and no unlock (there is no hash to verify
 * against). Restoring the row by hand or re-importing a known-good backup are
 * the only ways forward, and the notice says so instead of guessing.
 */
export function LockedScreen({ reason }: { reason: PinUnreadable }) {
  const t = useT();
  const detail: Record<PinUnreadable, string> = {
    corrupt: t("lock.unreadable.corrupt"),
    malformed: t("lock.unreadable.malformed"),
    "weak-iterations": t("lock.unreadable.weakIterations"),
  };
  return (
    <div className="lock-wrap">
      <div className="entry-form vault-narrow">
        <LockLanguage />
        <div className="lock-brand-head">
          <img
            className="lock-brand-mark"
            src="/brand/purple-memo-mark.png"
            alt=""
            width={44}
            height={44}
          />
          <h1>{t("lock.unreadable.title")}</h1>
        </div>
        <p className="alert alert-error" role="alert">
          {t("lock.unreadable.body", { detail: detail[reason] })}
        </p>
        <div className="editor-actions">
          <HelpTip text={t("lock.unreadable.help")} />
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => window.location.reload()}
          >
            {t("lock.unreadable.retry")}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Lock screen + forgotten-PIN fallback via the security question. */
export function LockScreen(p: LockScreenProps) {
  const t = useT();
  const [mode, setMode] = useState<"pin" | "forgot">("pin");
  const [pin, setPin] = useState("");
  const [draft, setDraft] = useState({
    answer: "",
    pin: "",
    confirm: "",
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [shaking, setShaking] = useState(false);
  /**
   * The forgotten-PIN fallback replaces the PIN, so it is the one control on
   * this screen that a person who is not the owner can use against the owner.
   * The consequence is stated in the form and this tick is
   * required before anything is written — cleared every time the form is
   * entered, so it is an acknowledgement, not a stored preference.
   */
  const [ack, setAck] = useState(false);
  /** Consecutive failed attempts across both paths (PIN + answer). Resets on
   *  the first success; past the free attempts the screen pauses
   *  `LOCK_RETRY_DELAY_MS` before another try.
   *
   *  A ref, not state (review P3-12). It used to be `useState` read inside
   *  `noteFailure`, but state is a render-time snapshot: two attempts landing
   *  inside the same PBKDF2 verify window both read the same value and both
   *  computed the same "next", counting N wrong guesses as 1. Under-counting is
   *  the direction that matters — it hands an attacker extra free attempts
   *  against a security control. (The review called it negligible because
   *  PBKDF2 dominates; the real reason is the miscount, not the cost.) A ref
   *  is read and written synchronously, so each attempt increments exactly
   *  once. No companion state: nothing renders the count, and keeping one would
   *  only ever be a second copy to fall out of step. */
  const failuresRef = useRef(0);
  const [cooling, setCooling] = useState(false);
  /**
   * The synchronous half of the submit guard (G4). `busy` and `cooling` are
   * React state and do not commit until after the current task, so a fast
   * double-Enter used to launch two concurrent 600k-iteration PBKDF2
   * derivations — and, past the free attempts, two overlapping cooldown
   * timers, where the first wakeup cleared `cooling` before the second
   * penalty had elapsed. A ref is read and written synchronously, so the
   * second press is refused before any work starts. One ref for both submit
   * paths: they both write `pin_hash`, so they must not overlap each other
   * either. (`SetupScreen.submit` pins the same shape — review P2-11.)
   */
  const submittingRef = useRef(false);
  /** The running cooldown timer, so unmount can cancel it (G4): `noteFailure`
   *  awaits it, and a leftover timer would resolve into state writes on an
   *  unmounted screen. */
  const cooldownTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * The biometric shortcut's two inputs: the setting and the phone's own
   * answer. Read once, on mount, and only on Android — a desktop has no
   * prompt, so it never asks and never invokes.
   *
   * `status` starts `null` ("not read yet"), which `biometricOffer` treats as
   * false: the shortcut appears when the phone has answered `available`, never
   * before. A phone whose enrolment changed since the read can only produce a
   * quiet failure line, never an unlock — the prompt itself re-checks.
   */
  const [biometric, setBiometric] = useState<{
    enabled: boolean;
    status: BiometricStatus | null;
  }>({ enabled: false, status: null });
  /** A prompt is outstanding, and the button is disabled while it is. */
  const [bioBusy, setBioBusy] = useState(false);
  /** The one quiet line D5 allows, as a key so it follows a language switch. */
  const [bioNote, setBioNote] = useState<MessageKey | null>(null);
  /** Synchronous half of the one-at-a-time rule: a second tap cannot start a
   *  second prompt before React has re-rendered the disabled button. */
  const bioBusyRef = useRef(false);
  /**
   * The auto-prompt runs once per mount (D2). A manual retry does not reset
   * this, so the timeout-`cancelled` prompt that follows a long wait cannot
   * re-trigger it in a loop.
   */
  const bioAutoPromptedRef = useRef(false);

  useEffect(() => {
    return () => {
      if (cooldownTimerRef.current !== null) {
        clearTimeout(cooldownTimerRef.current);
        cooldownTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!isAndroidPlatform()) return;
    let cancelled = false;
    void Promise.all([
      settingsRepo.getBiometricUnlock().catch(() => false),
      biometricStatus().catch((): BiometricStatus => "unavailable"),
    ]).then(([enabled, status]) => {
      if (!cancelled) setBiometric({ enabled, status });
    });
    return () => {
      cancelled = true;
    };
  }, []);

  /**
   * One prompt, on the phone's own surface.
   *
   * The renderer supplies the dialog's words: they come from the catalogue in
   * the language chosen inside the app, which the native bridge cannot read.
   * `success` calls the same `onUnlock` a correct PIN calls — the entry re-read
   * behind it is unchanged, and nothing here writes a setting.
   */
  const unlockWithBiometric = useCallback(async () => {
    if (bioBusyRef.current) return;
    bioBusyRef.current = true;
    setBioBusy(true);
    setBioNote(null);
    try {
      const outcome = await biometricAuthenticate({
        title: t("lock.biometric.promptTitle"),
        negativeButton: t("lock.biometric.usePin"),
      });
      if (outcome === "success") {
        failuresRef.current = 0;
        try {
          await p.onUnlock();
        } catch (e) {
          // The prompt did its job; the entry behind it failed. That is the
          // PIN path's own error, in the same place it reports it.
          setError(errText(e));
        }
        return;
      }
      setBioNote(BIOMETRIC_OUTCOME_MESSAGE[outcome]);
    } catch {
      // A command that cannot even be reached is the same non-result as the
      // bridge's own `unavailable`: say so quietly and leave the PIN pad up.
      setBioNote(BIOMETRIC_OUTCOME_MESSAGE.failed);
    } finally {
      bioBusyRef.current = false;
      setBioBusy(false);
    }
  }, [p.onUnlock, t]);

  const offerBiometric = biometricOffer({
    enabled: biometric.enabled,
    pinSet: p.pinHash !== undefined,
    status: biometric.status,
    stage: mode === "pin" ? "pin" : "forgot",
  });

  useEffect(() => {
    if (!offerBiometric || bioAutoPromptedRef.current) return;
    bioAutoPromptedRef.current = true;
    void unlockWithBiometric();
  }, [offerBiometric, unlockWithBiometric]);

  const noteFailure = async () => {
    const next = failuresRef.current + 1;
    failuresRef.current = next;
    setShaking(true);
    const waitMs = lockRetryDelayMs(next);
    if (waitMs > 0) {
      setCooling(true);
      setError(
        t("lock.error.tooMany", { seconds: LOCK_RETRY_DELAY_MS / 1000 }),
      );
      await new Promise<void>((resolve) => {
        cooldownTimerRef.current = setTimeout(() => {
          cooldownTimerRef.current = null;
          resolve();
        }, waitMs);
      });
      // A success cannot land while cooling (both submitters return early),
      // so unconditionally clearing here never wipes a newer state.
      setCooling(false);
      setError(null);
    }
  };

  const unlockWithPin = async () => {
    // The synchronous guard first, then the cooldown (G4): `busy` is state
    // and commits too late to stop a double press.
    if (submittingRef.current) return;
    if (cooling) return;
    setShaking(false);
    // Fail closed: with no hash to verify against there is no correct answer,
    // so no PIN may unlock.
    if (p.pinHash === undefined) {
      setError(t("lock.unreadable.corrupt"));
      return;
    }
    submittingRef.current = true;
    setBusy(true);
    let wrong = false;
    try {
      if (await verifyPin(pin, p.pinHash)) {
        failuresRef.current = 0;
        await p.onUnlock();
      } else {
        wrong = true;
        setError(t("lock.error.wrongPin"));
        setPin("");
      }
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
      submittingRef.current = false;
    }
    // Deliberately OUTSIDE the try/finally (G4): `busy` is released before
    // the cooldown sleep, so the submit button can actually render
    // `cooling ? "Wait…" : …`. Held across the sleep it stayed `true` for
    // the whole 5-second penalty and "Wait…" was unreachable behind
    // `busy ? "Checking…" : …`. Re-entry during the sleep is refused by the
    // `cooling` check above — set synchronously before this first await.
    if (wrong) await noteFailure();
  };

  const resetPin = async () => {
    // Same synchronous guard as `unlockWithPin` (G4): both paths write
    // `pin_hash`, so they share one ref.
    if (submittingRef.current) return;
    if (cooling) return;
    setShaking(false);
    // Destructured so the verification below needs no cast. `pinResetBlocked`
    // re-checks it anyway — it fails closed for every caller — but the order
    // here keeps the rows below typesafe.
    const { answerHash } = p;
    if (answerHash === null) {
      setError(resetProblemText(t, "no-answer"));
      return;
    }
    // A blank answer never reaches PBKDF2 (G11): setup refuses whitespace-only
    // answers, so no stored hash can ever match "", and running the
    // 600k-iteration derive anyway would burn a retry attempt toward the
    // cooldown for what is a refusal, not a failed guess. Same sentence the
    // setup form gives for the same field, and checked before the busy flag
    // so nothing is raised for it.
    if (draft.answer.trim().length === 0) {
      setError(t("lock.error.answerRequired"));
      return;
    }
    // The whole rule lives in `pinResetBlocked` (pure, tested): a malformed
    // new PIN never reaches the write, and neither does an unacknowledged
    // reset — the answer alone must not replace the PIN. It also re-validates
    // the answer hash's shape and iteration floor, so a downgraded row from a
    // crafted backup fails closed here rather than in `verifyAnswer` (G1).
    const blocked = pinResetBlocked({
      answerHash,
      acknowledged: ack,
      pin: draft.pin,
      confirm: draft.confirm,
    });
    if (blocked !== null) {
      setError(resetProblemText(t, blocked));
      return;
    }
    submittingRef.current = true;
    setBusy(true);
    let wrong = false;
    try {
      if (await verifyAnswer(draft.answer, answerHash)) {
        await settingsRepo.setManyJSON([
          { key: SETTING_KEYS.pinHash, value: await hashPin(draft.pin) },
        ]);
        failuresRef.current = 0;
        await p.onUnlock();
      } else {
        wrong = true;
        setError(t("lock.error.wrongAnswer"));
      }
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
      submittingRef.current = false;
    }
    // Outside the try/finally for the same reason as `unlockWithPin` (G4).
    if (wrong) await noteFailure();
  };

  if (mode === "pin") {
    return (
      <div className="lock-wrap">
        <form
          className={`entry-form vault-narrow${shaking ? " is-shaking" : ""}`}
          onSubmit={(e) => {
            e.preventDefault();
            void unlockWithPin();
          }}
        >
          <LockLanguage />
          <div className="lock-brand-head">
            <img
              className="lock-brand-mark"
              src="/brand/purple-memo-mark.png"
              alt=""
            />
            <h2 className="editor-title">{t("lock.title")}</h2>
            <p className="page-subtitle">{t("lock.intro")}</p>
          </div>
          {error ? (
            <p className="alert alert-error" role="alert">
              {error}
            </p>
          ) : null}
          <label>
            {t("lock.pinLabel")}
            <input
              className="input"
              type="password"
              autoComplete="current-password"
              placeholder={t("lock.pinPlaceholder")}
              value={pin}
              onChange={(e) => {
                setPin(e.target.value);
                setShaking(false);
              }}
            />
          </label>
          <PinDots length={pin.length} />
          <div className="editor-actions">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={busy || cooling || pin.length === 0}
            >
              {busy
                ? t("common.checking")
                : cooling
                  ? t("common.wait")
                  : t("lock.unlock")}
            </button>
            <span className="toolbar-spacer" />
            <button
              type="button"
              className="btn btn-ghost"
              // Disabled mid-flight and mid-cooldown (G4): switching forms
              // used to wipe the "too many attempts" alert while the submit
              // stayed disabled with no explanation.
              disabled={busy || cooling}
              onClick={() => {
                if (p.answerHash === null) {
                  setError(t("lock.error.noAnswer"));
                  return;
                }
                setMode("forgot");
                setError(null);
                setShaking(false);
                setAck(false);
                // The PIN typed here is not carried into the recovery form
                // (G4): it is the other secret, on a screen the answer alone
                // can submit.
                setPin("");
              }}
            >
              {t("lock.forgot")}
            </button>
          </div>
          {/* The phone's own surface, beside a PIN pad that stays visible and
              usable throughout — including while a prompt is up. Nothing but
              `success` leaves this screen, and no outcome writes a setting. */}
          {offerBiometric ? (
            <div className="editor-actions">
              <button
                type="button"
                className="btn"
                disabled={bioBusy}
                onClick={() => void unlockWithBiometric()}
              >
                {bioBusy
                  ? t("common.checking")
                  : t("lock.biometric.useFingerprint")}
              </button>
            </div>
          ) : null}
          {bioNote ? (
            <p className="alert alert-note" role="status">
              {t(bioNote)}
            </p>
          ) : null}
        </form>
      </div>
    );
  }

  return (
    <div className="lock-wrap">
      <form
        className={`entry-form vault-narrow${shaking ? " is-shaking" : ""}`}
        onSubmit={(e) => {
          e.preventDefault();
          void resetPin();
        }}
      >
        <LockLanguage />
        <div className="lock-brand-head">
          <img
            className="lock-brand-mark"
            src="/brand/purple-memo-mark.png"
            alt=""
          />
          <h2 className="editor-title">{t("lock.reset.title")}</h2>
          <p className="page-subtitle">{t("lock.reset.intro")}</p>
        </div>
        {error ? (
          <p className="alert alert-error" role="alert">
            {error}
          </p>
        ) : null}{" "}
        {/* One child: `.alert` is a flex container, so the sentence (and its
         *  inline `<b>`) has to live inside a single element or every text run
         *  becomes its own flex item. */}
        <p className="alert alert-warn">
          <span>{t("lock.reset.warning")}</span>
        </p>
        <p className="alert alert-note">{p.question}</p>
        <label>
          {t("lock.reset.answer")}
          <input
            className="input"
            placeholder={t("lock.reset.answerPlaceholder")}
            value={draft.answer}
            onChange={(e) => setDraft({ ...draft, answer: e.target.value })}
          />
        </label>
        <div className="form-grid">
          <label>
            {t("lock.reset.newPin")}
            <input
              className="input"
              type="password"
              autoComplete="new-password"
              value={draft.pin}
              onChange={(e) => {
                setDraft({ ...draft, pin: e.target.value });
                setShaking(false);
              }}
            />
          </label>
          <label>
            {t("lock.reset.confirmPin")}
            <input
              className="input"
              type="password"
              autoComplete="new-password"
              value={draft.confirm}
              onChange={(e) => setDraft({ ...draft, confirm: e.target.value })}
            />
          </label>
        </div>
        <PinDots length={draft.pin.length} />
        <label className="lock-ack">
          <input
            type="checkbox"
            checked={ack}
            onChange={(e) => setAck(e.target.checked)}
          />
          {t("lock.reset.ack")}
        </label>
        <div className="editor-actions">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy || cooling}
          >
            {busy
              ? t("common.checking")
              : cooling
                ? t("common.wait")
                : t("lock.reset.submit")}
          </button>
          <button
            type="button"
            className="btn"
            // Same rule as "Forgot PIN?" (G4): no mode switch may wipe the
            // cooldown alert or abandon an in-flight verify.
            disabled={busy || cooling}
            onClick={() => {
              setMode("pin");
              setError(null);
              setShaking(false);
              setAck(false);
              // The recovery draft is wiped the moment the form is left
              // (G11): the answer field is `type="text"`, so a draft that
              // survived "Back" would be on screen in cleartext the next time
              // "Forgot PIN?" is clicked — and the new PINs would silently
              // carry over with it.
              setDraft({ answer: "", pin: "", confirm: "" });
            }}
          >
            {t("common.back")}
          </button>
        </div>
      </form>
    </div>
  );
}

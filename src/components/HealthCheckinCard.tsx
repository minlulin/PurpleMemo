// The daily check-in: five mood buttons, an energy slider, hours of sleep, the
// day's tags and the journal flag. Nothing has to be written.
//
// It reads and writes its own day's row (rather than taking props) because the
// same card sits on the Today dashboard and on the Health page, and the two
// surfaces must not be able to disagree about what today's check-in says — one
// loader and one writer is how that is guaranteed rather than hoped for.

import { useCallback, useEffect, useState } from "react";
import { healthRepo } from "../data/app.ts";
import { todayLocal } from "../lib/dates.ts";
import { errText } from "../lib/errors.ts";
import {
  ACTIVITY_TAGS,
  type ActivityTag,
  ENERGY_MAX,
  ENERGY_MIN,
  MAX_SLEEP_HOURS,
  MOOD_VALUES,
  parseActivities,
} from "../lib/health.ts";
import type { MessageKey } from "../lib/i18n.ts";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { HelpTip } from "./HelpTip.tsx";
import { useT } from "./useTranslation.ts";

/** One emoji per mood value, low to high. Decoration only: the label is text. */
const MOOD_EMOJI = ["😞", "😕", "😐", "🙂", "😄"] as const;

export function HealthCheckinCard({
  date = todayLocal(),
  compact = false,
  onChanged,
}: {
  /** The local day the check-in is for; the Today card passes today. */
  date?: string;
  compact?: boolean;
  /** A save or a removal landed, so a host can reload what it displays. */
  onChanged?: () => void;
}) {
  const t = useT();
  const [mood, setMood] = useState(3);
  const [energy, setEnergy] = useState(3);
  const [sleep, setSleep] = useState("7");
  const [activities, setActivities] = useState<ActivityTag[]>([]);
  const [showInJournal, setShowInJournal] = useState(true);
  const [hasRow, setHasRow] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<"idle" | "saved" | "error">("idle");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const row = await healthRepo.checkinForDay(date);
      setHasRow(row !== undefined);
      if (row !== undefined) {
        setMood(row.mood);
        setEnergy(row.energy);
        setSleep(String(row.sleep_hours));
        setActivities(parseActivities(row.activities));
        setShowInJournal(row.show_in_journal === 1);
      }
      setStatus("idle");
    } catch {
      // A read failure leaves the defaults in place: the form still works, and
      // a save reports its own outcome.
    } finally {
      setLoading(false);
    }
  }, [date]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async () => {
    if (busy) return;
    setBusy(true);
    setStatus("idle");
    try {
      await healthRepo.saveCheckin({
        date,
        mood,
        energy,
        sleepHours: Number(sleep === "" ? Number.NaN : sleep),
        activities,
        showInJournal,
      });
      setHasRow(true);
      setStatus("saved");
      onChanged?.();
    } catch (error) {
      setStatus("error");
      // The reason is worth keeping in the console for a support report; the
      // card itself shows one plain sentence.
      console.warn(errText(error));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (busy) return;
    setBusy(true);
    setStatus("idle");
    try {
      const row = await healthRepo.checkinForDay(date);
      if (row !== undefined) await healthRepo.removeCheckin(row.uid);
      setHasRow(false);
      setMood(3);
      setEnergy(3);
      setSleep("7");
      setActivities([]);
      setShowInJournal(true);
      onChanged?.();
    } catch (error) {
      setStatus("error");
      console.warn(errText(error));
    } finally {
      setBusy(false);
    }
  };

  const toggleActivity = (tag: ActivityTag) => {
    setActivities((held) =>
      held.includes(tag) ? held.filter((one) => one !== tag) : [...held, tag],
    );
  };

  const sleepNumber = Number(sleep);
  const sleepValid =
    sleep.trim() !== "" &&
    Number.isFinite(sleepNumber) &&
    sleepNumber >= 0 &&
    sleepNumber <= MAX_SLEEP_HOURS;

  return (
    <div className={compact ? "health-checkin is-compact" : "health-checkin"}>
      <div className="health-card-head">
        <h2 className="settings-heading">{t("health.checkinHeading")}</h2>
        <HelpTip text={t("health.checkinHint")} />
      </div>

      <div className="health-field">
        <span className="health-field-label">{t("health.moodLabel")}</span>
        <div className="health-scale">
          {MOOD_VALUES.map((value) => (
            <button
              key={value}
              type="button"
              className={
                mood === value ? "health-scale-btn is-on" : "health-scale-btn"
              }
              aria-pressed={mood === value}
              aria-label={t(`health.mood.${value}` as MessageKey)}
              title={t(`health.mood.${value}` as MessageKey)}
              onClick={() => setMood(value)}
            >
              <span aria-hidden="true">{MOOD_EMOJI[value - 1]}</span>
            </button>
          ))}
          <span className="health-scale-caption">
            {t(`health.mood.${mood}` as MessageKey)}
          </span>
        </div>
      </div>

      <label className="health-field">
        <span className="health-field-label">
          {t("health.energyLabel")} — {energy}
        </span>
        <input
          className="health-range"
          type="range"
          min={ENERGY_MIN}
          max={ENERGY_MAX}
          step={1}
          value={energy}
          aria-label={t("health.energyLabel")}
          onChange={(event) => setEnergy(Number(event.currentTarget.value))}
        />
      </label>

      <label className="health-field">
        <span className="health-field-label">
          {t("health.sleepLabel")} ({t("health.sleepUnit")})
        </span>
        <input
          className="input health-sleep"
          type="number"
          min={0}
          max={MAX_SLEEP_HOURS}
          step={0.5}
          inputMode="decimal"
          value={sleep}
          aria-label={t("health.sleepLabel")}
          onChange={(event) => setSleep(event.currentTarget.value)}
        />
      </label>

      <fieldset className="health-field health-tags">
        <legend className="health-field-label">
          {t("health.activitiesLabel")}
        </legend>
        <div className="health-tag-row">
          {ACTIVITY_TAGS.map((tag) => {
            const on = activities.includes(tag);
            return (
              <button
                key={tag}
                type="button"
                className={on ? "health-tag is-on" : "health-tag"}
                aria-pressed={on}
                onClick={() => toggleActivity(tag)}
              >
                {t(`health.activity.${tag}` as MessageKey)}
              </button>
            );
          })}
        </div>
      </fieldset>

      <label className="health-check">
        <input
          type="checkbox"
          checked={showInJournal}
          onChange={(event) => setShowInJournal(event.currentTarget.checked)}
        />
        <span>{t("health.showInJournal")}</span>
      </label>

      <div className="health-actions">
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || loading || !sleepValid}
          onClick={() => void save()}
        >
          {t("health.save")}
        </button>
        {hasRow ? (
          <ConfirmButton
            what={t("health.checkinName")}
            className="btn btn-ghost"
            disabled={busy || loading}
            onConfirm={remove}
          >
            {t("health.remove")}
          </ConfirmButton>
        ) : null}
      </div>

      {status === "saved" ? (
        <p className="health-status muted" role="status">
          {t("health.saved")}
        </p>
      ) : null}
      {status === "error" ? (
        <p className="alert alert-error" role="alert">
          {t("health.saveFailed")}
        </p>
      ) : null}
    </div>
  );
}

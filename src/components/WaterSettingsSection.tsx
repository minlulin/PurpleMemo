// Settings → Water: the goal inputs (weight, hot climate, manual override),
// the cup size, the wake window and the reminder interval.
//
// The section owns its own read and write — the page only decides whether it
// is visible — so the values it shows are always the stored ones, and every
// edit saves immediately the way the other toggles on this page do.

import { useEffect, useState } from "react";
import { waterRepo } from "../data/app.ts";
import { errText } from "../lib/errors.ts";
import { formatNumber } from "../lib/format.ts";
import {
  DEFAULT_WATER_SETTINGS,
  dailyGoalMl,
  MAX_CUP_ML,
  MAX_GOAL_ML,
  MAX_WEIGHT_KG,
  type WaterSettings,
  wakeWindowInvalid,
} from "../lib/water.ts";
import { HelpTip } from "./HelpTip.tsx";
import { useLocale, useT } from "./useTranslation.ts";

/**
 * A numeric input's text as a number within `max`, or null when it is empty,
 * nonsense, or above the ceiling the stored setting accepts.
 */
function numberOrNull(text: string, max: number): number | null {
  const value = Number(text);
  return text.trim() !== "" &&
    Number.isFinite(value) &&
    value > 0 &&
    value <= max
    ? value
    : null;
}

export function WaterSettingsSection({ hidden }: { hidden: boolean }) {
  const t = useT();
  const locale = useLocale();
  const [settings, setSettings] = useState<WaterSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [weight, setWeight] = useState("");
  const [override, setOverride] = useState("");
  const [cup, setCup] = useState("");
  const [interval, setIntervalHours] = useState("");
  // An end at or before the start would switch every reminder off while the
  // toggle still read "on", so that edit is refused and said out loud.
  const [wakeError, setWakeError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const loaded = await waterRepo.settings();
        if (cancelled) return;
        setSettings(loaded);
        setWeight(loaded.weightKg === null ? "" : String(loaded.weightKg));
        setOverride(
          loaded.goalOverrideMl === null ? "" : String(loaded.goalOverrideMl),
        );
        setCup(String(loaded.cupSizeMl));
        setIntervalHours(String(loaded.intervalHours));
      } catch (e) {
        if (!cancelled) setError(errText(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const save = async (patch: Partial<WaterSettings>) => {
    setError(null);
    try {
      await waterRepo.saveSettings(patch);
      setSettings((current) => ({
        ...(current ?? DEFAULT_WATER_SETTINGS),
        ...patch,
      }));
      setSaved(true);
    } catch (e) {
      setError(errText(e));
    }
  };

  const goal = settings === null ? null : dailyGoalMl(settings);

  return (
    <section className="settings-section" id="settings-water" hidden={hidden}>
      <div className="dash-card-head">
        <h3 className="settings-heading">{t("settings.waterTitle")}</h3>
        <div className="dash-card-head-actions">
          <span className={goal === null ? "badge" : "badge badge-accent"}>
            {goal === null
              ? t("water.setup")
              : t("settings.waterGoalPreview", {
                  goal: formatNumber(locale, goal),
                })}
          </span>
          <HelpTip
            text={`${t("settings.waterHint")}\n\n${t("settings.waterOverrideHint")}\n\n${t("settings.waterRemindersHint")}`}
          />
        </div>
      </div>

      {error !== null && (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      )}

      <div className="form-grid">
        <label>
          {t("settings.waterWeight")}
          <input
            className="input"
            type="number"
            min={1}
            step={0.5}
            inputMode="decimal"
            placeholder={t("settings.waterWeightPlaceholder")}
            disabled={settings === null}
            value={weight}
            onChange={(e) => setWeight(e.currentTarget.value)}
            onBlur={() => {
              const next = numberOrNull(weight, MAX_WEIGHT_KG);
              // Empty still means "no weight, no goal"; out of range is a
              // typo and keeps what is stored instead of saving it.
              if (next === null && weight.trim() !== "") {
                setWeight(
                  settings?.weightKg === null ||
                    settings?.weightKg === undefined
                    ? ""
                    : String(settings.weightKg),
                );
                return;
              }
              void save({ weightKg: next });
            }}
          />
        </label>
        <label>
          {t("settings.waterCup")}
          <input
            className="input"
            type="number"
            min={1}
            step={10}
            inputMode="numeric"
            disabled={settings === null}
            value={cup}
            onChange={(e) => setCup(e.currentTarget.value)}
            onBlur={() => {
              const next = numberOrNull(cup, MAX_CUP_ML);
              if (next === null) {
                setCup(String(settings?.cupSizeMl ?? 250));
                return;
              }
              void save({ cupSizeMl: next });
            }}
          />
        </label>
        <label>
          {t("settings.waterOverride")}
          <input
            className="input"
            type="number"
            min={1}
            step={100}
            inputMode="numeric"
            placeholder={t("settings.waterWeightPlaceholder")}
            disabled={settings === null}
            value={override}
            onChange={(e) => setOverride(e.currentTarget.value)}
            onBlur={() => {
              const next = numberOrNull(override, MAX_GOAL_ML);
              if (next === null && override.trim() !== "") {
                setOverride(
                  settings?.goalOverrideMl === null ||
                    settings?.goalOverrideMl === undefined
                    ? ""
                    : String(settings.goalOverrideMl),
                );
                return;
              }
              void save({ goalOverrideMl: next });
            }}
          />
        </label>
        <label>
          {t("settings.waterInterval")}
          <input
            className="input"
            type="number"
            min={0.5}
            max={12}
            step={0.5}
            inputMode="decimal"
            disabled={settings === null}
            value={interval}
            onChange={(e) => setIntervalHours(e.currentTarget.value)}
            onBlur={() => {
              const next = numberOrNull(interval, 12);
              if (next === null) {
                setIntervalHours(String(settings?.intervalHours ?? 2));
                return;
              }
              void save({ intervalHours: next });
            }}
          />
        </label>
        <label>
          {t("settings.waterStart")}
          <input
            className="input"
            type="time"
            disabled={settings === null}
            value={settings?.wakeStart ?? DEFAULT_WATER_SETTINGS.wakeStart}
            onChange={(e) => {
              const next = e.currentTarget.value;
              if (next === "") return;
              const end = settings?.wakeEnd ?? DEFAULT_WATER_SETTINGS.wakeEnd;
              if (wakeWindowInvalid(next, end)) {
                setWakeError(true);
                return;
              }
              setWakeError(false);
              void save({ wakeStart: next });
            }}
          />
        </label>
        <label>
          {t("settings.waterEnd")}
          <input
            className="input"
            type="time"
            disabled={settings === null}
            value={settings?.wakeEnd ?? DEFAULT_WATER_SETTINGS.wakeEnd}
            onChange={(e) => {
              const next = e.currentTarget.value;
              if (next === "") return;
              const start =
                settings?.wakeStart ?? DEFAULT_WATER_SETTINGS.wakeStart;
              if (wakeWindowInvalid(start, next)) {
                setWakeError(true);
                return;
              }
              setWakeError(false);
              void save({ wakeEnd: next });
            }}
          />
        </label>
      </div>

      {wakeError ? (
        <p className="alert alert-error" role="alert">
          {t("settings.waterWakeOrder")}
        </p>
      ) : null}

      <p className="muted">
        {goal === null
          ? t("settings.waterGoalUnset")
          : t("settings.waterGoalPreview", {
              goal: formatNumber(locale, goal),
            })}
      </p>

      <label className="check-label">
        <input
          type="checkbox"
          checked={settings?.hotClimate ?? false}
          disabled={settings === null}
          onChange={(e) => void save({ hotClimate: e.target.checked })}
        />
        {t("settings.waterHot")}
      </label>
      <label className="check-label">
        <input
          type="checkbox"
          checked={settings?.remindersEnabled !== false}
          disabled={settings === null}
          onChange={(e) => void save({ remindersEnabled: e.target.checked })}
        />
        {t("settings.waterReminders")}
      </label>

      {saved ? (
        <p className="muted" role="status">
          {t("settings.waterSaved")}
        </p>
      ) : null}
    </section>
  );
}

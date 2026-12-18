// The phone's water setup page: the goal inputs the desktop's Settings section
// carries, reachable from Settings and from the Dashboard card's setup
// invitation.
//
// Water settings are device-local (the `settings` table never syncs), so a
// desktop setup never reaches this phone — this page is the phone's own. All
// the logic (load, save, validation, the goal) is `lib/water.ts`; this is the
// wiring, and every edit saves immediately like the desktop section's.

import { useEffect, useState } from "react";
import { waterRepo } from "../../data/app.ts";
import { formatNumber } from "../../lib/format.ts";
import {
  DEFAULT_WATER_SETTINGS,
  dailyGoalMl,
  MAX_CUP_ML,
  MAX_GOAL_ML,
  MAX_WEIGHT_KG,
  type WaterSettings,
  wakeWindowInvalid,
} from "../../lib/water.ts";
import { HelpTip } from "../HelpTip.tsx";
import { useLocale, useT } from "../useTranslation.ts";
import { LoadMessage } from "./common.tsx";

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

export function WaterSetupScreen() {
  const t = useT();
  const locale = useLocale();
  const [settings, setSettings] = useState<WaterSettings | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [saveFailed, setSaveFailed] = useState(false);
  const [saved, setSaved] = useState(false);
  const [weight, setWeight] = useState("");
  const [override, setOverride] = useState("");
  const [cup, setCup] = useState("");
  const [interval, setIntervalHours] = useState("");
  // An end at or before the start would switch every reminder off while the
  // toggle still read "on", so that edit is refused and said out loud.
  const [wakeError, setWakeError] = useState(false);

  useEffect(() => {
    void reloadKey; // retry counter re-runs the load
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
      } catch {
        if (!cancelled) setLoadFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  const save = async (patch: Partial<WaterSettings>) => {
    setSaveFailed(false);
    try {
      await waterRepo.saveSettings(patch);
      setSettings((current) => ({
        ...(current ?? DEFAULT_WATER_SETTINGS),
        ...patch,
      }));
      setSaved(true);
    } catch {
      setSaveFailed(true);
    }
  };

  const goal = settings === null ? null : dailyGoalMl(settings);

  return (
    <section className="mobile-page">
      <div className="mobile-section-head">
        <p className="mobile-section-kicker">{t("settings.section.water")}</p>
        <HelpTip
          text={`${t("settings.waterHint")}\n\n${t("settings.waterOverrideHint")}\n\n${t("settings.waterRemindersHint")}`}
        />
      </div>
      <LoadMessage
        failed={loadFailed}
        onRetry={() => setReloadKey((k) => k + 1)}
      />

      <div className="mobile-card">
        <p className="mobile-balance" role="status">
          {settings === null && !loadFailed
            ? t("common.loading")
            : goal === null
              ? t("settings.waterGoalUnset")
              : t("settings.waterGoalPreview", {
                  goal: formatNumber(locale, goal),
                })}
        </p>
      </div>

      <div className="mobile-card">
        <div className="mobile-form">
          <label className="mobile-field">
            <span>{t("settings.waterWeight")}</span>
            <input
              className="input"
              type="number"
              min={1}
              step={0.5}
              inputMode="decimal"
              placeholder={t("settings.waterWeightPlaceholder")}
              disabled={settings === null}
              value={weight}
              onChange={(event) => setWeight(event.currentTarget.value)}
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

          <label className="mobile-field">
            <span>{t("settings.waterOverride")}</span>
            <input
              className="input"
              type="number"
              min={1}
              step={100}
              inputMode="numeric"
              placeholder={t("settings.waterWeightPlaceholder")}
              disabled={settings === null}
              value={override}
              onChange={(event) => setOverride(event.currentTarget.value)}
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
          <label className="mobile-field">
            <span>{t("settings.waterCup")}</span>
            <input
              className="input"
              type="number"
              min={1}
              step={10}
              inputMode="numeric"
              disabled={settings === null}
              value={cup}
              onChange={(event) => setCup(event.currentTarget.value)}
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

          <label className="mobile-field">
            <span>{t("settings.waterStart")}</span>
            <input
              className="input"
              type="time"
              disabled={settings === null}
              value={settings?.wakeStart ?? DEFAULT_WATER_SETTINGS.wakeStart}
              onChange={(event) => {
                const next = event.currentTarget.value;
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

          <label className="mobile-field">
            <span>{t("settings.waterEnd")}</span>
            <input
              className="input"
              type="time"
              disabled={settings === null}
              value={settings?.wakeEnd ?? DEFAULT_WATER_SETTINGS.wakeEnd}
              onChange={(event) => {
                const next = event.currentTarget.value;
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

          <label className="mobile-field">
            <span>{t("settings.waterInterval")}</span>
            <input
              className="input"
              type="number"
              min={0.5}
              max={12}
              step={0.5}
              inputMode="decimal"
              disabled={settings === null}
              value={interval}
              onChange={(event) => setIntervalHours(event.currentTarget.value)}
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
        </div>

        {wakeError ? (
          <p className="mobile-error" role="alert">
            {t("settings.waterWakeOrder")}
          </p>
        ) : null}

        <label className="mobile-row">
          <input
            type="checkbox"
            checked={settings?.hotClimate ?? false}
            disabled={settings === null}
            onChange={(event) =>
              void save({ hotClimate: event.target.checked })
            }
          />
          <span className="mobile-row-text">{t("settings.waterHot")}</span>
        </label>

        <label className="mobile-row">
          <input
            type="checkbox"
            checked={settings?.remindersEnabled !== false}
            disabled={settings === null}
            onChange={(event) =>
              void save({ remindersEnabled: event.target.checked })
            }
          />
          <span className="mobile-row-text">
            {t("settings.waterReminders")}
          </span>
        </label>

        {saveFailed ? (
          <p className="mobile-error" role="alert">
            {t("mobile.water.saveFailed")}
          </p>
        ) : null}
        {saved && !saveFailed ? (
          <p className="mobile-saved" role="status">
            {t("settings.waterSaved")}
          </p>
        ) : null}
      </div>
    </section>
  );
}

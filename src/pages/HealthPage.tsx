// The Health page: the day's check-in, the mood heatmap, today's doses and the
// medicine list, and the small list of health notes. The four-week trends join
// them in Session 4; the check-in card and the medicines are shared with the
// phone, so the two surfaces cannot disagree about today.

import { useCallback, useEffect, useState } from "react";
import { ConfirmButton } from "../components/ConfirmButton.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import { HealthCheckinCard } from "../components/HealthCheckinCard.tsx";
import { HealthHeatmap } from "../components/HealthHeatmap.tsx";
import { HelpTip } from "../components/HelpTip.tsx";
import { IconHabits, IconPlus } from "../components/icons.tsx";
import { MedicinesCard } from "../components/MedicinesCard.tsx";
import { useLocale, useT } from "../components/useTranslation.ts";
import { healthRepo, waterRepo } from "../data/app.ts";
import { todayLocal } from "../lib/dates.ts";
import { errText } from "../lib/errors.ts";
import { formatDate } from "../lib/format.ts";
import {
  buildMoodHeatmap,
  HEALTH_KINDS,
  type HealthKind,
  type HeatmapCell,
  MAX_HEALTH_WEIGHT_KG,
  MOOD_VALUES,
  moodSleepTrend,
  type TrendWeek,
} from "../lib/health.ts";
import type { MessageKey } from "../lib/i18n.ts";
import type { HealthLogRow } from "../lib/types.ts";

/** How many weeks the heatmap shows. A quarter is enough to read a pattern. */
export const HEATMAP_WEEKS = 12;

/** The trend display's window: four weeks, as the plan asked. */
export const TREND_WEEKS = 4;

export default function HealthPage() {
  const t = useT();
  const locale = useLocale();
  const [today] = useState(() => todayLocal());
  const [rows, setRows] = useState<HeatmapCell[][]>([]);
  const [entries, setEntries] = useState<HealthLogRow[]>([]);
  const [kind, setKind] = useState<HealthKind>("symptom");
  const [note, setNote] = useState("");
  const [weight, setWeight] = useState("");
  const [trend, setTrend] = useState<TrendWeek[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Bumped after a write, so the page re-reads what the card changed. */
  const [reloadKey, setReloadKey] = useState(0);

  const load = useCallback(async () => {
    const [logs, dayEntries] = await Promise.all([
      healthRepo.recentCheckins(HEATMAP_WEEKS * 7, today),
      healthRepo.healthEntriesForDay(today),
    ]);
    setRows(buildMoodHeatmap(logs, HEATMAP_WEEKS, today));
    setTrend(moodSleepTrend(logs, TREND_WEEKS, today));
    setEntries(dayEntries);
  }, [today]);

  // The weight is asked once: the water goal already knows it, so its number
  // is what the health note starts from rather than a second question.
  useEffect(() => {
    void waterRepo
      .settings()
      .then((water) => {
        const kg = water.weightKg;
        if (kg !== null && kg > 0) {
          setWeight((held) => (held === "" ? String(kg) : held));
        }
      })
      .catch(() => undefined);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `reloadKey` is the deliberate trigger — `load` reads only `today`
  useEffect(() => {
    void load().catch((e) => setError(errText(e)));
  }, [load, reloadKey]);

  const addEntry = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await healthRepo.addHealthEntry({
        date: today,
        kind,
        note,
        value: kind === "weight" ? Number(weight) : null,
      });
      setNote("");
      setWeight("");
      setReloadKey((key) => key + 1);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const removeEntry = async (uid: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await healthRepo.removeHealthEntry(uid);
      setReloadKey((key) => key + 1);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="budget-page health-page">
      <header className="page-header">
        <div className="page-header-main">
          <div className="page-title-row">
            <span className="page-icon-badge">
              <IconHabits className="icon" />
            </span>
            <div>
              <h2 className="editor-title">{t("health.title")}</h2>
            </div>
          </div>
        </div>
      </header>

      {error !== null ? (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="health-grid">
        <section className="settings-section">
          <HealthCheckinCard
            date={today}
            onChanged={() => setReloadKey((key) => key + 1)}
          />
        </section>

        <section className="settings-section">
          <div className="health-card-head">
            <h2 className="settings-heading">{t("health.heatmapHeading")}</h2>
            <HelpTip text={t("health.heatmapHint")} />
          </div>
          <HealthHeatmap rows={rows} weeks={HEATMAP_WEEKS} />
        </section>
      </div>

      <section className="settings-section">
        <div className="health-card-head">
          <h2 className="settings-heading">{t("health.trendsHeading")}</h2>
          <HelpTip text={t("health.trendsHint")} />
        </div>
        {trend.every((week) => week.days === 0) ? (
          <EmptyState>{t("health.trendEmpty")}</EmptyState>
        ) : (
          <div className="health-trends">
            {trend.map((week) => (
              <div key={week.from} className="health-trend-row">
                <span className="health-trend-range">
                  {formatDate(locale, week.from)} →{" "}
                  {formatDate(locale, week.to)}
                </span>
                <span
                  className="health-trend-bars"
                  role="img"
                  aria-label={`${
                    week.mood === null
                      ? t("health.trendEmpty")
                      : t("health.trendsMobileMood", {
                          mood: String(week.mood),
                        })
                  }, ${
                    week.sleep === null
                      ? t("health.trendEmpty")
                      : t("health.trendsMobileSleep", {
                          hours: String(week.sleep),
                        })
                  }`}
                >
                  {MOOD_VALUES.map((value) => (
                    <span
                      key={value}
                      className={`health-trend-bar${
                        week.mood !== null && value <= Math.round(week.mood)
                          ? " is-on"
                          : ""
                      }`}
                    />
                  ))}
                </span>
                <span className="health-trend-sleep">
                  {week.sleep === null
                    ? ""
                    : t("health.trendSleepValue", {
                        hours: String(week.sleep),
                      })}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>

      <MedicinesCard
        date={today}
        onChanged={() => setReloadKey((key) => key + 1)}
      />

      <section className="settings-section">
        <div className="health-card-head">
          <h2 className="settings-heading">{t("health.logHeading")}</h2>
        </div>

        <div className="health-entry-form">
          <label className="health-field">
            <span className="health-field-label">{t("health.entryKind")}</span>
            <select
              className="select"
              value={kind}
              onChange={(event) =>
                setKind(event.currentTarget.value as HealthKind)
              }
            >
              {HEALTH_KINDS.map((value) => (
                <option key={value} value={value}>
                  {t(`health.kind.${value}` as MessageKey)}
                </option>
              ))}
            </select>
          </label>

          {kind === "weight" ? (
            <label className="health-field">
              <span className="health-field-label">
                {t("health.kind.weight")} ({t("health.weightKg")})
              </span>
              <input
                className="input"
                type="number"
                min={1}
                max={MAX_HEALTH_WEIGHT_KG}
                step={0.1}
                inputMode="decimal"
                value={weight}
                onChange={(event) => setWeight(event.currentTarget.value)}
              />
            </label>
          ) : null}

          <label className="health-field health-field-grow">
            <span className="health-field-label">{t("health.entryNote")}</span>
            <input
              className="input"
              type="text"
              value={note}
              placeholder={t("health.entryNotePlaceholder")}
              onChange={(event) => setNote(event.currentTarget.value)}
            />
          </label>

          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || (kind === "weight" && weight.trim() === "")}
            onClick={() => void addEntry()}
          >
            <IconPlus className="icon" />
            {t("health.addEntry")}
          </button>
        </div>

        {entries.length === 0 ? (
          <EmptyState>{t("health.noEntries")}</EmptyState>
        ) : (
          <ul className="budget-list">
            {entries.map((entry) => (
              <li key={entry.uid} className="budget-row">
                <div className="row-main">
                  <span className="row-title">
                    <b>{t(`health.kind.${entry.kind}` as MessageKey)}</b>
                  </span>
                  <span className="row-sub">
                    {entry.kind === "weight" && entry.value !== null
                      ? `${entry.value} ${t("health.weightKg")}`
                      : entry.note}
                  </span>
                </div>
                <span className="row-actions">
                  <ConfirmButton
                    what={t(`health.kind.${entry.kind}` as MessageKey)}
                    className="btn btn-ghost"
                    disabled={busy}
                    onConfirm={() => removeEntry(entry.uid)}
                  >
                    {t("health.remove")}
                  </ConfirmButton>
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

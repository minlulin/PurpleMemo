// The phone's Health screen: the same check-in card, heatmap, dose log and
// medicine list as the desktop, plus the health notes list.
//
// Mobile is view + add + the one tap a record needs (design, interaction
// model), which is exactly what a check-in and a dose are.

import { useCallback, useEffect, useState } from "react";
import { healthRepo, mobilePairingRepo, waterRepo } from "../../data/app.ts";
import { addDays, todayLocal } from "../../lib/dates.ts";
import { formatDate } from "../../lib/format.ts";
import {
  buildMoodHeatmap,
  HEALTH_KINDS,
  type HealthKind,
  type HeatmapCell,
  MAX_HEALTH_WEIGHT_KG,
  moodSleepTrend,
  type TrendWeek,
} from "../../lib/health.ts";
import type { MessageKey } from "../../lib/i18n.ts";
import type { HealthLogRow } from "../../lib/types.ts";
import { ConfirmButton } from "../ConfirmButton.tsx";
import { EmptyState } from "../EmptyState.tsx";
import { HealthCheckinCard } from "../HealthCheckinCard.tsx";
import { HealthHeatmap } from "../HealthHeatmap.tsx";
import { HelpTip } from "../HelpTip.tsx";
import { MedicinesCard } from "../MedicinesCard.tsx";
import { useLocale, useT } from "../useTranslation.ts";
import {
  LoadingMessage,
  LoadMessage,
  SaveMessage,
  useLoad,
} from "./common.tsx";

import { MobileScreen } from "./ui.tsx";

/** Weeks on the phone: fewer squares fit, and a month reads at a glance. */
const MOBILE_HEATMAP_WEEKS = 6;

export function HealthScreen() {
  const t = useT();
  const locale = useLocale();
  const [today] = useState(() => todayLocal());
  const [date, setDate] = useState(today);
  const [paired, setPaired] = useState(false);

  useEffect(() => {
    let cancelled = false;
    mobilePairingRepo
      .peers()
      .then((rows) => {
        if (!cancelled) {
          setPaired(rows.some((row) => row.revoked_at === null));
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const load = useCallback(async () => {
    const [logs, entries] = await Promise.all([
      healthRepo.recentCheckins(MOBILE_HEATMAP_WEEKS * 7, today),
      healthRepo.healthEntriesForDay(date),
    ]);
    return {
      rows: buildMoodHeatmap(logs, MOBILE_HEATMAP_WEEKS, today),
      // Read-only on the phone: four averages, no chart to zoom or point at.
      trend: moodSleepTrend(logs, 4, today),
      entries,
    };
  }, [today, date]);
  const { data, failed, loading, reload } = useLoad(load);

  // The weight is asked once: the water goal's number is what a weight note
  // starts from, on the phone as on the desktop.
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

  const [kind, setKind] = useState<HealthKind>("symptom");
  const [note, setNote] = useState("");
  const [weight, setWeight] = useState("");
  const [busy, setBusy] = useState(false);
  const [writeFailed, setWriteFailed] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState(false);

  const addEntry = async () => {
    if (busy) return;
    setBusy(true);
    setWriteFailed(false);
    try {
      await healthRepo.addHealthEntry({
        date,
        kind,
        note,
        value: kind === "weight" ? Number(weight) : null,
      });
      setNote("");
      setWeight("");
      reload();
    } catch {
      setWriteFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const removeEntry = async (uid: string) => {
    if (busy) return;
    setBusy(true);
    setDeleteFailed(false);
    try {
      await healthRepo.removeHealthEntry(uid);
      reload();
    } catch {
      setDeleteFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const rows: HeatmapCell[][] = data?.rows ?? [];
  const entries: HealthLogRow[] = data?.entries ?? [];
  const trend: TrendWeek[] = data?.trend ?? [];
  const trendMoods = trend.flatMap((week) =>
    week.mood === null ? [] : [week.mood],
  );
  const trendSleeps = trend.flatMap((week) =>
    week.sleep === null ? [] : [week.sleep],
  );
  const mean = (values: number[]) =>
    Math.round(
      (values.reduce((sum, value) => sum + value, 0) / values.length) * 10,
    ) / 10;

  return (
    <MobileScreen>
      <LoadingMessage loading={loading && data === null} />
      <LoadMessage failed={failed} onRetry={reload} />
      <SaveMessage failed={writeFailed} />
      {deleteFailed ? (
        <p className="mobile-error" role="alert">
          {t("mobile.health.deleteFailed")}
        </p>
      ) : null}

      <div className="mobile-actions mobile-nav-row">
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => setDate(addDays(date, -1))}
        >
          {t("health.previousDay")}
        </button>
        <span className="mobile-card-title">{formatDate(locale, date)}</span>
        <button
          type="button"
          className="btn btn-ghost"
          disabled={date >= today}
          onClick={() => setDate(addDays(date, 1))}
        >
          {t("health.nextDay")}
        </button>
      </div>
      <div className="mobile-quick">
        <HealthCheckinCard date={date} compact onChanged={reload} />
      </div>

      <div className="mobile-quick">
        <div className="mobile-section-head">
          <h2 className="mobile-section-title">{t("health.heatmapHeading")}</h2>
          <HelpTip text={t("health.heatmapHint")} />
        </div>
        <HealthHeatmap rows={rows} weeks={MOBILE_HEATMAP_WEEKS} />
      </div>

      {trendMoods.length > 0 || trendSleeps.length > 0 ? (
        <div className="mobile-quick">
          <div className="mobile-section-head">
            <h2 className="mobile-section-title">
              {t("health.trendsHeading")}
            </h2>
            <HelpTip text={t("health.trendsHint")} />
          </div>
          {trendMoods.length > 0 ? (
            <p className="mobile-row-meta">
              {t("health.trendsMobileMood", {
                mood: String(mean(trendMoods)),
              })}
            </p>
          ) : null}
          {trendSleeps.length > 0 ? (
            <p className="mobile-row-meta">
              {t("health.trendsMobileSleep", {
                hours: String(mean(trendSleeps)),
              })}
            </p>
          ) : null}
        </div>
      ) : null}

      {paired ? (
        <div className="mobile-section-head">
          <p className="mobile-note">{t("mobile.health.medsSyncNote")}</p>
          <HelpTip text={t("mobile.health.medsSyncHint")} />
        </div>
      ) : null}
      <MedicinesCard date={date} compact onChanged={reload} />

      <div className="mobile-quick">
        <div className="mobile-section-head">
          <h2 className="mobile-section-title">{t("health.logHeading")}</h2>
        </div>

        <label className="mobile-quick-label" htmlFor="mobile-health-kind">
          {t("health.entryKind")}
        </label>
        <select
          id="mobile-health-kind"
          className="select"
          value={kind}
          onChange={(event) => setKind(event.currentTarget.value as HealthKind)}
        >
          {HEALTH_KINDS.map((value) => (
            <option key={value} value={value}>
              {t(`health.kind.${value}` as MessageKey)}
            </option>
          ))}
        </select>

        {kind === "weight" ? (
          <input
            className="input"
            type="number"
            min={1}
            max={MAX_HEALTH_WEIGHT_KG}
            step={0.1}
            inputMode="decimal"
            value={weight}
            aria-label={`${t("health.kind.weight")} (${t("health.weightKg")})`}
            placeholder={t("health.weightKg")}
            onChange={(event) => setWeight(event.currentTarget.value)}
          />
        ) : null}

        <input
          className="input"
          type="text"
          value={note}
          aria-label={t("health.entryNote")}
          placeholder={t("health.entryNotePlaceholder")}
          onChange={(event) => setNote(event.currentTarget.value)}
        />

        <div className="mobile-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={
              busy ||
              (kind === "weight" ? weight.trim() === "" : note.trim() === "")
            }
            onClick={() => void addEntry()}
          >
            {t("health.addEntry")}
          </button>
        </div>

        {data !== null && entries.length === 0 ? (
          <EmptyState>{t("health.noEntriesDay")}</EmptyState>
        ) : null}
        <ul className="mobile-list">
          {entries.map((entry) => (
            <li key={entry.uid}>
              <span className="mobile-row">
                <span className="mobile-row-text">
                  {t(`health.kind.${entry.kind}` as MessageKey)}
                  <span className="mobile-row-meta">
                    {[
                      entry.kind === "weight" && entry.value !== null
                        ? `${entry.value} ${t("health.weightKg")}`
                        : null,
                      entry.note.trim() !== "" ? entry.note : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </span>
              </span>
              <div className="row-actions">
                <ConfirmButton
                  className="btn btn-ghost"
                  what={t("mobile.health.deleteEntryWhat")}
                  disabled={busy}
                  onConfirm={() => removeEntry(entry.uid)}
                >
                  {t("common.delete")}
                </ConfirmButton>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </MobileScreen>
  );
}

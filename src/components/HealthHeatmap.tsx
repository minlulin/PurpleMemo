// The health heatmap: one square per day, coloured by mood, Sunday-first.
//
// The grid itself is `buildMoodHeatmap` in `lib/health.ts` (pure and tested);
// this file only renders it. A blank square is a day outside the window or a day
// with no check-in, and says nothing else — the module never implies that a day
// without a record was a bad day.

import { formatDate } from "../lib/format.ts";
import type { HeatmapCell } from "../lib/health.ts";
import type { MessageKey } from "../lib/i18n.ts";
import { useLocale, useT } from "./useTranslation.ts";

export function HealthHeatmap({
  rows,
  weeks,
}: {
  rows: readonly HeatmapCell[][];
  /** The window the grid covers, for the figure's caption. */
  weeks: number;
}) {
  const t = useT();
  const locale = useLocale();

  return (
    <figure className="health-heatmap">
      <figcaption className="visually-hidden">
        {t("health.heatmapAria", { weeks })}
      </figcaption>
      {rows.map((row) => {
        const weekStart = row[0]?.date;
        if (weekStart === undefined) return null;
        return (
          <div key={weekStart} className="health-heatmap-row">
            {row.map((cell) => {
              if (cell.mood === null) {
                return (
                  <span
                    key={cell.date}
                    className="health-cell is-blank"
                    aria-hidden="true"
                  />
                );
              }
              const label = t("health.heatmapDayAria", {
                date: formatDate(locale, cell.date),
                mood: t(`health.mood.${cell.mood}` as MessageKey),
              });
              return (
                <span
                  key={cell.date}
                  className={`health-cell level-${cell.mood}`}
                  role="img"
                  aria-label={label}
                  title={label}
                />
              );
            })}
          </div>
        );
      })}
      <p className="health-heatmap-legend muted">
        <span>{t("health.heatmapLegendLow")}</span>
        {[1, 2, 3, 4, 5].map((level) => (
          <span
            key={level}
            className={`health-cell level-${level}`}
            aria-hidden="true"
          />
        ))}
        <span>{t("health.heatmapLegendHigh")}</span>
      </p>
    </figure>
  );
}

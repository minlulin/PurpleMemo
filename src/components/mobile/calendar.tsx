// The phone's Calendar: the month, then the day's list underneath it.
//
// The same pure grid the desktop uses (`lib/calendar.ts`), painted small: one
// dot per kind of record, holidays in the Journal grid's own marks. Read-only
// — a task is finished on Tasks and a check-in is made on Habits.
//
// No week strip here: the panel is a phone's width, and a month plus the
// day's list is what reads at that size.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  budgetRepo,
  habitsRepo,
  journalRepo,
  tasksRepo,
  waterRepo,
} from "../../data/app.ts";
import {
  buildCalendarMonth,
  type CalendarCell,
  type CalendarSource,
  calendarDayHabits,
  calendarDaySummary,
  calendarDayTasks,
} from "../../lib/calendar.ts";
import {
  addDays,
  monthRange,
  shiftYearMonth,
  todayLocal,
  yearMonthOf,
} from "../../lib/dates.ts";
import { DAY_LABEL_KEYS, monthLabel } from "../../lib/journal.ts";
import { formatMMK } from "../../lib/money.ts";
import { dailyGoalMl } from "../../lib/water.ts";
import { EmptyState } from "../EmptyState.tsx";
import { HelpTip } from "../HelpTip.tsx";
import { IconCalendar, IconChevronLeft, IconChevronRight } from "../icons.tsx";
import { useT } from "../useTranslation.ts";
import { LoadMessage } from "./common.tsx";

const EMPTY_SOURCE: CalendarSource = {
  tasks: [],
  journalDates: [],
  habitCheckIns: [],
  money: [],
  water: [],
  waterGoalMl: null,
};

/** How many things a day recorded — the cell's accessible label. */
function recordedCount(cell: Extract<CalendarCell, { date: string }>): number {
  const s = cell.summary;
  return (
    s.taskCount +
    (s.hasJournal ? 1 : 0) +
    s.habitCount +
    (s.incomeCents > 0 || s.expenseCents > 0 ? 1 : 0) +
    (s.waterGoalMet ? 1 : 0)
  );
}

export function CalendarScreen() {
  const t = useT();
  const [month, setMonth] = useState(() => yearMonthOf(todayLocal()));
  const [activeDate, setActiveDate] = useState(() => todayLocal());
  const [source, setSource] = useState<CalendarSource>(EMPTY_SOURCE);
  const [failed, setFailed] = useState(false);
  const loadSeq = useRef(0);

  const load = useCallback(async (yearMonth: string) => {
    const seq = ++loadSeq.current;
    const { from, to } = monthRange(yearMonth);
    const lastDay = addDays(to, -1);
    const dayCount = Number(lastDay.slice(8, 10));
    try {
      const [tasks, journalDates, habitCheckIns, money, water, settings] =
        await Promise.all([
          tasksRepo.listTasks(),
          journalRepo.datesInMonth(yearMonth),
          habitsRepo.checkInsInRange(from, to),
          budgetRepo.dailyMoneyTotals(from, to),
          waterRepo.dailyTotals(dayCount, lastDay),
          waterRepo.settings(),
        ]);
      if (seq !== loadSeq.current) return;
      setSource({
        tasks,
        journalDates,
        habitCheckIns,
        money,
        water,
        waterGoalMl: dailyGoalMl(settings),
      });
      setFailed(false);
    } catch {
      if (seq === loadSeq.current) setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load(month);
  }, [month, load]);

  const weeks = useMemo(
    () => buildCalendarMonth(month, source),
    [month, source],
  );
  const label = monthLabel(month, t);
  const day = calendarDaySummary(activeDate, source);
  const dayTasks = calendarDayTasks(activeDate, source);
  const dayHabits = calendarDayHabits(activeDate, source);
  const hasMoney = day.incomeCents > 0 || day.expenseCents > 0;
  const dayIsEmpty =
    day.taskCount === 0 &&
    !day.hasJournal &&
    day.habitCount === 0 &&
    !hasMoney &&
    day.waterTotalMl === 0 &&
    day.holidays.length === 0;

  return (
    <section className="mobile-page">
      <div className="mobile-section-head">
        <p className="mobile-section-kicker">{t("calendar.title")}</p>
        <HelpTip text={t("calendar.hint")} />
      </div>
      <LoadMessage failed={failed} />

      <div className="mobile-quick">
        <div className="month-nav">
          <button
            type="button"
            className="btn btn-icon"
            aria-label={t("calendar.previous")}
            title={t("calendar.previous")}
            onClick={() => setMonth((m) => shiftYearMonth(m, -1))}
          >
            <IconChevronLeft className="icon" />
          </button>
          <h2 className="side-heading month-label">{label}</h2>
          <button
            type="button"
            className="btn btn-icon"
            aria-label={t("calendar.next")}
            title={t("calendar.next")}
            onClick={() => setMonth((m) => shiftYearMonth(m, 1))}
          >
            <IconChevronRight className="icon" />
          </button>
        </div>
        <table className="month-grid mobile-cal-grid">
          <caption className="visually-hidden">{label}</caption>
          <thead>
            <tr className="week-row week-head">
              {DAY_LABEL_KEYS.map((key) => (
                <th key={key} className="day-head" scope="col">
                  {t(key)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {weeks.map((week, weekIndex) => {
              const rowKey =
                week.find((cell) => cell !== null)?.date ??
                `${month}-week-${weekIndex}`;
              let blanks = 0;
              return (
                <tr className="week-row" key={rowKey}>
                  {week.map((cell) => {
                    if (cell === null) {
                      blanks += 1;
                      return (
                        <td
                          key={`${rowKey}-blank-${blanks}`}
                          className="day-cell is-blank"
                        />
                      );
                    }
                    const count = recordedCount(cell);
                    const summary = cell.summary;
                    const observed = summary.holidays
                      .map((entry) => t(entry.nameKey))
                      .join(" · ");
                    return (
                      <td key={cell.date} className="day-td">
                        <button
                          type="button"
                          title={observed === "" ? undefined : observed}
                          aria-label={
                            count === 0
                              ? t("calendar.dayAriaEmpty", { date: cell.date })
                              : t("calendar.dayAria", {
                                  date: cell.date,
                                  count,
                                })
                          }
                          aria-pressed={cell.date === activeDate}
                          className={[
                            "day-cell",
                            cell.date === activeDate ? "is-active" : "",
                          ]
                            .filter((c) => c.length > 0)
                            .join(" ")}
                          onClick={() => {
                            setActiveDate(cell.date);
                            setMonth(yearMonthOf(cell.date));
                          }}
                        >
                          {Number(cell.date.slice(8, 10))}
                          <span className="cal-marks" aria-hidden="true">
                            {summary.taskCount > 0 ? (
                              <span className="cal-mark is-tasks" />
                            ) : null}
                            {summary.hasJournal ? (
                              <span className="cal-mark is-journal" />
                            ) : null}
                            {summary.habitCount > 0 ? (
                              <span className="cal-mark is-habits" />
                            ) : null}
                            {summary.incomeCents > 0 ||
                            summary.expenseCents > 0 ? (
                              <span className="cal-mark is-money" />
                            ) : null}
                            {summary.waterGoalMet ? (
                              <span className="cal-mark is-water" />
                            ) : null}
                          </span>
                        </button>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
        <button
          type="button"
          className="btn"
          onClick={() => {
            const dayNow = todayLocal();
            setActiveDate(dayNow);
            setMonth(yearMonthOf(dayNow));
          }}
        >
          <IconCalendar className="icon" /> {t("calendar.today")}
        </button>
      </div>

      <div className="mobile-quick">
        <p className="mobile-section-kicker figure">{activeDate}</p>
        {dayIsEmpty ? (
          <EmptyState>{t("calendar.dayEmpty")}</EmptyState>
        ) : (
          <>
            {day.holidays.length > 0 ? (
              <ul className="mobile-list">
                {day.holidays.map((entry) => (
                  <li
                    key={`${entry.date}-${entry.kind}`}
                    className="mobile-row"
                  >
                    <span className="mobile-row-text">{t(entry.nameKey)}</span>
                  </li>
                ))}
              </ul>
            ) : null}
            {dayTasks.length > 0 ? (
              <>
                <p className="mobile-section-kicker">
                  {t("calendar.dayTasks")}
                </p>
                <ul className="mobile-list">
                  {dayTasks.map((task) => (
                    <li key={`task-${task.id}`} className="mobile-row">
                      <span className="mobile-row-text">{task.title}</span>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
            <p className="mobile-row">
              <span className="mobile-row-text">
                {t("calendar.dayJournal")}
                <span className="mobile-row-meta">
                  {t(
                    day.hasJournal
                      ? "calendar.dayJournalWritten"
                      : "calendar.dayJournalMissing",
                  )}
                </span>
              </span>
            </p>
            {dayHabits.length > 0 ? (
              <>
                <p className="mobile-section-kicker">
                  {t("calendar.dayHabits")}
                </p>
                <ul className="mobile-list">
                  {dayHabits.map((name) => (
                    <li key={name} className="mobile-row">
                      <span className="mobile-row-text">{name}</span>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
            {hasMoney ? (
              <p className="mobile-row">
                <span className="mobile-row-text">
                  {t("calendar.dayMoney")}
                  <span className="mobile-row-meta">
                    {formatMMK(day.incomeCents)} · {formatMMK(day.expenseCents)}
                  </span>
                </span>
              </p>
            ) : null}
            {day.waterTotalMl > 0 ? (
              <p className="mobile-row">
                <span className="mobile-row-text">
                  {t("calendar.dayWater")}
                  <span className="mobile-row-meta">
                    {day.waterGoalMl !== null
                      ? t("calendar.dayWaterGoal", {
                          total: day.waterTotalMl,
                          goal: day.waterGoalMl,
                        })
                      : t("calendar.dayWaterNoGoal", {
                          total: day.waterTotalMl,
                        })}
                  </span>
                </span>
              </p>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}

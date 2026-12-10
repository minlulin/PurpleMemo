// Date helpers: local `yyyy-mm-dd` everywhere — "today" is the user's
// local date, never UTC.

/** Local date -> `yyyy-mm-dd` (zero-padded, no UTC shift). */
export function toISODate(d: Date): string {
  const y = String(d.getFullYear()).padStart(4, "0");
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInCalendarMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

/**
 * True when `raw` is a strict `YYYY-MM-DD` date on the proleptic Gregorian
 * calendar (year >= 1, month 01-12, real day for that month and leap year).
 * Checked with plain arithmetic rather than `new Date(...)` so JS Date
 * rollover (`2026-02-31` -> Mar 3) and two-digit year mapping never smuggle
 * impossible dates past validation.
 */
export function isValidISODate(raw: string): boolean {
  const match = ISO_DATE_RE.exec(raw);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12) return false;
  return day >= 1 && day <= daysInCalendarMonth(year, month);
}

/** Today's local date as `yyyy-mm-dd`. */
export function todayLocal(): string {
  return toISODate(new Date());
}

/**
 * Local date-time as `yyyy-mm-ddTHH:mm` — the format `datetime-local`
 * inputs produce and the reminders table stores. Never UTC: a
 * `toISOString()` here would shift reminders by the timezone offset
 * (local time everywhere).
 */
export function localISODateTime(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${toISODate(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** `yyyy-mm-dd` -> `yyyy-mm` (month bucket for summaries). */
export function yearMonthOf(isoDate: string): string {
  return isoDate.slice(0, 7);
}

/** Add days to an ISO date, returning a new ISO date (local). Invalid input returns unchanged. */
export function addDays(isoDate: string, days: number): string {
  if (!isValidISODate(isoDate)) return isoDate;
  const d = new Date(`${isoDate}T00:00:00`);
  d.setDate(d.getDate() + days);
  return toISODate(d);
}

/** Add months to an ISO date, clamping the day (Jan 31 + 1mo -> Feb 28). Invalid input returns unchanged. */
export function addMonths(isoDate: string, months: number): string {
  if (!isValidISODate(isoDate)) return isoDate;
  const d = new Date(`${isoDate}T00:00:00`);
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + months);
  const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, lastDay));
  return toISODate(d);
}

/**
 * Shift a `yyyy-mm` month bucket by `delta` months (e.g. "2026-01" + 1 ->
 * "2026-02"). Single shared copy — Budget, Habits, Journal and Memories all
 * month-navigate through this one function.
 *
 * Done with plain arithmetic rather than `new Date(y, m - 1 + delta, 1)`:
 * the Date constructor maps years 0-99 into the 1900s, so "0050-06" would
 * come back as 1950. Anything not shaped exactly `yyyy-mm` is returned
 * unchanged.
 */
export function shiftYearMonth(yearMonth: string, delta: number): string {
  const match = /^(\d{4})-(\d{2})$/.exec(yearMonth);
  if (!match) return yearMonth;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const total = year * 12 + (month - 1) + delta;
  const nextYear = Math.floor(total / 12);
  const nextMonth = (((total % 12) + 12) % 12) + 1;
  return `${String(nextYear).padStart(4, "0")}-${String(nextMonth).padStart(2, "0")}`;
}

const YEAR_MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

/**
 * Half-open `[from, to)` bounds for one `yyyy-mm` bucket, for SQL range
 * predicates over a `yyyy-mm-dd` column.
 *
 * `entry_date >= from AND entry_date < to` is index-friendly (`SEARCH ...
 * USING INDEX`), while the equivalent `substr(entry_date, 1, 7) = ?` forces a
 * full `SCAN` because no index can serve a function of the column.
 *
 * Malformed input returns `from === to`, which no row can satisfy — the same
 * empty answer the old substr comparison gave, so callers need no error path.
 */
export function monthRange(yearMonth: string): { from: string; to: string } {
  if (!YEAR_MONTH_RE.test(yearMonth)) return { from: yearMonth, to: yearMonth };
  return { from: `${yearMonth}-01`, to: `${shiftYearMonth(yearMonth, 1)}-01` };
}

/**
 * Half-open `[from, to)` bounds for one `yyyy` bucket (`from` is Jan 1 of the
 * year, `to` is Jan 1 of the next). Same index and malformed-input contract as
 * {@link monthRange}.
 */
export function yearRange(year: string): { from: string; to: string } {
  if (!/^\d{4}$/.test(year)) return { from: year, to: year };
  const next = String(Number(year) + 1).padStart(4, "0");
  return { from: `${year}-01-01`, to: `${next}-01-01` };
}

/**
 * Add days to a `yyyy-mm-ddTHH:mm` local datetime, keeping the same format.
 * Invalid input returns unchanged (never throws).
 */
export function addDaysToDateTime(isoDateTime: string, days: number): string {
  const d = new Date(isoDateTime);
  if (Number.isNaN(d.getTime())) return isoDateTime;
  d.setDate(d.getDate() + days);
  return localISODateTime(d);
}

/**
 * Add months to a `yyyy-mm-ddTHH:mm` local datetime, clamping the day
 * (Jan 31 + 1mo -> Feb 28). Invalid input returns unchanged (never throws).
 */
export function addMonthsToDateTime(
  isoDateTime: string,
  months: number,
): string {
  const d = new Date(isoDateTime);
  if (Number.isNaN(d.getTime())) return isoDateTime;
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + months);
  const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, lastDay));
  return localISODateTime(d);
}

/** Frequency step in months (recurring payments). */
export const FREQUENCY_MONTHS: Record<string, number> = {
  weekly: 0, // special-cased as days
  monthly: 1,
  quarterly: 3,
  yearly: 12,
};

/** Advance a due date by one frequency step (weekly = +7 days). */
export function advanceDate(isoDate: string, frequency: string): string {
  if (frequency === "weekly") return addDays(isoDate, 7);
  return addMonths(isoDate, FREQUENCY_MONTHS[frequency] ?? 1);
}

/** Whole-day difference a - b (positive when a is after b). */
export function daysBetween(a: string, b: string): number {
  const ms =
    new Date(`${a}T00:00:00`).getTime() - new Date(`${b}T00:00:00`).getTime();
  return Math.round(ms / 86_400_000);
}

/** Inclusive list of ISO dates in the month of `yyyy-mm`, oldest first. */
export function datesInMonth(yearMonth: string): string[] {
  const [y, m] = yearMonth.split("-").map(Number);
  if (!y || !m || m < 1 || m > 12) return [];
  // Counted, never `new Date(y, m, 0).getDate()`: that constructor maps years
  // 0–99 to 1900+y, the bug `shiftYearMonth` already documents and avoids.
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const count =
    [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1] ?? 0;
  const out: string[] = [];
  for (let d = 1; d <= count; d++) {
    out.push(`${yearMonth}-${String(d).padStart(2, "0")}`);
  }
  return out;
}

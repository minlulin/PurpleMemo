// Myanmar public holidays and full-moon days, for the Journal calendar's
// overlay. A fixed built-in list, not a downloaded calendar: the app is
// offline and has no network to ask.
//
// VERIFIED on 2026-12-03 against the Ministry of Foreign Affairs list
// (mofa.gov.mm/about-myanmar/public-holidays/), the Ministry of
// Immigration's 2026 list (moip.gov.mm/notice/public-holiday) and
// SCB's 2026 national-holiday table (scbmm.com/en/about-us/national-holiday).
// The three agree on every date below.
//
// Deliberately NOT included, and why:
// - Eid al-Adha and Deepavali: the official lists say "to be announced".
// - Chinese New Year, and the New Year / Union Day / Armed Forces
//   "bridge" days: imported or substitute days, not Myanmar observances.
// - Every other uposatha (lunar quarter) day: no official list publishes
//   them, and computing them needs a lunar calendar this app does not have.
//   Only the full-moon days the lists NAME are here. Thadingyut and
//   Tazaungmone are published as multi-day holidays, not as one full-moon
//   date, so their full-moon day is not claimed (a guess would be worse
//   than an absent mark).
// - 2025 and 2027: this batch shipped 2026 only, verified; those years
//   get no marks rather than a wrong one.

import type { MessageKey } from "./i18n.ts";

/** What the mark means: a public holiday or a full-moon day. */
export type MyanmarDayKind = "holiday" | "fullMoon";

/** One marked day. */
export interface MyanmarCalendarDay {
  /** `YYYY-MM-DD`, the day the overlay marks. */
  date: string;
  /** Which mark it gets; a day can carry both (2 March is one). */
  kind: MyanmarDayKind;
  /** Its name, as a catalogue key: the page never branches on language. */
  nameKey: MessageKey;
}

/** The Maha Thingyan public holidays, 11–19 April 2026. */
const THINGYAN_2026 = [
  "2026-04-11",
  "2026-04-12",
  "2026-04-13",
  "2026-04-14",
  "2026-04-15",
  "2026-04-16",
  "2026-04-17",
  "2026-04-18",
  "2026-04-19",
].map(
  (date): MyanmarCalendarDay => ({
    date,
    kind: "holiday",
    nameKey: "myanmar.thingyan",
  }),
);

export const MYANMAR_CALENDAR_YEAR = 2026;

export const MYANMAR_HOLIDAYS_2026: readonly MyanmarCalendarDay[] = [
  { date: "2026-01-01", kind: "holiday", nameKey: "myanmar.newYear" },
  { date: "2026-01-02", kind: "holiday", nameKey: "myanmar.newYearHoliday" },
  {
    date: "2026-01-04",
    kind: "holiday",
    nameKey: "myanmar.independenceDay",
  },
  { date: "2026-02-12", kind: "holiday", nameKey: "myanmar.unionDay" },
  { date: "2026-02-13", kind: "holiday", nameKey: "myanmar.unionDayHoliday" },
  { date: "2026-03-02", kind: "holiday", nameKey: "myanmar.peasantsDay" },
  // The full moon of Tabaung fell on the same day as Peasants' Day in 2026.
  { date: "2026-03-02", kind: "fullMoon", nameKey: "myanmar.tabaungFullMoon" },
  {
    date: "2026-03-27",
    kind: "holiday",
    nameKey: "myanmar.armedForcesDay",
  },
  ...THINGYAN_2026,
  { date: "2026-04-30", kind: "fullMoon", nameKey: "myanmar.kasonFullMoon" },
  { date: "2026-05-01", kind: "holiday", nameKey: "myanmar.labourDay" },
  { date: "2026-07-19", kind: "holiday", nameKey: "myanmar.martyrsDay" },
  { date: "2026-07-29", kind: "fullMoon", nameKey: "myanmar.wasoFullMoon" },
  { date: "2026-10-25", kind: "holiday", nameKey: "myanmar.thadingyut" },
  { date: "2026-10-26", kind: "holiday", nameKey: "myanmar.thadingyut" },
  { date: "2026-10-27", kind: "holiday", nameKey: "myanmar.thadingyut" },
  { date: "2026-11-23", kind: "holiday", nameKey: "myanmar.tazaungmone" },
  { date: "2026-11-24", kind: "holiday", nameKey: "myanmar.tazaungmone" },
  { date: "2026-12-04", kind: "holiday", nameKey: "myanmar.nationalDay" },
  { date: "2026-12-25", kind: "holiday", nameKey: "myanmar.christmas" },
];

/**
 * The marks on `date` (`YYYY-MM-DD`); empty for an ordinary day, which is
 * most of the calendar. Pure, so the overlay is tested without a page.
 */
export function myanmarDaysOn(date: string): MyanmarCalendarDay[] {
  return MYANMAR_HOLIDAYS_2026.filter((day) => day.date === date);
}

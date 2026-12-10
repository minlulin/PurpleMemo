import type { enDates } from "./dates.ts";

export const myDates: Record<keyof typeof enDates, string> = {
  // Months — the year comes first in Burmese, so the template carries that
  // order rather than the pages gluing the two halves together.
  "month.01": "ဇန်နဝါရီ",
  "month.02": "ဖေဖော်ဝါရီ",
  "month.03": "မတ်",
  "month.04": "ဧပြီ",
  "month.05": "မေ",
  "month.06": "ဇွန်",
  "month.07": "ဇူလိုင်",
  "month.08": "ဩဂုတ်",
  "month.09": "စက်တင်ဘာ",
  "month.10": "အောက်တိုဘာ",
  "month.11": "နိုဝင်ဘာ",
  "month.12": "ဒီဇင်ဘာ",
  "month.year": "{year} ခုနှစ် {month}လ",
  "month.gridCaption": "{name} အတွက် {month}",
  "month.previous": "ယမန်လ",
  "month.next": "နောက်လ",
  "month.this": "ယခုလ",

  "weekday.sun": "နွေ",
  "weekday.mon": "လာ",
  "weekday.tue": "ဂါ",
  "weekday.wed": "ဟူး",
  // Each abbreviation is the day's distinguishing syllable: ကြာသပတေး → ကြာ,
  // သောကြာ → သော, စနေ → နေ. Thursday and Friday share a syllable (ကြာ), so
  // reading down the column is not enough to spot a shift — Sunday..Saturday
  // must be spelled out in order.
  "weekday.thu": "ကြာ",
  "weekday.fri": "သော",
  "weekday.sat": "နေ",
};

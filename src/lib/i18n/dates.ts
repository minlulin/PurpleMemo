export const enDates = {
  // Months — the month/year headings on Budget, Journal, Habits and Memories.
  // The name and the word order around the year both come from here, so a
  // Burmese page does not show "October 2026" under Burmese tabs.
  "month.01": "January",
  "month.02": "February",
  "month.03": "March",
  "month.04": "April",
  "month.05": "May",
  "month.06": "June",
  "month.07": "July",
  "month.08": "August",
  "month.09": "September",
  "month.10": "October",
  "month.11": "November",
  "month.12": "December",
  "month.year": "{month} {year}",
  "month.gridCaption": "{month} for {name}",
  // Month navigation is shared chrome (Budget's month/limits views and the
  // Habits grid), not one page's namespace.
  "month.previous": "Previous month",
  "month.next": "Next month",
  "month.this": "This month",

  // Weekday headings for the month grid. Abbreviations, so they are keys
  // rather than echoed locale data.
  "weekday.sun": "Su",
  "weekday.mon": "Mo",
  "weekday.tue": "Tu",
  "weekday.wed": "We",
  "weekday.thu": "Th",
  "weekday.fri": "Fr",
  "weekday.sat": "Sa",
} as const;

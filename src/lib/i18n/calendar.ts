// The calendar's own words. Month and weekday headings come from the shared
// `month.*`/`weekday.*` catalogue, and the two Myanmar observances reuse the
// Journal's legend keys — a second translation of the same mark could drift.

export const enCalendar = {
  "calendar.title": "Calendar",
  "calendar.subtitle": "One month across everything you keep",
  "calendar.gridAria": "Month calendar",
  "calendar.hint":
    "Each day shows what you did: tasks due, a journal entry, habit check-ins, money, and whether your water goal was met. Pick a day to read its list.",
  "calendar.previous": "Previous month",
  "calendar.next": "Next month",
  "calendar.today": "Today",
  "calendar.dayAria": "{date}: {count} things recorded",
  "calendar.dayAriaEmpty": "{date}: nothing recorded",
  "calendar.legendTasks": "Task due",
  "calendar.legendJournal": "Journal entry",
  "calendar.legendHabits": "Habit check-in",
  "calendar.legendMoney": "Money recorded",
  "calendar.legendWater": "Water goal met",
  "calendar.dayTasks": "Tasks due",
  "calendar.dayJournal": "Journal entry",
  "calendar.dayJournalWritten": "Written",
  "calendar.dayJournalMissing": "Nothing written",
  "calendar.dayHabits": "Habit check-ins",
  "calendar.dayMoney": "Money",
  "calendar.dayMoneyIn": "In {amount}",
  "calendar.dayMoneyOut": "Out {amount}",
  "calendar.dayWater": "Water",
  "calendar.dayWaterGoal": "{total} of {goal} ml",
  "calendar.dayWaterNoGoal": "{total} ml",
  "calendar.dayWaterMet": "Goal met",
  "calendar.dayEmpty": "Nothing recorded on this day.",
  "calendar.holidaysHeading": "Holidays and full moons",
} as const;

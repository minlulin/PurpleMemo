// Water reminder copy. One catalogue for the card, the reminder and the
// Settings section, because the three surfaces name the same things.
// Placeholders are the ones `translate` interpolates ({total}, {goal}, {ml},
// {date}); numbers are pre-formatted by the caller, so they stay readable in
// both languages.

export const enWater = {
  "water.title": "Water",
  "water.today": "Today",
  "water.goalMetShort": "Goal met",
  "water.progress": "{total} / {goal} ml",
  "water.noGoal": "Set your weight to get a daily water goal.",
  "water.setup": "Set it up",
  "water.addCup": "+{ml} ml",
  "water.customLabel": "Custom amount",
  "water.customPlaceholder": "ml",
  "water.add": "Add",
  "water.addAria": "Add {ml} ml of water",
  "water.glassAria": "{total} of {goal} ml today",
  "water.glassNoGoalAria": "{total} ml today, no goal set",
  "water.goalMet": "Daily goal reached",
  "water.remaining": "{ml} ml to go",
  "water.weekHeading": "Last 7 days",
  "water.dayAria": "{date}: {ml} ml",
  "water.dayAriaGoal": "{date}: {ml} of {goal} ml",
  "water.logFailed": "Could not save that drink.",
  "water.reminderTitle": "Time for a glass of water",
  "water.reminderBody": "A glass now keeps you on pace.",
  "settings.section.water": "Water",
  "settings.waterTitle": "Water goal",
  "settings.waterHint":
    "The goal is your body weight × 35 ml, rounded to the nearest 100 ml. A hot climate adds 15%.",
  "settings.waterWeight": "Body weight (kg)",
  "settings.waterWeightPlaceholder": "e.g. 70",
  "settings.waterHot": "Hot climate (+15%)",
  "settings.waterOverride": "Manual goal (ml)",
  "settings.waterOverrideHint": "Leave empty to use your weight.",
  "settings.waterCup": "Cup size (ml)",
  "settings.waterWake": "Wake window",
  "settings.waterStart": "From",
  "settings.waterEnd": "To",
  "settings.waterWakeOrder":
    "The wake window's end must be later than its start.",
  "settings.waterInterval": "Reminder interval (hours)",
  "settings.waterGoalPreview": "Daily goal: {goal} ml",
  "settings.waterGoalUnset":
    "Set your weight or a manual goal to see the daily goal.",
  "settings.waterReminders": "Water reminders",
  "settings.waterRemindersHint":
    "Off stops all water reminders on this device.",
  "settings.waterSaved": "Water settings saved.",
} as const;

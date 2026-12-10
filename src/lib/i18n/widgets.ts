// The home-screen widgets (Batch 7). Plain words only: no "widget provider", no
// "RemoteViews", no "intent". The user is told what the thing on their home
// screen does and what it will not do, and the instruction lives behind the
// HelpTip's "?" like every other instruction in the app.
export const enWidgets = {
  "widget.title": "Today",
  "widget.empty": "Nothing asks for you today",
  "widget.capture": "New memo",
  "widget.hint":
    "Your phone's home screen can hold two panels: today's tasks and habits, where one tap logs a task or a check-in, and a memo button that opens the same box as the shortcut. A tap always opens Purple Memo first, so nothing is written while the app is locked. Add them from your home screen's list of panels.",
  "widget.taskDone": "Task done from the home screen.",
  "widget.habitDone": "Checked in from the home screen.",
  "widget.tapFailed":
    "That tap could not be saved. Open the app and try again.",
  "widget.noWidgets": "This screen has no panels to add on this device.",
} as const;

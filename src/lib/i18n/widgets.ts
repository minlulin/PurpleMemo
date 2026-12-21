// The home-screen widgets (Batch 7). Plain words only: no "widget provider", no
// "RemoteViews", no "intent". The user is told what the thing on their home
// screen does and what it will not do, and the instruction lives behind the
// HelpTip's "?" like every other instruction in the app.
export const enWidgets = {
  "widget.title": "Today",
  "widget.empty": "Nothing asks for you today",
  "widget.capture": "New memo",
  "widget.taskDone": "Task done from the home screen.",
  "widget.habitDone": "Checked in from the home screen.",
  "widget.tapFailed":
    "That tap could not be saved. Open the app and try again.",
} as const;

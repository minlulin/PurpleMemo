export const enReset = {
  "reset.dangerZone": "Danger zone",
  "reset.dangerZoneBadge": "Permanent",
  "reset.factoryReset": "Factory reset",
  "reset.irreversible": "A factory reset cannot be undone.",
  "reset.acknowledge":
    "I understand this permanently deletes everything Purple Memo stores on this device, and that it cannot be undone.",
  "reset.confirmWhat": "everything Purple Memo stores",
  "reset.run": "Factory reset…",
  "reset.running":
    "Factory reset is running — the database is being closed and everything is being deleted. Do not close the app.",
  "reset.successTitle": "Factory reset complete",
  "reset.successBody":
    "Everything Purple Memo stored on this device was removed. Restart to run first-run setup again.",
  "reset.restart": "Restart Purple Memo",
  "reset.incompleteTitle": "Factory reset did NOT complete",
  "reset.incompleteBody":
    "Some steps failed, and this session is over: the database connection is closed, so Purple Memo cannot be used until it is started again. The reset is safe to run again — retry it. If it keeps failing, close Purple Memo and start it yourself: the next launch finishes the reset before opening. Each step below shows whether it was removed, already absent, failed, or was not attempted.",
  "reset.keyLossTitle": "This copy cannot be opened",
  "reset.keyLossBody":
    "The key that protects this phone's copy is gone, so Purple Memo cannot open it and will not create a new key over it. Nothing has been erased yet. If you choose to wipe and start over, everything on this phone is erased and you will pair with the desktop again.",
  "reset.keyLossWipe": "Wipe and start over",
  "reset.keyLossConfirm": "Tap again to erase everything on this phone",
  "reset.keyLossWiping": "Wiping…",
  "reset.keyLossFailed":
    "The wipe could not start, so nothing was erased. Try again.",
  "reset.retry": "Retry reset",
  "reset.errorTitle": "The factory reset could not run",
  "reset.errorBody":
    "The reset attempt failed before a full report could be produced. Nothing can be assumed about what was removed — the session is over either way: the database connection is closed, so retry the reset or close Purple Memo and start it yourself.",
  "reset.component.listenersStop": "Pairing listener",
  "reset.component.database": "Encrypted database",
  "reset.component.photos": "Photos",
  "reset.component.backups": "Backup copies the app made",
  "reset.component.logs": "Log files",
  "reset.component.keyringKey": "Database key (Windows credential store)",
  "reset.component.androidState": "Reminder alarms, widgets and pending shares",
  "reset.status.removed": "Removed",
  "reset.status.alreadyAbsent": "Already absent",
  "reset.status.failed": "Failed",
  "reset.status.notAttempted": "Not attempted",
} as const;

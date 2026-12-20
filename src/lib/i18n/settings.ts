export const enSettings = {
  "settings.pinUpdated": "PIN updated.",
  "settings.title": "Settings",
  "settings.filterPlaceholder": "Filter settings…",
  "settings.filterLabel": "Filter settings",
  "settings.sectionsLabel": "Settings sections",
  "settings.noMatches": "No settings match “{query}”.",
  "settings.section.appearance": "Appearance",
  "settings.section.lock": "App lock & PIN",
  "settings.section.notifications": "Notifications",
  "settings.section.vault": "Vault",
  "settings.section.keyExport": "Encryption key",
  "settings.section.backup": "Backup",
  "settings.section.pairing": "Pairing",
  "settings.section.pairedPhone": "Paired phone",
  "settings.section.updates": "Updates",
  "settings.section.about": "About",
  "settings.theme": "Theme",
  "settings.themeDark": "Dark",
  "settings.themeLight": "Light",
  "settings.themeOled": "OLED Black",
  "settings.themeEmber": "Ember",
  "settings.autoLock": "Lock after idle",
  "settings.autoLockNever": "Never",
  "settings.currentPin": "Current PIN",
  "settings.newPin": "New PIN (at least {count} characters)",
  "settings.confirmNewPin": "Confirm new PIN",
  "settings.newQuestion": "New security question (blank keeps the old one)",
  "settings.newAnswer": "New answer",
  "settings.changingPin": "Updating…",
  "settings.changePin": "Change PIN",
  "settings.pinAbsent": "No PIN is set yet — complete the first-run setup.",
  "settings.pinUnreadable.corrupt":
    "The stored PIN is corrupt (not valid JSON) — nothing was changed.",
  "settings.pinUnreadable.malformed":
    "The stored PIN is in an unexpected shape — nothing was changed.",
  "settings.pinUnreadable.weakIterations":
    "The stored PIN was hashed with too few iterations to be trusted — nothing was changed.",
  "settings.pinWrong": "Current PIN is wrong.",
  "settings.pinTooShort": "New PIN must be at least {count} characters.",
  "settings.pinMismatch": "New PINs do not match.",
  "settings.pinQuestionPair":
    "Provide BOTH a question and an answer to change the fallback — nothing was changed.",
  "settings.biometric.label": "Fingerprint or face unlock",
  "settings.biometric.description":
    "Unlock with the phone's fingerprint or face instead of typing your PIN. The PIN keeps working exactly as before — biometric is an extra way in, never a replacement.",
  "settings.biometric.on": "Fingerprint or face unlock is on.",
  "settings.biometric.off": "Fingerprint or face unlock is off.",
  "settings.biometric.turnOn": "Turn on",
  "settings.biometric.turnOff": "Turn off",
  "settings.biometric.pinPrompt": "Enter your current PIN to turn this on.",
  "settings.biometric.wrongPin": "Wrong PIN — unlock is still off.",
  "settings.biometric.reasonNoneEnrolled":
    "Nothing is enrolled on this phone. Add a fingerprint or face in the phone's own settings first.",
  "settings.biometric.reasonNoHardware":
    "This phone has no fingerprint or face sensor.",
  "settings.biometric.reasonUnavailable":
    "Not available on this phone right now.",
  "settings.biometric.setPinFirst":
    "Set an app PIN first — fingerprint or face unlock sits beside the PIN, not in place of it.",
  "settings.previewLabel": "Notification previews",
  "settings.previewsOn": "previews on",
  "settings.previewsOff": "previews off",
  "settings.previewHint":
    "Include reminder text in notifications. Off (the default) means every notification says only that a reminder is due — never its title or note. When several come due at once, they share one summary alert either way.",
  "settings.openVault": "Open Vault",
  "settings.keyExportTitle": "Encryption key export",
  "settings.sensitive": "Sensitive",
  "settings.keyExportWarn":
    "If this key is lost, the data it protects cannot be recovered.",
  "settings.keyExportAck":
    "I understand — the key goes into its own file, never into a backup.",
  "settings.keyExportAckRequired":
    "Tick the acknowledgement first — the key must go into its own file, never into a backup.",
  "settings.keyWriting": "Writing…",
  "settings.keySave": "Save encryption key…",
  "settings.keySaveTitle": "Save Purple Memo encryption key",
  "settings.keyTextFile": "Text file",
  "settings.keySaved":
    "Encryption key saved to {path}. Store it separately from backups.",
  "settings.pairTitle": "Pair a phone",
  "settings.protocolBadge": "Protocol v2",
  "settings.signedReleases": "Signed releases",
  "settings.checkUpdates": "Check for updates",
  "settings.downloading": "Downloading…",
  "settings.downloadingPercent": "Downloading… {percent}%",
  "settings.installVersion": "Install {version}",
  "settings.updateAvailable":
    "Purple Memo {version} is available — you have {current}.",
  "settings.published": "Published {date}",
  "settings.noNewerRelease": "No newer release is published yet.",
  "settings.updateInstalled":
    "Update installed — restart Purple Memo to run the new version.",
  "settings.backupBeforeUpdate":
    "Back up before updating. An update never touches your data, but a backup is how you go back if anything goes wrong.",
  "settings.checkFailed": "Could not check for updates: {error}",
  "settings.updateFailed": "Update failed: {error}",
  "settings.openSource": "Open Source",
  "settings.version": "Version {version}",

  "settings.language": "Language",
  "settings.closeToTray": "Minimize to tray on close",
  "settings.closeToTrayHint":
    "Closing the window keeps Purple Memo running in the system tray, so reminders keep firing while it looks closed. Turn this off to make closing quit the app instead.",

  "settings.pairedPhoneTitle": "Paired phone",
  "settings.pairedPhoneNoneBadge": "No phone paired",
  "settings.pairedPhoneTrustedBadge": "Remembered",
  "settings.pairedPhoneReachable": "Let my paired phone stay connected",
  "settings.pairedPhoneReachableHint":
    "While this app is running, your paired phone can sync without a new code — like a phone and notebook that have already met. Turn this off and the notebook is reachable only while pairing is on screen.",
  "settings.pairedPhoneStatusReachable":
    "Your phone can reach this notebook right now.",
  "settings.pairedPhoneStatusUnreachable":
    "Your phone cannot reach this notebook right now. Turning the switch off and on again usually fixes it.",
  "settings.pairedPhoneNoneBody":
    "No phone is paired yet. Pair one from the Sync panel above — after that it stays remembered until you forget it here.",
  "settings.pairedPhoneName": "Trusted phone",
  "settings.pairedPhoneNameFallback": "Phone",
  "settings.pairedPhoneDeviceId": "Device id",
  "settings.pairedPhonePending":
    "{count} change(s) are still waiting to be sent to this phone.",
  "settings.pairedPhoneForgetWhat":
    "Forget this phone — it will never sync with this notebook again until you pair it with a fresh code",
  "settings.pairedPhoneForgetWhatPending":
    "Forget this phone and drop the {count} undelivered change(s) addressed to it",
  "settings.pairedPhoneForget": "Forget this phone",
  "settings.pairedPhoneForgotten":
    "Phone forgotten — it will not sync again until you pair it with a fresh code. ({count} undelivered change(s) dropped.)",

  "settings.backupTitle": "Backup & restore",
  "settings.backupBadge": ".zip or password-protected",
  "settings.lastBackupNever":
    "No backup has been made on this device. Everything here lives only on this machine — export one now.",
  "settings.lastBackupAge":
    "Last backup: {age} ({date}) — {rows} rows, {photos} photos.",
  "settings.lastBackupStale":
    "Last backup: {age} ({date}) — more than {days} days old. A disk failure would now lose everything written since then.",
  "settings.protectBackup":
    "Protect the backup with a password (a .{ext} file that needs this password to open)",
  "settings.backupPlainWarning":
    "A backup without a password is not encrypted. Anyone who gets the file can read everything in it — turn on password protection if that matters.",
  "settings.passwordTooShort":
    "The backup password must be at least {min} characters long — nothing was exported.",
  "settings.safetyCopiesTitle": "Safety copies",
  "settings.safetyCopiesNote":
    "Copies Purple Memo keeps before an import or a schema update. The newest two are kept automatically.",
  "settings.safetyCopiesSummary": "{count} safety copies, {size} in total",
  "settings.safetyCopiesNone": "No safety copies are kept right now.",
  "settings.safetyCopyDelete": "Delete",
  "settings.backupPassword": "Backup password",
  "settings.confirmBackupPassword": "Confirm backup password",
  "settings.exporting": "Exporting…",
  "settings.exportBackup": "Export backup",
  "settings.importing": "Importing…",
  "settings.importBackup": "Import backup",
  "settings.opening": "Opening…",
  "settings.openBackup": "Open backup",
  "settings.checkBackup": "Check a backup file",
  "settings.checkBackupHint":
    "Runs the import's own checks on the file and changes nothing — if it says OK, the import would accept it.",
  "settings.checkingBackup": "Checking…",
  "settings.checkOk":
    "This file is a complete backup: {rows} rows and {photos} photos, exported {date}.",
  "settings.checkEncrypted":
    "This file is password-protected — choose it under Import backup to enter its password.",
  "settings.checkBad": "Not a backup this build can open: {error}",
  "settings.summary":
    "Backup from {date}: {rows} rows across {tables} tables, {photos} photos. Continuing replaces ALL current data.",
  "settings.replaceAll": "Replace all data",
  "settings.passwordMismatch":
    "The two passwords do not match — nothing was exported.",
  "settings.passwordRequired":
    "Tick password protection and choose a password before exporting, or untick it to export without one — nothing was exported.",
  "settings.saveBackupTitle": "Save Purple Memo backup",
  "settings.encryptedBackupFilter": "Password-protected Purple Memo backup",
  "settings.backupFilter": "Purple Memo backup",
  "settings.backupSaved":
    "Backup saved to {path} — {rows} rows, {photos} photos",
  "settings.backupSavedEncrypted":
    "Backup saved to {path} — {rows} rows, {photos} photos, password-protected",
  "settings.tooLarge":
    "Backup archive is larger than the {limit} byte limit — import rejected.",
  "settings.imported":
    "Imported {rows} rows and {photos} photos — the previous data is in {path}. Reloading…",
} as const;

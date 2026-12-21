export const enLock = {
  "lock.setup.title": "Welcome to Purple Memo",
  "lock.setup.intro":
    "Set a local PIN to protect your workspace. The PIN is required — there is no online recovery. Your security question below is the only way back in if you forget your PIN, and anyone who knows its answer can set a new PIN with it — so choose something only you know.",
  "lock.setup.appearance": "Choose your language and theme first.",
  "lock.setup.continue": "Continue",
  "lock.setup.choosePin": "Choose a PIN",
  "lock.setup.pinNote":
    "At least {count} characters. The PIN itself is never stored.",
  "lock.setup.pinLabel": "PIN (at least {count} characters)",
  "lock.setup.confirmPin": "Confirm PIN",
  "lock.setup.recoveryTitle": "Set your recovery question",
  "lock.setup.recoveryNote":
    "Your only way back in if you forget the PIN. Answer something only you know.",
  "lock.setup.question": "Security question",
  "lock.setup.questionPlaceholder": "e.g. What street did I grow up on?",
  "lock.setup.answer": "Security answer",
  "lock.setup.answerPlaceholder": "Memorable answer",
  "lock.setup.submit": "Set PIN and continue",
  "lock.setup.busy": "Setting up…",
  "lock.error.pinShort": "PIN must be at least {count} characters.",
  "lock.error.pinMismatch": "PINs do not match.",
  "lock.error.questionRequired":
    "A security question is required — it is your only recovery.",
  "lock.error.answerRequired": "The security answer is required.",

  "lock.title": "Purple Memo is locked",
  "lock.intro":
    "Enter your PIN to unlock your encrypted notebook and finance ledger.",
  "lock.pinLabel": "PIN",
  "lock.pinPlaceholder": "Enter PIN…",
  "lock.unlock": "Unlock",
  "lock.forgot": "Forgot PIN?",
  "lock.error.noAnswer":
    "No security answer is stored for this install — the PIN cannot be reset.",
  "lock.error.wrongPin": "Wrong PIN.",
  "lock.error.wrongAnswer": "Wrong answer.",
  "lock.error.tooMany":
    "Too many wrong attempts — wait {seconds} seconds before trying again.",
  "lock.biometric.promptTitle": "Unlock Purple Memo",
  "lock.biometric.usePin": "Use PIN",
  "lock.biometric.useFingerprint": "Use fingerprint",
  "lock.biometric.lockout": "Too many attempts. Use your PIN.",
  "lock.biometric.failed": "Fingerprint unlock did not work. Use your PIN.",
  "lock.reset.title": "Reset your PIN",
  "lock.reset.intro":
    "Answer your security question to set a new PIN. There is no other way to recover the PIN.",
  "lock.reset.warning":
    "This replaces your PIN. Anyone who knows your security answer can do the same and lock you out — if you still know your PIN, go back and use Change PIN in Settings instead.",
  "lock.reset.answer": "Answer",
  "lock.reset.answerPlaceholder": "Your security answer",
  "lock.reset.newPin": "New PIN",
  "lock.reset.confirmPin": "Confirm new PIN",
  "lock.reset.ack":
    "I understand this replaces my PIN, and that this is the only way to set one without knowing the current PIN.",
  "lock.reset.submit": "Set new PIN",
  "lock.reset.noAnswer":
    "The recovery fallback is unavailable for this install — the stored PIN is the only way in.",
  "lock.reset.shortPin": "New PIN must be at least {count} characters.",
  "lock.reset.unacknowledged":
    "Tick the acknowledgement first — a new PIN replaces the old one and cannot be undone.",
  "lock.language": "Language",
  "lock.unreadable.title": "Purple Memo is locked",
  "lock.unreadable.corrupt": "The saved PIN could not be read.",
  "lock.unreadable.malformed":
    "The saved PIN is not in a form this app can use.",
  "lock.unreadable.weakIterations":
    "The saved PIN was made with an old or weak setting and this version will not use it.",
  "lock.unreadable.body":
    "{detail} A PIN is already set, so setup will not open and unlocking is not possible until this is fixed. Restore a backup from before the problem started, then try again.",
  "lock.unreadable.help":
    "Technical detail: the saved PIN record failed a format or strength check. If trying again does not help, restore the settings row from an earlier backup.",
  "lock.unreadable.retry": "Try again",
} as const;

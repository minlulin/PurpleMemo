export const enInbox = {
  "inbox.title": "Inbox",
  "inbox.subtitle":
    "Write it down the moment you think of it. Decide later what it becomes.",
  "inbox.newMemo": "New memo",
  "inbox.placeholder":
    "Type it. Enter captures, Shift+Enter starts a new line.",
  "inbox.capture": "Capture",
  "inbox.capturing": "Capturing…",
  "inbox.empty":
    "Nothing waiting. Write something above, or press Ctrl+Shift+M from anywhere.",
  "inbox.capturedAt": "captured {date}",
  "inbox.archive": "Archive",
  "inbox.archiving": "Archiving…",
  "inbox.converting": "Converting…",
  // The three conversion refusals: thrown keyed from lib/inbox.ts so a
  // raced or stale Convert click explains itself in the active locale (D11).
  "inbox.convertGone": "That capture no longer exists.",
  "inbox.convertArchived":
    "That capture was archived, so there is nothing to convert.",
  "inbox.convertFailed":
    "The capture was not converted and nothing was written. Try again.",
  "inbox.convertExpenseForm":
    "An expense needs an amount, a category and a wallet. Choose them first.",
  "inbox.expenseTitle": "Turn this capture into an expense",
  "capture.shared": "Saved to your inbox.",
  // A share over ShareIntake's 32 KiB bound: the beginning is kept and the
  // capture itself says so, rather than the tail disappearing silently.
  "capture.shareTruncated":
    "The shared text was too long to keep whole, so only its beginning is in this capture.",
  "inbox.saveExpense": "Save expense",
  "inbox.convertedToast": "Converted to {target} #{id}.",
  "inbox.earlier": "Earlier",
  "inbox.earlierBadge": "converted & archived",
  "inbox.earlierNote":
    "A converted capture records which note, task or journal entry it became. That record stays even if the target is later deleted — the capture was still captured, and it is never converted a second time.",
  "inbox.show": "Show",
  "inbox.hide": "Hide",
  "inbox.nothingEarlier": "Nothing converted or archived yet.",
  "inbox.convertedTo": "converted to {target} #{id}",
  "inbox.convertedGone": "converted to {target} #{id}, which no longer exists",
  "inbox.convertedOnly": "converted",
  "inbox.archivedAt": "archived {date}",
  "inbox.target.note": "note",
  "inbox.target.task": "task",
  "inbox.target.journal": "journal",
  "inbox.makeNote": "Make a note",
  "inbox.makeTask": "Make a task",
  "inbox.addToJournal": "Add to today's journal",
  "inbox.makeExpense": "Make an expense",
  "inbox.target.expense": "expense",
  "inbox.what.capture": "capture",
  "inbox.what.convertedCapture": "converted capture",
  "inbox.what.archivedCapture": "archived capture",
} as const;

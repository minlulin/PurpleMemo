export const enRust = {
  "rust.error.generic": "Purple Memo could not complete that action: {detail}",
  "rust.error.dbClosed":
    "The database is closed — restart Purple Memo to use it again.",
  "rust.error.rawBody":
    "The photo data arrived in the wrong form — nothing was saved.",
  "rust.error.headerMissing":
    "The request was missing its {name} details — nothing was saved.",
  "rust.error.headerNotAscii":
    "The request's {name} details could not be read — nothing was saved.",
  "rust.error.leaseNotNumber":
    "The import session could not be identified — nothing was saved.",
  "rust.error.batchDuringTxn":
    "A database batch cannot run while a manual transaction is open.",
  "rust.error.txnAlreadyOpen": "A manual transaction is already open.",
  "rust.error.noTxnToCommit": "There is no open transaction to commit.",
  "rust.error.noTxnToRollback": "There is no open transaction to roll back.",
  "rust.error.photoTooLarge":
    "This photo is {size} MiB. Purple Memo accepts up to {limit} MiB per photo, because a larger one would make every backup containing it unrestorable. Compress or resize the image and try again — nothing was saved.",
  "rust.error.photoExt": "That image type is not one Purple Memo stores: {ext}",
  "rust.error.photoMonth":
    "That photo date is not one Purple Memo writes: {value}",
  "rust.error.photoPath": "That is not a photo path Purple Memo wrote: {path}",
  "rust.error.photoRead": "The photo could not be read: {detail}",
  "rust.error.photoThumbBatch":
    "Too many thumbnails were asked for at once: {count} (the limit is {limit}).",
  "rust.error.photoWrite": "The photo could not be saved: {detail}",
  "rust.error.photoDelete": "The photo could not be deleted: {detail}",
  "rust.error.ocrTooLarge":
    "That page is {size} MiB; the text reader accepts at most {limit} MiB at a time. Nothing was read.",
  "rust.error.ocrUnavailable":
    "No text reader is installed on this device, so nothing was read from the page.",
  "rust.error.ocrFailed": "The text reader could not read the page: {detail}",
  "rust.error.desktopOnly":
    "This part of Purple Memo exists only in the desktop app.",
  "rust.error.keyWrite":
    "The encryption key could not be written to that file: {detail}",
  "rust.error.flushFailed":
    "The database could not be flushed before the safety copy: {detail}",
  "rust.error.flushIncomplete":
    "The database flush before the safety copy did not finish ({checkpointed} of {logPages} pages), so the copy would have been stale and the import was cancelled before anything was replaced. Close any other program using this app's data folder and try again.",
  "rust.error.syncState":
    "This device's sync state could not be read: {detail}",
  "rust.error.schemaVersion":
    "The database version could not be read: {detail}",
  "rust.error.pairingHistory":
    "This device's pairing history could not be read: {detail}",
  "rust.error.rePairFlag": "The re-pair flag could not be read: {detail}",
  "rust.error.rePairRecord": "The re-pair flag could not be recorded: {detail}",
  "rust.error.pairingIdentity":
    "This device's pairing key could not be used: {detail}",
  "rust.error.offerIncomplete":
    "A pairing code needs both its six digits and its expiry.",
  "rust.error.notPinned":
    "This phone has not pinned that desktop, or the pairing was revoked, so there is nothing to pull.",
  "rust.error.pinPredatesPairing":
    "This phone was paired by an older version of Purple Memo. Forget this pairing and pair the phone again.",
  "rust.error.pairingIdUnusable":
    "This pairing's record cannot be used. Forget the phone and pair it again.",
  "rust.error.floorUnreadable":
    "This pairing's record is damaged, so syncing is paused to keep your data safe. Forget the phone and pair it again.",
  "rust.error.uploadOutcome":
    "An upload result is either its counts or its failure, never both or neither.",
  "rust.error.syncOutcome":
    "A sync result is either its applied position or its failure, never both or neither.",
  "rust.error.rePairConfirm":
    "Re-pairing replaces this device's pairing key, so it needs an explicit confirmation.",
  "rust.error.stateUnavailable":
    "This part of Purple Memo is not ready yet — restart the app.",
  "rust.error.resetInProgress":
    "A factory reset owns this app's data now — restart Purple Memo before writing again.",
  "rust.error.keyLossNotDetected":
    "This copy's key has not been lost, so the key-loss wipe cannot run.",
  "rust.error.keyLossWipeRunning":
    "The wipe is already running — wait for it to finish.",
  "rust.error.importInProgress":
    "An import is replacing this app's data — this change was refused; try again when it finishes.",
  "rust.error.emptyArchive": "The file is empty, so nothing was written.",
  "rust.error.pathIsDirectory": "{path} is a folder — pick a file name for it.",
  "rust.error.pathHasNoDirectory":
    "{path} has no folder to write into — pick a different name.",
  "rust.error.invalidDestination": "{path} is not a usable file name.",
  "rust.error.folderCreate":
    "The folder for {path} could not be created: {detail}",
  "rust.error.writeFailed": "{path} could not be written: {detail}",
  "rust.error.replaceFailed":
    "{path} could not be replaced ({detail}); the file is still at {temp}",
  "rust.error.linkEmpty": "That link is empty or too long to open.",
  "rust.error.linkPadded":
    "That link has spaces or control characters at its edges, so it was not opened.",
  "rust.error.linkScheme":
    "Only http and https links open outside Purple Memo.",
  "rust.error.browserStart": "The system browser could not be started.",
  "rust.error.locale": "That interface language is not one Purple Memo ships.",
} as const;

// Refusals from the repository layer (audit M10).
//
// One key per refusal a person can meet. They used to be English sentences
// thrown by budget, business, loans, trash, savedFilters, entityLinks and
// backupContainer, which a Burmese user saw as English on the failure paths.

export const enRefusal = {
  "refusal.itemGone": "That item no longer exists.",
  "refusal.amountPositive": "Enter a whole amount greater than zero.",
  "refusal.wholeKyat": "Enter a whole amount of kyat.",
  "refusal.wholeCents": "The amount must be a whole number of cents.",
  "refusal.walletInUseOne":
    "This wallet has 1 entry recorded against it. Rename it instead, or delete that entry first.",
  "refusal.walletInUse":
    "This wallet has {count} entries recorded against it. Rename it instead, or delete those entries first.",
  "refusal.transferSameWallet":
    "A transfer needs two different wallets — pick another wallet to move the money into.",
  "refusal.feeWholeOrZero":
    "A transfer fee must be a whole amount, zero or more.",
  "refusal.feeWithoutCategory":
    "A transfer with no fee cannot name a fee category — remove it or enter the fee.",
  "refusal.planOneShape":
    "Give the category one plan: a monthly amount, or a save-by date and its amount.",
  "refusal.sameCategory":
    "Choose two different categories to move money between.",
  "refusal.planRequired":
    "Both categories need a monthly plan before money can move between them.",
  "refusal.moveAmount":
    "Enter a whole amount greater than zero that leaves the first category a plan above zero.",
  "refusal.ruleNeedsText":
    "A rule needs the word or words the note should contain.",
  "refusal.scheduleHasDrafts":
    "This standing bill still has {count} drafts to approve or skip. Decide those first, then delete it.",
  "refusal.totalBelowPaid":
    "This job has already been paid {amount}, so its total cannot be lowered below that.",
  "refusal.totalBelowRepaid":
    "This loan has already been repaid {amount}, so its amount cannot be lowered below that.",
  "refusal.splitExpenseEdit":
    "This expense is split into parts. Change it on the desktop, where its parts can be edited.",
  "refusal.payablePaid":
    "This payable is already paid, and its amount is recorded in the Budget as an expense. Change that expense entry instead.",
  "refusal.dataMissing":
    "A required record is missing. Restart the app, then try again.",
  "refusal.searchNeedsQuery": "A saved search needs something to search for.",
  "refusal.searchDateOrder": "A saved search cannot end before it starts.",
  "refusal.searchNeedsName": "A saved search needs a name.",
  "refusal.searchNameTooLong":
    "A saved search name may be at most {max} characters.",
  "refusal.cannotLink": "A {type} cannot be linked.",
  "refusal.cannotLinkNoRow": "An item with no saved row cannot be linked.",
  "refusal.selfLink": "An item cannot be linked to itself.",
  "refusal.backupPasswordEmpty": "A backup password cannot be empty.",
  "refusal.backupPasswordTooShort":
    "A backup password must be at least {min} characters long.",
  "refusal.backupJobPaymentMismatch":
    "Work record {row} in the backup has a payment total that does not match its payment records, so the backup was refused.",
  "refusal.backupLoanPaymentMismatch":
    "Loan record {row} in the backup has a repayment total that does not match its repayment records, so the backup was refused.",
  "refusal.trashCorrupt":
    "This Trash item has a corrupt snapshot and cannot be restored.",
  "refusal.trashUnsupported":
    "This Trash item uses an unsupported snapshot format.",
  "refusal.trashIncomplete":
    "This Trash item is incomplete and cannot be restored.",
  "refusal.trashConflictCorrupt":
    "This Trash item has a corrupt conflict marker and cannot be restored.",
  "refusal.trashMismatch": "This Trash item does not match its saved snapshot.",
  "refusal.trashNoId": "A restore number could not be allocated. Try again.",
  "refusal.trashCollectionGone":
    "The note's collection no longer exists, so this item cannot be restored safely.",
  "refusal.trashJournalDate":
    "A journal entry already exists for that date. Remove or move it before restoring this item.",
  "refusal.trashPhotoGone":
    "A photo used by this item is missing, so it cannot be restored safely.",
  "refusal.trashPhotoFileGone":
    "A photo file used by this item is missing, so it cannot be restored safely.",
  "refusal.trashRelatedGone":
    "A related item is neither live nor in Trash, so this item cannot be restored safely.",
  "refusal.trashChildMap":
    "A part of this item could not be matched, so it cannot be restored safely.",
  "refusal.trashParentGone":
    "A wallet, category or other record this item needs is gone, so it cannot be restored safely.",
  "refusal.trashDuplicate":
    "Another record already uses this item's name or key, so it cannot be restored until that record is changed or removed.",
  "refusal.draftSettled":
    "This draft has already been settled, so it can no longer be changed.",
  "refusal.expenseCategoryInUseOne":
    "This expense category has 1 entry in it. Rename it instead, or delete that entry first.",
  "refusal.expenseCategoryInUse":
    "This expense category has {count} entries in it. Rename it instead, or delete those entries first.",
  "refusal.incomeCategoryInUseOne":
    "This income category has 1 entry in it. Rename it instead, or delete that entry first.",
  "refusal.incomeCategoryInUse":
    "This income category has {count} entries in it. Rename it instead, or delete those entries first.",
  "refusal.backupTrashRow":
    "This backup has a Trash row that is not valid, so nothing was imported. Nothing in your library changed.",
  "refusal.backupTrashSnapshot":
    "A Trash item in this backup is incomplete, so nothing was imported. Nothing in your library changed.",
  "refusal.backupTrashForeign":
    "A Trash item in this backup carries data that does not belong to it, so nothing was imported. Nothing in your library changed.",
  "refusal.backupTrashPhoto":
    "A Trash item in this backup points at a photo the backup does not contain, so nothing was imported. Nothing in your library changed.",
  "refusal.backupTrashLink":
    "A Trash item in this backup has a relationship that is not valid, so nothing was imported. Nothing in your library changed.",
  "refusal.backupTrashInbox":
    "A Trash item in this backup points at an inbox item the backup does not contain, so nothing was imported. Nothing in your library changed.",
  "refusal.backupTooManyRows":
    "This library holds {count} rows, more than the {limit} one backup can hold. Delete some records and export again; no backup file was written.",
  "refusal.backupTooManyPhotos":
    "This library holds {count} photos, more than the {limit} one backup can hold. Delete some photos and export again; no backup file was written.",
  "refusal.backupPhotoTooLarge":
    "One photo in this library is {size} MiB, over the {limit} MiB a single backup photo may be. Delete or replace that photo and export again; no backup file was written.",
  "refusal.backupPhotosTooBig":
    "This library holds about {size} MiB of photos, more than the {limit} MiB one backup can hold. Delete some photos and export again; no backup file was written.",
  "refusal.backupExpandedTooBig":
    "This library would expand to {size} bytes of records and photos, more than the {limit} one restore can load. Delete some records and export again; no backup file was written.",
  "refusal.backupArchiveTooBig":
    "This library's backup file would be {size} bytes, more than the {limit} one backup may be. Remove the largest photos or some records and export again; no backup file was written.",
  "refusal.backupVersionNewer":
    "This backup was made by a newer version ({version}). Update the app, then import it.",
  "refusal.backupVersionUnsupported":
    "This backup is version {version}, and this app reads only version {supported}.",
  "refusal.backupNotOurs":
    "This file is not a Purple Memo backup, so nothing was imported. Nothing in your library changed.",
  "refusal.backupNotJson":
    "This backup's backup.json is not valid JSON, so nothing was imported. Nothing in your library changed.",
  "refusal.backupCorrupt":
    "This backup file is damaged, so nothing was imported. Nothing in your library changed.",
  "refusal.backupCorruptTable":
    "This backup is damaged around the {table} table, so nothing was imported. Nothing in your library changed.",
  "refusal.backupTooManyEntries":
    "This backup holds more than {limit} files, more than one import accepts, so nothing was imported.",
  "refusal.backupEntrySize":
    "This backup holds a file of an impossible size, so nothing was imported.",
  "refusal.backupCents":
    "This backup has a money value in {table} that is not a whole number of cents, so nothing was imported. Nothing in your library changed.",
  "refusal.backupWater":
    "This backup has a water amount that is not a whole number of millilitres up to {limit}, so nothing was imported. Nothing in your library changed.",
  "refusal.backupVaultVerifier":
    "This backup's vault password record is not valid, so nothing was imported. Nothing in your library changed.",
  "refusal.backupLinkRow":
    "This backup has a relationship that is not valid, so nothing was imported. Nothing in your library changed.",
  "refusal.backupInvalidTableName":
    "This backup has an invalid table name, so nothing was imported. Nothing in your library changed.",
  "refusal.backupInvalidColumnName":
    "This backup has an invalid column name, so nothing was imported. Nothing in your library changed.",
  "refusal.backupMissingPhotoFile":
    "This backup does not contain the file for one of its photos, so nothing was imported. Nothing in your library changed.",
  "refusal.backupReferential":
    "This backup refers to rows it does not contain, so it cannot be imported safely. Nothing in your library changed.",
  "refusal.backupPasswordRequired":
    "This backup is password-protected. Enter its password to import it.",
  "refusal.backupEncryptedTooBig":
    "This backup file is larger than the {limit} bytes one import accepts.",
  "refusal.backupTooManyPhotosInFile":
    "This backup holds more than {limit} photos, more than one import accepts, so nothing was imported.",
  "refusal.backupPhotoTooBigInFile":
    "A photo in this backup is larger than the {limit} bytes one import accepts, so nothing was imported.",
  "refusal.backupArchiveTooBigInFile":
    "This backup file is larger than the {limit} bytes one import accepts.",
  "refusal.backupTooManyRowsInFile":
    "This backup holds more than {limit} rows, more than one import accepts, so nothing was imported.",
  "refusal.backupExpandedInFile":
    "This backup expands to more than {limit} bytes, more than one import accepts, so nothing was imported.",
  "refusal.backupIncomplete":
    "This backup is missing {count} of its {total} tables, but a backup this app writes always contains every table. Importing it would empty the tables it leaves out, so nothing was imported.",
  "refusal.sleepRange": "Sleep must be a number of hours from 0 to {max}.",
  "refusal.weightRange":
    "A weight must be a number of kilograms greater than 0 and at most {max}.",
  "refusal.endBeforeStart": "The end date must be on or after the start date.",
  "refusal.vaultCorrupt":
    "The stored Vault data is corrupt and cannot be decrypted.",
  "refusal.vaultVerifierCorrupt":
    "The stored Vault password record is corrupt, so the Vault cannot be unlocked.",
  "refusal.vaultItemSalt":
    "This Vault item is missing its encryption data and cannot be opened.",
  "refusal.vaultAlreadySetUp": "The Vault password is already set up.",
  "refusal.vaultItemGone": "That Vault item no longer exists.",
  "refusal.vaultPairedChangePassword":
    "Change the Vault password on the computer. This phone uses the computer's Vault password while paired.",
  "refusal.photoInTrash":
    "This photo is held by an item in Trash. Restore or permanently delete that item first.",
  "refusal.channelNotOwned":
    "That channel does not belong to contact {contactId}.",
  "refusal.contactGone": "That contact no longer exists.",
} as const;

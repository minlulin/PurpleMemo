export const enExports = {
  // Exports — the readable-copy page and the archive's README.txt and
  // EXPORT-FIELDS.md. Schema names, column names and paths stay literal; the
  // prose around them comes from the same keys the page shows.
  "exports.title": "Exports",
  "exports.subtitle":
    "Human-readable Markdown, CSV and vCard in one ZIP archive",
  "exports.chooseOne": "Choose at least one group to export.",
  "exports.saveTitle": "Save Purple Memo readable export",
  "exports.zipFilter": "ZIP archive",
  "exports.saved":
    "Readable export saved to {path} - {files} files ({notes} notes, {journal} journal entries, {finance} finance rows, {tasks} tasks, {contacts} contacts).",
  "exports.building": "Building archive…",
  "exports.export": "Export readable ZIP",
  "exports.whatToExport": "What to export",
  "exports.readableCopy":
    "This is a readable copy, not a restorable backup. Photo files, Vault ciphertext, settings and Trash are never included.",
  "exports.oneFile":
    "One UTF-8 ZIP file. CSV uses RFC 4180 quoting and CRLF; Markdown and vCard text keep their Unicode.",
  "exports.fieldMapping": "Field mapping",
  "exports.sameTable":
    "The same table is written into every archive as EXPORT-FIELDS.md.",
  "exports.source": "Source",
  "exports.fields": "Fields",
  "exports.destination": "Destination",
  "exports.notes": "Notes",
  "exports.group.notesBlurb":
    "Markdown files with front matter, tags, collections and archive state",
  "exports.group.journalBlurb": "One Markdown file per day under journal/yyyy/",
  "exports.group.finance": "Finance CSV",
  "exports.group.financeBlurb": "Income, expenses, loans, jobs and payables",
  "exports.group.tasks": "Tasks CSV",
  "exports.group.tasksBlurb":
    "Actionable to-dos, due dates and repeat schedules",
  "exports.group.contactsBlurb": "vCard 4.0 and CSV address book",

  // The archive's own documents. They follow the interface language, while the
  // schema names, column names and paths inside them stay literal.
  "exports.archive.title": "Purple Memo readable export - field mapping",
  "exports.archive.intro":
    "Every stored table is either mapped below or named as deliberately excluded.",
  "exports.readme.title": "Purple Memo readable export",
  "exports.readme.generated": "Generated: {date}",
  "exports.readme.contents": "Contents:",
  "exports.readme.notes": "notes/ - Markdown notes with YAML front matter",
  "exports.readme.journal": "journal/ - Markdown journal entries",
  "exports.readme.finance":
    "finance/ - income, expenses, loans, jobs, payables CSV",
  "exports.readme.tasks": "tasks.csv - tasks & repeating schedules CSV",
  "exports.readme.contacts":
    "contacts.vcf + contacts.csv - vCard 4.0 and CSV address book",
  "exports.readme.fields":
    "EXPORT-FIELDS.md - field-by-field inclusion mapping",
  "exports.readme.encoding":
    "Text is UTF-8. CSV files use RFC 4180 quoting with CRLF line endings.",
  "exports.readme.formula":
    "A CSV text value that starts with =, +, -, @, tab or carriage return is prefixed with an apostrophe so spreadsheets treat it as text, never a formula.",
  "exports.readme.money":
    "Money appears twice: amount_cents is the stored integer, amount is decimal major units with a dot separator. Dates are ISO yyyy-mm-dd.",
  "exports.readme.excluded":
    "Photo bytes, Vault ciphertext, settings and Trash are not in this export. Use a backup archive when you need a complete, restorable copy.",

  // The Notes column of the field-mapping table, one key per prose cell.
  "exports.mapping.collections":
    "The collection name is written as text; collections with no notes export no file.",
  "exports.mapping.notes":
    "Every row in the table, archived rows included. Tags are an array. Trash rows are excluded.",
  "exports.mapping.photoRefs":
    "Reference paths only. Photo bytes are not part of a readable export; they are only in a backup archive.",
  "exports.mapping.journal": "Every row; one file per calendar day.",
  "exports.mapping.amountDecimal":
    "amount is decimal major units; amount_cents is the stored integer.",
  "exports.mapping.loans":
    "state is derived at export time from repaid_cents, amount_cents and due_date.",
  "exports.mapping.jobs":
    "shop is the shop name, or empty when the job has none. Remaining never goes below zero.",
  "exports.mapping.payables":
    "Paid and unpaid rows are both exported; paid stays the stored 0/1 flag.",
  "exports.mapping.tasks":
    "Open and completed tasks are both exported; columns match the Tasks CSV importer.",
  "exports.mapping.contacts":
    "vCard 4.0 cards plus a semicolon-joined CSV matching the Contacts CSV importer; channels keep primary order.",
  "exports.mapping.referenceTables":
    "Reference tables are not separate files; a renamed row exports under its current name.",
  "exports.mapping.trash":
    "Deliberately excluded from readable exports. Trash stays recoverable in the app and is included in backup archives.",
  "exports.mapping.vault":
    "Deliberately excluded. Vault contents are ciphertext and are covered by backup archives instead.",
  "exports.mapping.notIncluded":
    "Not part of the readable export set; they remain available through backup archives.",
  "exports.mapping.settings":
    "Never exported: theme, PIN, security question and notification preferences are local app state.",
} as const;

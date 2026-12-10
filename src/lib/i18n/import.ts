export const enImport = {
  "import.chooseFile": "Choose CSV file",
  "import.chooseAnother": "Choose another file",
  "import.fileHint":
    "CSV files only. Nothing is written until you confirm the preview.",
  "import.downloadTemplate": "Download template CSV",
  "import.savingTemplate": "Saving…",
  "import.saveTemplateTitle": "Save CSV template",
  "import.csvFilter": "CSV file",
  "import.templateSaved": "Template CSV saved to {path}.",
  "import.previewCapped":
    "Showing the first {shown} of {total} rows in the preview — all {total} valid rows will be imported.",
  "import.yes": "Yes",
  "import.no": "No",
  "import.reading": "Reading…",
  "import.rowsToImportAria": "Rows to import",
  "import.errorsTitle": "Rows that will be skipped",
  "import.errorsAria": "Row errors",
  "import.rowError": "Row {row}: {reason}",
  "import.nothing":
    "No rows can be imported — fix the errors and choose the file again.",
  "import.import": "Import",
  "import.importing": "Importing…",
  "import.resultTitle": "Import complete",
  "import.done": "Done",
  "import.error.tooLarge":
    "CSV file is larger than the {limit} MiB limit — import rejected.",
  "import.error.tooLargeFile":
    "File is larger than the {limit} MiB limit — import rejected.",
  "import.chooseContactFile": "Choose CSV or vCard file",
  "import.error.tooManyRows":
    "CSV has more than {rows} rows — import rejected.",
  "import.error.missingColumn":
    "CSV is missing the required column {columns} — import rejected.",
  "import.error.missingColumns":
    "CSV is missing the required columns {columns} — import rejected.",
  "import.reason.titleRequired": "Title is required.",
  "import.reason.dueDate":
    "Due date must be a valid YYYY-MM-DD date (or empty).",
  "import.reason.done": "Done must be true, false, yes, no, 1 or 0 (or empty).",
  "import.reason.repeat":
    "Repeat must be none, daily, weekly or monthly (or empty).",
  "import.reason.nameRequired": "Name is required.",
  "import.reason.birthday":
    "Birthday must be a valid YYYY-MM-DD or MM-DD date (or empty).",
  "import.reason.photoTooLarge":
    "The photo on this card is larger than 2 MiB and was not imported.",
} as const;

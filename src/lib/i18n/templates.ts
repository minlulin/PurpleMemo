export const enTemplates = {
  // Journal & note prompts. The three prompt seeds per kind are the text the
  // picker writes INTO the editor, so they are translated like any other
  // reading text: a Burmese journal must start from a Burmese line.
  "templates.pickJournal": "Prompts",
  "templates.pickNote": "Prompts",
  "templates.pickHint":
    "A prompt only starts the text — edit it, or delete what it writes.",
  "templates.settingsHeading": "Journal & note prompts",
  "templates.settingsHint":
    "These start a journal entry or a note. Removing every prompt of one kind leaves none to pick — the built-in set does not come back on its own.",
  "templates.addPlaceholder": "A new prompt…",
  "templates.add": "Add prompt",
  "templates.remove": "Remove prompt",
  "templates.removeWhat": "the prompt “{prompt}”",
  "templates.empty": "No prompts of this kind — add one above.",
  "templates.invalid": "A prompt needs text and at most 120 characters.",
  "templates.duplicate": "That prompt is already on the list.",
  "templates.full": "A list holds at most {max} prompts.",
  "templates.saved": "Saved.",
  "templates.journal.learned": "Today I learned…",
  "templates.journal.goodThings": "Three good things about today…",
  "templates.journal.tomorrow": "Tomorrow's top task is…",
  "templates.note.idea": "Idea: …",
  "templates.note.decision": "What I decided, and why…",
  "templates.note.reading": "From what I read…",
} as const;

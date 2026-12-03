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

export const myTemplates: Record<keyof typeof enTemplates, string> = {
  "templates.pickJournal": "အစပျိုးစာများ",
  "templates.pickNote": "အစပျိုးစာများ",
  "templates.pickHint":
    "အစပျိုးစာသည် စာသားကို စတင်ပေးရုံသာ — ပြင်ပါ၊ သို့မဟုတ် ၎င်းရေးလိုက်သည်ကို ဖျက်ပါ။",
  "templates.settingsHeading": "ဒိုင်ယာရီနှင့် မှတ်စု အစပျိုးစာများ",
  "templates.settingsHint":
    "ဤစာများသည် ဒိုင်ယာရီတစ်ခု သို့မဟုတ် မှတ်စုတစ်ခုကို စတင်ပေးသည်။ အမျိုးအစားတစ်ခု၏ အစပျိုးစာအားလုံးကို ဖျက်ပါက ရွေးရန် မကျန်တော့ပါ — မူလအစုသည် အလိုအလျောက် ပြန်မလာပါ။",
  "templates.addPlaceholder": "အစပျိုးစာ အသစ်…",
  "templates.add": "အစပျိုးစာ ထည့်မည်",
  "templates.remove": "အစပျိုးစာ ဖျက်မည်",
  "templates.removeWhat": "အစပျိုးစာ “{prompt}”",
  "templates.empty": "ဤအမျိုးအစား၏ အစပျိုးစာ မရှိပါ — အပေါ်တွင် တစ်ခု ထည့်ပါ။",
  "templates.invalid": "အစပျိုးစာတွင် စာသား ရှိရမည်၊ စာလုံး 120 ထက် မကျော်ရပါ။",
  "templates.duplicate": "ထို အစပျိုးစာသည် စာရင်းတွင် ရှိပြီးဖြစ်သည်။",
  "templates.full": "စာရင်းတစ်ခုတွင် အစပျိုးစာ အများဆုံး {max} ခု ရှိနိုင်သည်။",
  "templates.saved": "သိမ်းပြီးပါပြီ။",
  "templates.journal.learned": "ယနေ့ ကျွန်ုပ် သိလိုက်ရသည်မှာ…",
  "templates.journal.goodThings": "ယနေ့၏ ကောင်းသော အချက် သုံးခု…",
  "templates.journal.tomorrow": "မနက်ဖြန်၏ အဓိက လုပ်ငန်းမှာ…",
  "templates.note.idea": "အကြံဉာဏ် — …",
  "templates.note.decision": "ကျွန်ုပ် ဆုံးဖြတ်လိုက်သည်နှင့် အကြောင်းရင်း…",
  "templates.note.reading": "ဖတ်လိုက်ရာမှ ရသည်မှာ…",
};

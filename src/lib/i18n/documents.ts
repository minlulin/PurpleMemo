export const enDocuments = {
  // Documents — the page photos attached to a note (Batch 6). Plain words only:
  // no "OCR", no "engine", no "Tesseract". What the app can do is described,
  // and what it cannot do is said plainly rather than hidden.
  "doc.pages": "Pages",
  "doc.pagesHint":
    "Add photos of the paper pages of this note. They are kept in order, they count against the same photo space as the rest of your gallery, and they are not straightened, cropped or read as a PDF. The words on them are read on this computer only, so a search finds a word that appears nowhere but on the page; nothing is uploaded. Reading needs a text reader installed; until then the photos are simply stored.",
  "doc.noPages": "No pages yet — add photos of the paper pages.",
  "doc.pageCount": "{count} pages",
  "doc.addPages": "Add pages",
  "doc.addingPages": "Adding…",
  "doc.budget": "{used} of {limit} used for photos and pages",
  "doc.budgetFull":
    "The photo library has reached {limit}. Free some photos before adding more pages.",
  "doc.noReader":
    "Reading text from photos needs a text reader installed on this computer. Your photos are stored and unaffected.",
  "doc.readPages": "Read page text",
  "doc.reading": "Reading…",
  "doc.pagesRead": "Text read from {pages} pages",
  "doc.blankPages": "{count} pages had no words",
  "doc.noTextYet": "No text has been read from this note's pages yet.",
  "doc.showText": "Show the text",
  "doc.hideText": "Hide the text",
  "doc.readFailed": "The text reader stopped — {detail}",
};

/**
 * Burmese. The wording follows the app's own register: "text reader" is
 * rendered as a thing you install, and the promise about this computer only is
 * kept word for word.
 */
export const myDocuments: Record<keyof typeof enDocuments, string> = {
  "doc.pages": "စာမျက်နှာများ",
  "doc.pagesHint":
    "ဤမှတ်စု၏ စာရွက်မျက်နှာများကို ဓာတ်ပုံရိုက်၍ ထည့်ပါ။ ရိုက်သည့်အစီအစဉ်အတိုင်း သိမ်းထားပြီး ဓာတ်ပုံပြခန်းနှင့် တူညီသော နေရာကို သုံးပါသည်။ ဖြောင့်မတ်ခြင်း၊ ဖြတ်တောက်ခြင်း မပြုလုပ်ပါ၊ PDF ကိုလည်း မဖတ်ပါ။ စာမျက်နှာပေါ်ရှိ စာသားများကို ဤကွန်ပျူတာပေါ်တွင်သာ ဖတ်ယူသဖြင့် စာမျက်နှာပေါ်တွင်သာ ပါသော စကားလုံးကို ရှာဖွေမှုက ရှာတွေ့နိုင်ပါသည်။ မည်သည့်အရာကိုမျှ အင်တာနက်သို့ မပို့ပါ။ ဖတ်ရန် စာဖတ်ကိရိယာ ထည့်သွင်းထားရန် လိုအပ်ပါသည်။",
  "doc.noPages": "စာမျက်နှာ မရှိသေးပါ — စာရွက်၏ ဓာတ်ပုံများ ထည့်ပါ။",
  "doc.pageCount": "စာမျက်နှာ {count} ခု",
  "doc.addPages": "စာမျက်နှာ ထည့်မည်",
  "doc.addingPages": "ထည့်နေသည်…",
  "doc.budget": "ဓာတ်ပုံနှင့် စာမျက်နှာများအတွက် {limit} အနက် {used} သုံးပြီး",
  "doc.budgetFull":
    "ဓာတ်ပုံသိမ်းနေရာ {limit} ပြည့်သွားပါပြီ။ စာမျက်နှာ ထပ်မထည့်မီ ဓာတ်ပုံအချို့ကို ဖယ်ပါ။",
  "doc.noReader":
    "ဓာတ်ပုံများမှ စာသားဖတ်ရန် ဤကွန်ပျူတာတွင် စာဖတ်ကိရိယာ ထည့်သွင်းထားရန် လိုအပ်ပါသည်။ သင့်ဓာတ်ပုံများကို သိမ်းထားဆဲဖြစ်ပြီး မထိခိုက်ပါ။",
  "doc.readPages": "စာမျက်နှာ စာသား ဖတ်မည်",
  "doc.reading": "ဖတ်နေသည်…",
  "doc.pagesRead": "စာမျက်နှာ {pages} ခုမှ စာသား ဖတ်ယူပြီး",
  "doc.blankPages": "စကားလုံး မပါသော စာမျက်နှာ {count} ခု",
  "doc.noTextYet": "ဤမှတ်စု၏ စာမျက်နှာများမှ စာသား မဖတ်ရသေးပါ။",
  "doc.showText": "စာသားကို ပြမည်",
  "doc.hideText": "စာသားကို ဖျောက်မည်",
  "doc.readFailed": "စာဖတ်ကိရိယာ ရပ်သွားပါသည် — {detail}",
};

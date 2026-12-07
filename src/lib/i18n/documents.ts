export const enDocuments = {
  // Documents — the page photos attached to a note (Batch 6). Plain words only:
  // no "OCR", no "engine", no "Tesseract". What the app can do is described,
  // and what it cannot do is said plainly rather than hidden.
  "doc.pageText": "Page text",
  "doc.pageTextHint":
    "Words read from this note's page photos stay on this computer, so a search finds a word that only appears on the page. Nothing is uploaded. Reading the pages needs a text reader installed on the computer; until then your photos are simply stored.",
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
  "doc.pageText": "စာမျက်နှာ စာသား",
  "doc.pageTextHint":
    "ဤမှတ်စု၏ ဓာတ်ပုံ စာမျက်နှာများမှ ဖတ်ယူသော စာသားများကို ဤကွန်ပျူတာပေါ်တွင်သာ သိမ်းထားပါသည်။ ထို့ကြောင့် စာမျက်နှာပေါ်တွင်သာ ပါသော စကားလုံးကို ရှာဖွေမှုက ရှာတွေ့နိုင်ပါသည်။ မည်သည့်အရာကိုမျှ အင်တာနက်သို့ မပို့ပါ။ စာမျက်နှာများကို ဖတ်ရန် ကွန်ပျူတာတွင် စာဖတ်ကိရိယာ ထည့်သွင်းထားရန် လိုအပ်ပါသည်။",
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

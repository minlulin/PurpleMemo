import type { enInbox } from "./inbox.ts";

export const myInbox: Record<keyof typeof enInbox, string> = {
  "inbox.title": "ဝင်စာ",
  "inbox.subtitle":
    "စဉ်းစားမိသည့် အခိုက်အတန့်တွင် ချရေးပါ။ ၎င်းသည် ဘာဖြစ်လာမည်ကို နောက်မှ ဆုံးဖြတ်ပါ။",
  "inbox.newMemo": "မှတ်စုအသစ်",
  "inbox.placeholder":
    "ရိုက်ထည့်ပါ။ Enter ဖြင့် ဖမ်းယူပြီး Shift+Enter ဖြင့် လိုင်းအသစ် စတင်ပါ။",
  "inbox.capture": "ဖမ်းယူမည်",
  "inbox.capturing": "ဖမ်းယူနေသည်…",
  "inbox.empty":
    "စောင့်နေသည့်အရာ မရှိပါ။ အပေါ်တွင် ချရေးပါ၊ သို့မဟုတ် မည်သည့်နေရာမှမဆို Ctrl+Shift+M ကို နှိပ်ပါ။",
  "inbox.capturedAt": "{date} တွင် ဖမ်းယူသည်",
  "inbox.archive": "စုစည်းသိမ်းမည်",
  "inbox.archiving": "စုစည်းသိမ်းနေသည်…",
  "inbox.converting": "ပြောင်းလဲနေသည်…",
  "inbox.convertGone": "အဆိုပါ ဖမ်းယူမှု မရှိတော့ပါ။",
  "inbox.convertArchived":
    "အဆိုပါ ဖမ်းယူမှုကို စုစည်းသိမ်းထားပြီးဖြစ်သောကြောင့် ပြောင်းလဲ၍ မရပါ။",
  "inbox.convertFailed":
    "ဖမ်းယူမှုကို ပြောင်းလဲခြင်း မပြုနိုင်ခဲ့ပါ။ ဘာမျှ မရေးသိမ်းထားပါ။ ထပ်မံကြိုးစားပါ။",
  "inbox.convertExpenseForm":
    "အသုံးစရိတ်အတွက် ပမာဏ၊ အမျိုးအစားနှင့် ပိုက်ဆံအိတ် လိုအပ်သည်။ ဦးစွာ ရွေးပါ။",
  "inbox.expenseTitle": "ဤဖမ်းယူမှုကို အသုံးစရိတ်အဖြစ် ပြောင်းမည်",
  "capture.shared": "သင့်ဝင်စာ စာရင်းထဲ သိမ်းထားပြီးပါပြီ။",
  "capture.shareTruncated":
    "မျှဝေထားသော စာသား ရှည်လွန်းသဖြင့် ဤဖမ်းယူမှုတွင် ၎င်း၏ အစပိုင်းကိုသာ သိမ်းထားပါသည်။",
  "inbox.saveExpense": "အသုံးစရိတ် သိမ်းမည်",
  "inbox.convertedToast": "{target} #{id} သို့ ပြောင်းလဲပြီးပါပြီ။",
  "inbox.earlier": "ယခင်က",
  "inbox.earlierBadge": "ပြောင်းလဲပြီး စုစည်းထားသည်",
  "inbox.earlierNote":
    "ပြောင်းလဲထားသော ဖမ်းယူမှုသည် မည်သည့် မှတ်စု၊ လုပ်ငန်း သို့မဟုတ် ဒိုင်ယာရီထည့်သွင်းမှု ဖြစ်သွားသည်ကို မှတ်တမ်းတင်ထားသည်။ ထို မှတ်တမ်းသည် ပစ်မှတ်ကို နောက်ပိုင်း ဖျက်လိုက်သော်လည်း ကျန်ရှိနေပြီး ထပ်မံပြောင်းလဲခြင်း မရှိပါ။",
  "inbox.show": "ပြမည်",
  "inbox.hide": "ဖျောက်မည်",
  "inbox.nothingEarlier": "ပြောင်းလဲထားသည် သို့မဟုတ် စုစည်းထားသည် မရှိသေးပါ။",
  "inbox.convertedTo": "{target} #{id} သို့ ပြောင်းလဲထားသည်",
  "inbox.convertedGone": "{target} #{id} သို့ ပြောင်းလဲထားသည်၊ သို့သော် ၎င်းမရှိတော့ပါ",
  "inbox.convertedOnly": "ပြောင်းလဲထားသည်",
  "inbox.archivedAt": "{date} တွင် စုစည်းသိမ်းထားသည်",
  "inbox.target.note": "မှတ်စု",
  "inbox.target.task": "လုပ်ငန်း",
  "inbox.target.journal": "ဒိုင်ယာရီ",
  "inbox.makeNote": "မှတ်စုတစ်ခု ပြုလုပ်မည်",
  "inbox.makeTask": "လုပ်ငန်းတစ်ခု ပြုလုပ်မည်",
  "inbox.addToJournal": "ယနေ့ ဒိုင်ယာရီသို့ ထည့်မည်",
  "inbox.makeExpense": "အသုံးစရိတ် ပြုလုပ်မည်",
  "inbox.target.expense": "အသုံးစရိတ်",
  "inbox.what.capture": "ဖမ်းယူမှု",
  "inbox.what.convertedCapture": "ပြောင်းလဲထားသော ဖမ်းယူမှု",
  "inbox.what.archivedCapture": "စုစည်းထားသော ဖမ်းယူမှု",
};

import type { enLock } from "./lock.ts";

export const myLock: Record<keyof typeof enLock, string> = {
  "lock.setup.title": "Purple Memo မှ ကြိုဆိုပါသည်",
  "lock.setup.intro":
    "သင့်လုပ်ငန်းခွင်ကို ကာကွယ်ရန် စက်တွင်းသုံး PIN တစ်ခု သတ်မှတ်ပါ။ PIN သည် မဖြစ်မနေ လိုအပ်ပြီး အွန်လိုင်းမှ ပြန်လည်ရယူနိုင်မည် မဟုတ်ပါ။ အောက်ပါ လုံခြုံရေးမေးခွန်းသည် PIN မေ့သွားပါက ပြန်ဝင်ရန် တစ်ခုတည်းသော နည်းလမ်းဖြစ်ပြီး ထိုအဖြေကို သိသူမည်သူမဆို ၎င်းဖြင့် PIN အသစ် သတ်မှတ်နိုင်သည် — ထို့ကြောင့် သင့်တစ်ဦးတည်း သိသောအရာကို ရွေးချယ်ပါ။",
  "lock.setup.appearance": "ဘာသာစကားနှင့် အရောင် အရင် ရွေးပါ။",
  "lock.setup.continue": "ဆက်သွားမည်",
  "lock.setup.choosePin": "PIN ရွေးချယ်ပါ",
  "lock.setup.pinNote": "အနည်းဆုံး စာလုံး {count} လုံး လိုအပ်သည်။ PIN ကိုယ်တိုင်ကို သိမ်းမထားပါ။",
  "lock.setup.pinLabel": "PIN (အနည်းဆုံး စာလုံး {count} လုံး)",
  "lock.setup.confirmPin": "PIN အတည်ပြုပါ",
  "lock.setup.recoveryTitle": "ပြန်လည်ရယူရန် မေးခွန်း သတ်မှတ်ပါ",
  "lock.setup.recoveryNote":
    "PIN မေ့သွားပါက ပြန်ဝင်ရန် တစ်ခုတည်းသော နည်းလမ်း။ သင့်တစ်ဦးတည်း သိသောအရာကို ဖြေပါ။",
  "lock.setup.question": "လုံခြုံရေးမေးခွန်း",
  "lock.setup.questionPlaceholder": "ဥပမာ − ကျွန်ုပ် ကြီးပြင်းခဲ့သော လမ်းအမည်ကား အဘယ်နည်း။",
  "lock.setup.answer": "လုံခြုံရေးအဖြေ",
  "lock.setup.answerPlaceholder": "မှတ်မိလွယ်သော အဖြေ",
  "lock.setup.submit": "PIN သတ်မှတ်ပြီး ဆက်လုပ်မည်",
  "lock.setup.busy": "ပြင်ဆင်နေသည်…",
  "lock.error.pinShort": "PIN သည် အနည်းဆုံး စာလုံး {count} လုံး ရှိရမည်။",
  "lock.error.pinMismatch": "PIN နှစ်ခု မတူညီပါ။",
  "lock.error.questionRequired":
    "လုံခြုံရေးမေးခွန်း လိုအပ်သည် — ၎င်းသည် သင့်အတွက် တစ်ခုတည်းသော ပြန်လည်ရယူရေး နည်းလမ်းဖြစ်သည်။",
  "lock.error.answerRequired": "လုံခြုံရေးအဖြေ လိုအပ်သည်။",

  "lock.title": "Purple Memo ကို သော့ခတ်ထားသည်",
  "lock.intro": "ကုဒ်ဝှက်ထားသော မှတ်စုစာအုပ်နှင့် ဘဏ္ဍာရေးစာရင်းကို ဖွင့်ရန် PIN ထည့်ပါ။",
  "lock.pinLabel": "PIN",
  "lock.pinPlaceholder": "PIN ထည့်ပါ…",
  "lock.unlock": "ဖွင့်မည်",
  "lock.forgot": "PIN မေ့နေပါသလား။",
  "lock.error.noAnswer":
    "ဤတပ်ဆင်မှုအတွက် လုံခြုံရေးအဖြေ မသိမ်းဆည်းထားပါ — PIN ကို ပြန်လည်သတ်မှတ်၍ မရပါ။",
  "lock.error.wrongPin": "PIN မှားနေသည်။",
  "lock.error.wrongAnswer": "အဖြေ မှားနေသည်။",
  "lock.error.tooMany":
    "မှားယွင်းစွာ ကြိုးစားမှု များလွန်းသည် — ထပ်မံကြိုးစားမီ စက္ကန့် {seconds} စောင့်ပါ။",
  "lock.biometric.promptTitle": "Purple Memo ကို ဖွင့်ရန်",
  "lock.biometric.usePin": "PIN သုံးမည်",
  "lock.biometric.useFingerprint": "လက်ဗွေ ဖြင့် ဖွင့်မည်",
  "lock.biometric.lockout": "ကြိုးစားမှု များလွန်းသည်။ သင့် PIN ကို သုံးပါ။",
  "lock.biometric.failed": "လက်ဗွေ ဖြင့် ဖွင့်၍ မရပါ။ သင့် PIN ကို သုံးပါ။",
  "lock.reset.title": "PIN ပြန်လည်သတ်မှတ်ပါ",
  "lock.reset.intro":
    "PIN အသစ် သတ်မှတ်ရန် သင့်လုံခြုံရေးမေးခွန်းကို ဖြေပါ။ PIN ပြန်လည်ရယူရန် အခြားနည်းလမ်း မရှိပါ။",
  "lock.reset.warning":
    "ဤလုပ်ဆောင်ချက်သည် သင့် PIN ကို အစားထိုးပါမည်။ သင့်လုံခြုံရေးအဖြေကို သိသူမည်သူမဆို ထိုသို့ပြုလုပ်ပြီး သင့်ကို ပိတ်ဆို့နိုင်သည် — PIN ကို အလွတ်ရသေးပါက နောက်သို့ပြန်ပြီး ဆက်တင်များရှိ PIN ပြောင်းလဲခြင်းကို အသုံးပြုပါ။",
  "lock.reset.answer": "အဖြေ",
  "lock.reset.answerPlaceholder": "သင့်လုံခြုံရေးအဖြေ",
  "lock.reset.newPin": "PIN အသစ်",
  "lock.reset.confirmPin": "PIN အသစ် အတည်ပြုပါ",
  "lock.reset.ack":
    "ဤလုပ်ဆောင်ချက်သည် ကျွန်ုပ်၏ PIN ကို အစားထိုးကြောင်း၊ လက်ရှိ PIN မသိဘဲ PIN သတ်မှတ်ရန် ဤနည်းလမ်းသာ ရှိကြောင်း နားလည်ပါသည်။",
  "lock.reset.submit": "PIN အသစ် သတ်မှတ်မည်",
  "lock.reset.noAnswer":
    "ဤတပ်ဆင်မှုအတွက် ပြန်လည်ရယူရေးနည်းလမ်း မရနိုင်ပါ — သိမ်းဆည်းထားသော PIN သာ တစ်ခုတည်းသော ဝင်ပေါက်ဖြစ်သည်။",
  "lock.reset.shortPin": "PIN အသစ်သည် အနည်းဆုံး စာလုံး {count} လုံး ရှိရမည်။",
  "lock.reset.unacknowledged":
    "အသိအမှတ်ပြုချက်ကို အရင်စစ်ပါ — PIN အသစ်သည် အတူတူကို အစားထိုးပြီး ပြန်လည်ပြုပြင်၍ မရပါ။",
  "lock.language": "ဘာသာစကား",
  "lock.unreadable.title": "Purple Memo ကို သော့ခတ်ထားသည်",
  "lock.unreadable.corrupt": "သိမ်းဆည်းထားသော PIN ကို ဖတ်၍ မရပါ။",
  "lock.unreadable.malformed": "သိမ်းဆည်းထားသော PIN သည် ဤအက်ပ် အသုံးပြုနိုင်သော ပုံစံမဟုတ်ပါ။",
  "lock.unreadable.weakIterations":
    "သိမ်းဆည်းထားသော PIN ကို ဟောင်းနွမ်းသော သို့မဟုတ် အားနည်းသော ဆက်တင်ဖြင့် ပြုလုပ်ထားသဖြင့် ဤဗားရှင်းက အသုံးမပြုပါ။",
  "lock.unreadable.body":
    "{detail} PIN တစ်ခု သတ်မှတ်ပြီးသားဖြစ်သောကြောင့် ဤပြဿနာ မပြေလည်မချင်း စတင်ပြင်ဆင်ခြင်း မပွင့်နိုင်သလို ဖွင့်၍လည်း မရပါ။ ပြဿနာ မစမီက အရန်သိမ်းဆည်းမှုကို ပြန်လည်ရယူပြီး ထပ်စမ်းကြည့်ပါ။",
  "lock.unreadable.help":
    "နည်းပညာ အသေးစိတ် — သိမ်းဆည်းထားသော PIN မှတ်တမ်းသည် ပုံစံ သို့မဟုတ် ခွန်အား စစ်ဆေးမှုတွင် မအောင်မြင်ပါ။ ထပ်စမ်းကြည့်၍ မရပါက ယခင်က အရန်သိမ်းဆည်းမှုမှ ဆက်တင်များအတန်းကို ပြန်လည်ရယူပါ။",
  "lock.unreadable.retry": "ထပ်စမ်းကြည့်မည်",
};

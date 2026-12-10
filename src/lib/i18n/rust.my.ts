import type { enRust } from "./rust.ts";

export const myRust: Record<keyof typeof enRust, string> = {
  "rust.error.generic": "Purple Memo သည် ထိုလုပ်ဆောင်ချက်ကို အပြီးသတ်၍ မရပါ — {detail}",
  "rust.error.dbClosed": "ဒေတာဘေ့စ် ပိတ်ထားသည် — ပြန်အသုံးပြုရန် Purple Memo ကို ပြန်ဖွင့်ပါ။",
  "rust.error.rawBody":
    "ဓာတ်ပုံဒေတာသည် မမှန်ကန်သော ပုံစံဖြင့် ရောက်လာသည် — မည်သည့်အရာမျှ မသိမ်းရသေးပါ။",
  "rust.error.headerMissing":
    "တောင်းဆိုမှုတွင် {name} အချက်အလက် မပါဝင်ပါ — မည်သည့်အရာမျှ မသိမ်းရသေးပါ။",
  "rust.error.headerNotAscii":
    "တောင်းဆိုမှုရှိ {name} အချက်အလက်ကို ဖတ်၍ မရပါ — မည်သည့်အရာမျှ မသိမ်းရသေးပါ။",
  "rust.error.leaseNotNumber":
    "ဒေတာ အစားထိုးမှု စက်ရှင်ကို ဖော်ထုတ်၍ မရပါ — မည်သည့်အရာမျှ မသိမ်းရသေးပါ။",
  "rust.error.batchDuringTxn":
    "ကိုယ်တိုင် ဖွင့်ထားသော transaction ရှိနေစဉ် ဒေတာဘေ့စ် အစုလိုက် ရေးသားမှုကို မလုပ်နိုင်ပါ။",
  "rust.error.txnAlreadyOpen": "ကိုယ်တိုင် ဖွင့်ထားသော transaction တစ်ခု ရှိပြီးသား ဖြစ်သည်။",
  "rust.error.noTxnToCommit": "အတည်ပြုရန် ဖွင့်ထားသော transaction မရှိပါ။",
  "rust.error.noTxnToRollback": "ပြန်လှည့်ရန် ဖွင့်ထားသော transaction မရှိပါ။",
  "rust.error.photoTooLarge":
    "ဤဓာတ်ပုံသည် {size} MiB ရှိသည်။ Purple Memo သည် တစ်ပုံလျှင် {limit} MiB အထိသာ လက်ခံသည်။ ပိုကြီးသော ပုံပါသော အရန်သိမ်းဆည်းမှုကို ပြန်မရယူနိုင်မည် ဖြစ်သောကြောင့် ဖြစ်သည်။ ပုံကို ချုံ့ပါ သို့မဟုတ် အရွယ်အစား လျှော့ပြီး ထပ်ကြိုးစားပါ — မည်သည့်အရာမျှ မသိမ်းရသေးပါ။",
  "rust.error.photoExt": "ထိုပုံအမျိုးအစားကို Purple Memo မသိမ်းဆည်းပါ — {ext}",
  "rust.error.photoMonth": "ထိုဓာတ်ပုံ ရက်စွဲကို Purple Memo မရေးပါ — {value}",
  "rust.error.photoPath":
    "ထိုသည် Purple Memo ရေးခဲ့သော ဓာတ်ပုံလမ်းကြောင်း မဟုတ်ပါ — {path}",
  "rust.error.photoRead": "ဓာတ်ပုံကို ဖတ်၍ မရပါ — {detail}",
  "rust.error.photoThumbBatch":
    "တစ်ကြိမ်တည်း ဓာတ်ပုံငယ် အလွန်များစွာ တောင်းထားသည် — {count} ခု (ကန့်သတ်ချက် {limit} ခု)။",
  "rust.error.photoWrite": "ဓာတ်ပုံကို သိမ်း၍ မရပါ — {detail}",
  "rust.error.photoDelete": "ဓာတ်ပုံကို ဖျက်၍ မရပါ — {detail}",
  "rust.error.desktopOnly": "Purple Memo ၏ ဤအပိုင်းသည် ကွန်ပျူတာ အက်ပ်တွင်သာ ရှိသည်။",
  "rust.error.keyWrite": "ကုဒ်ဝှက်သော့ကို ထိုဖိုင်တွင် ရေး၍ မရပါ — {detail}",
  "rust.error.flushFailed": "အရန်မိတ္တူ မတင်မီ ဒေတာဘေ့စ်ကို flush လုပ်၍ မရပါ — {detail}",
  "rust.error.flushIncomplete":
    "အရန်မိတ္တူ မတင်မီ ဒေတာဘေ့စ် flush မပြီးစီးပါ ({checkpointed}/{logPages} စာမျက်နှာ)။ မိတ္တူသည် ခေတ်မမီ ဖြစ်မည်ဖြစ်သောကြောင့် မည်သည့်အရာမျှ မအစားထိုးမီ တင်သွင်းမှုကို ပယ်ဖျက်လိုက်သည်။ ဤအက်ပ်၏ ဒေတာဖိုလ်ဒါကို အသုံးပြုနေသော အခြားပရိုဂရမ်များကို ပိတ်ပြီး ထပ်ကြိုးစားပါ။",
  "rust.error.syncState": "ဤစက်၏ sync အခြေအနေကို ဖတ်၍ မရပါ — {detail}",
  "rust.error.schemaVersion": "ဒေတာဘေ့စ် ဗားရှင်းကို ဖတ်၍ မရပါ — {detail}",
  "rust.error.pairingHistory": "ဤစက်၏ တွဲချိတ်မှု မှတ်တမ်းကို ဖတ်၍ မရပါ — {detail}",
  "rust.error.rePairFlag": "ပြန်တွဲရန် အမှတ်အသားကို ဖတ်၍ မရပါ — {detail}",
  "rust.error.rePairRecord": "ပြန်တွဲရန် အမှတ်အသားကို မှတ်တမ်းတင်၍ မရပါ — {detail}",
  "rust.error.pairingIdentity": "ဤစက်၏ တွဲချိတ်သော့ကို အသုံးပြု၍ မရပါ — {detail}",
  "rust.error.offerIncomplete":
    "တွဲချိတ်ကုဒ်တွင် ဂဏန်းခြောက်လုံးနှင့် ၎င်း၏ သက်တမ်းကုန်ချိန် နှစ်ခုစလုံး လိုအပ်သည်။",
  "rust.error.notPinned":
    "ဤဖုန်းသည် ထိုကွန်ပျူတာကို တွဲချိတ်မထားပါ၊ သို့မဟုတ် တွဲချိတ်မှုကို ပယ်ဖျက်ထားသဖြင့် ရယူရန် မည်သည့်အရာမျှ မရှိပါ။",
  "rust.error.pinPredatesPairing":
    "ဤဖုန်းကို Purple Memo ဗားရှင်းအဟောင်းဖြင့် တွဲချိတ်ထားခဲ့သည်။ ဤတွဲချိတ်မှုကို မေ့ပစ်ပြီး ဖုန်းကို ပြန်တွဲပါ။",
  "rust.error.pairingIdUnusable":
    "ဤတွဲချိတ်မှု၏ မှတ်တမ်းကို အသုံးပြု၍ မရပါ။ ဖုန်းကို မေ့ပစ်ပြီး ပြန်တွဲပါ။",
  "rust.error.floorUnreadable":
    "ဤတွဲချိတ်မှု၏ မှတ်တမ်း ပျက်စီးနေသဖြင့် သင့်ဒေတာ လုံခြုံစေရန် sync ကို ခဏရပ်ထားသည်။ ဖုန်းကို မေ့ပစ်ပြီး ပြန်တွဲပါ။",
  "rust.error.uploadOutcome":
    "တင်သွင်းမှု ရလဒ်သည် ၎င်း၏ အရေအတွက် သို့မဟုတ် မအောင်မြင်မှု တစ်ခုသာ ဖြစ်ရမည်။",
  "rust.error.syncOutcome":
    "sync ရလဒ်သည် ၎င်း၏ အသုံးပြုပြီး အနေအထား သို့မဟုတ် မအောင်မြင်မှု တစ်ခုသာ ဖြစ်ရမည်။",
  "rust.error.rePairConfirm":
    "ပြန်တွဲခြင်းသည် ဤစက်၏ တွဲချိတ်သော့ကို အစားထိုးသဖြင့် ရှင်းလင်းသော အတည်ပြုချက် လိုအပ်သည်။",
  "rust.error.stateUnavailable":
    "Purple Memo ၏ ဤအပိုင်း အဆင်သင့် မဖြစ်သေးပါ — အက်ပ်ကို ပြန်ဖွင့်ပါ။",
  "rust.error.resetInProgress":
    "factory reset သည် ဤအက်ပ်၏ ဒေတာကို ပိုင်ဆိုင်နေသည် — ထပ်မရေးမီ Purple Memo ကို ပြန်ဖွင့်ပါ။",
  "rust.error.importInProgress":
    "တင်သွင်းမှုတစ်ခုက ဤအက်ပ်၏ ဒေတာကို အစားထိုးနေသည် — ဤပြောင်းလဲမှုကို ပယ်ခဲ့သည်; ပြီးဆုံးလျှင် ထပ်ကြိုးစားပါ။",
  "rust.error.emptyArchive": "ဖိုင်သည် ဗလာဖြစ်သဖြင့် မည်သည့်အရာမျှ မရေးရသေးပါ။",
  "rust.error.pathIsDirectory": "{path} သည် ဖိုလ်ဒါ ဖြစ်သည် — ၎င်းအတွက် ဖိုင်အမည် ရွေးပါ။",
  "rust.error.pathHasNoDirectory":
    "{path} တွင် ရေးရန် ဖိုလ်ဒါ မရှိပါ — အခြားအမည် ရွေးပါ။",
  "rust.error.invalidDestination": "{path} သည် အသုံးပြုနိုင်သော ဖိုင်အမည် မဟုတ်ပါ။",
  "rust.error.folderCreate": "{path} အတွက် ဖိုလ်ဒါကို ဖန်တီး၍ မရပါ — {detail}",
  "rust.error.writeFailed": "{path} ကို ရေး၍ မရပါ — {detail}",
  "rust.error.replaceFailed":
    "{path} ကို အစားထိုး၍ မရပါ ({detail}); ဖိုင်သည် {temp} တွင် ရှိနေဆဲဖြစ်သည်။",
  "rust.error.linkEmpty": "ထိုလင့်ခ်သည် ဗလာ သို့မဟုတ် ရှည်လွန်းသဖြင့် မဖွင့်နိုင်ပါ။",
  "rust.error.linkPadded":
    "ထိုလင့်ခ်တွင် အစွန်းများ၌ ကွက်လပ်များ သို့မဟုတ် ထိန်းချုပ်စာလုံးများ ပါသဖြင့် မဖွင့်ပါ။",
  "rust.error.linkScheme": "http နှင့် https လင့်ခ်များကိုသာ Purple Memo ပြင်ပတွင် ဖွင့်သည်။",
  "rust.error.browserStart": "စနစ် ဘရောက်ဇာကို ဖွင့်၍ မရပါ။",
  "rust.error.locale": "ထို အင်တာဖေ့စ် ဘာသာစကားကို Purple Memo မထောက်ပံ့ပါ။",
};

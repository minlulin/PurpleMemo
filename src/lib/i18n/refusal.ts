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
} as const;

export const myRefusal: Record<keyof typeof enRefusal, string> = {
  "refusal.itemGone": "ထို အရာသည် မရှိတော့ပါ။",
  "refusal.amountPositive": "သုညထက် ကြီးသော ကိန်းပြည့် ပမာဏ ထည့်ပါ။",
  "refusal.wholeKyat": "ကျပ် ကိန်းပြည့် ပမာဏ ထည့်ပါ။",
  "refusal.wholeCents": "ပမာဏသည် ဆင့် ကိန်းပြည့် ဖြစ်ရမည်။",
  "refusal.walletInUseOne":
    "ဤပိုက်ဆံအိတ်တွင် မှတ်တမ်း ၁ ခု ရှိသည်။ အမည် ပြောင်းပါ သို့မဟုတ် ထို မှတ်တမ်းကို အရင် ဖျက်ပါ။",
  "refusal.walletInUse":
    "ဤပိုက်ဆံအိတ်တွင် မှတ်တမ်း {count} ခု ရှိသည်။ အမည် ပြောင်းပါ သို့မဟုတ် ထို မှတ်တမ်းများကို အရင် ဖျက်ပါ။",
  "refusal.transferSameWallet":
    "လွှဲပြောင်းရန် ပိုက်ဆံအိတ် နှစ်ခု မတူရပါ — ငွေ ထည့်မည့် အခြား ပိုက်ဆံအိတ် တစ်ခု ရွေးပါ။",
  "refusal.feeWholeOrZero":
    "လွှဲပြောင်း အခကြေးငွေသည် သုည သို့မဟုတ် ထို့ထက် ကြီးသော ကိန်းပြည့် ဖြစ်ရမည်။",
  "refusal.feeWithoutCategory":
    "အခကြေးငွေ မရှိသော လွှဲပြောင်းမှုတွင် အခကြေးငွေ အမျိုးအစား မထည့်ရပါ — ဖယ်ပါ သို့မဟုတ် အခကြေးငွေ ထည့်ပါ။",
  "refusal.planOneShape":
    "အမျိုးအစားအတွက် အစီအစဉ် တစ်မျိုးတည်း ပေးပါ — လစဉ် ပမာဏ သို့မဟုတ် ရက်ချိန်းနှင့် ပမာဏ။",
  "refusal.sameCategory": "ငွေ ရွှေ့ရန် မတူသော အမျိုးအစား နှစ်ခု ရွေးပါ။",
  "refusal.planRequired": "ငွေ ရွှေ့ရန် အမျိုးအစား နှစ်ခုစလုံးတွင် လစဉ် အစီအစဉ် ရှိရမည်။",
  "refusal.moveAmount":
    "ပထမ အမျိုးအစား၏ အစီအစဉ် သုညအထက် ကျန်စေမည့် သုညထက် ကြီးသော ကိန်းပြည့် ပမာဏ ထည့်ပါ။",
  "refusal.ruleNeedsText": "စည်းမျဉ်းအတွက် မှတ်စုတွင် ပါရမည့် စကားလုံး ထည့်ပါ။",
  "refusal.scheduleHasDrafts":
    "ဤပုံသေ ငွေပေးချေမှုတွင် အတည်ပြုရန် သို့မဟုတ် ကျော်ရန် မူကြမ်း {count} ခု ကျန်သည်။ ထို့နောက် ဖျက်ပါ။",
  "refusal.totalBelowPaid":
    "ဤအလုပ်အတွက် {amount} ပေးပြီးဖြစ်သဖြင့် စုစုပေါင်းကို ထိုထက် နိမ့်မရပါ။",
  "refusal.totalBelowRepaid":
    "ဤချေးငွေကို {amount} ပြန်ဆပ်ပြီးဖြစ်သဖြင့် ပမာဏကို ထိုထက် နိမ့်မရပါ။",
  "refusal.payablePaid":
    "ဤပေးရန်ငွေကို ပေးပြီးဖြစ်ပြီး ပမာဏကို ဘတ်ဂျက်တွင် အသုံးစရိတ်အဖြစ် မှတ်ထားသည်။ ထို မှတ်တမ်းကို ပြင်ပါ။",
  "refusal.dataMissing": "လိုအပ်သော မှတ်တမ်း မရှိပါ။ အက်ပ်ကို ပြန်ဖွင့်ပြီး ထပ်စမ်းပါ။",
  "refusal.searchNeedsQuery": "သိမ်းထားသော ရှာဖွေမှုတွင် ရှာရန် စကားလုံး လိုသည်။",
  "refusal.searchDateOrder": "သိမ်းထားသော ရှာဖွေမှု၏ ဆုံးရက်သည် စရက်ထက် စော၍ မရပါ။",
  "refusal.searchNeedsName": "သိမ်းထားသော ရှာဖွေမှုတွင် အမည် လိုသည်။",
  "refusal.searchNameTooLong": "သိမ်းထားသော ရှာဖွေမှု အမည်သည် စာလုံး {max} လုံးအထိ ဖြစ်ရမည်။",
  "refusal.cannotLink": "{type} ကို ချိတ်ဆက်၍ မရပါ။",
  "refusal.cannotLinkNoRow": "မှတ်တမ်း မရှိသေးသော အရာကို ချိတ်ဆက်၍ မရပါ။",
  "refusal.selfLink": "အရာတစ်ခုကို သူ့ကိုယ်သူ ချိတ်ဆက်၍ မရပါ။",
  "refusal.backupPasswordEmpty": "အရန်သိမ်း စကားဝှက် မလွတ်ရပါ။",
  "refusal.trashCorrupt": "ဤအမှိုက်ပုံး အရာတွင် ပျက်နေသော မှတ်တမ်း ရှိသဖြင့် ပြန်မရနိုင်ပါ။",
  "refusal.trashUnsupported": "ဤအမှိုက်ပုံး အရာသည် မပံ့ပိုးသော မှတ်တမ်း ပုံစံ သုံးထားသည်။",
  "refusal.trashIncomplete": "ဤအမှိုက်ပုံး အရာ မပြည့်စုံသဖြင့် ပြန်မရနိုင်ပါ။",
  "refusal.trashConflictCorrupt":
    "ဤအမှိုက်ပုံး အရာတွင် ပျက်နေသော ပဋိပက္ခ အမှတ်အသား ရှိသဖြင့် ပြန်မရနိုင်ပါ။",
  "refusal.trashMismatch": "ဤအမှိုက်ပုံး အရာသည် သိမ်းထားသော မှတ်တမ်းနှင့် မကိုက်ညီပါ။",
  "refusal.trashNoId": "ပြန်လည်သိမ်းရန် နံပါတ် မရပါ။ ထပ်စမ်းပါ။",
  "refusal.trashCollectionGone":
    "မှတ်စု၏ အမျိုးအစား မရှိတော့သဖြင့် ဤအရာကို လုံခြုံစွာ ပြန်မရနိုင်ပါ။",
  "refusal.trashJournalDate":
    "ထို ရက်အတွက် ဂျာနယ် မှတ်တမ်း ရှိပြီးဖြစ်သည်။ ဤအရာကို ပြန်မသိမ်းမီ ထို မှတ်တမ်းကို ဖယ်ပါ သို့မဟုတ် ရွှေ့ပါ။",
  "refusal.trashPhotoGone": "ဤအရာ သုံးသော ဓာတ်ပုံ မရှိသဖြင့် လုံခြုံစွာ ပြန်မရနိုင်ပါ။",
  "refusal.trashPhotoFileGone": "ဤအရာ သုံးသော ဓာတ်ပုံ ဖိုင် မရှိသဖြင့် လုံခြုံစွာ ပြန်မရနိုင်ပါ။",
  "refusal.trashRelatedGone":
    "ဆက်စပ် အရာသည် မရှိသည်ဖြစ်စေ အမှိုက်ပုံးထဲ မရှိသည်ဖြစ်စေ ဖြစ်သဖြင့် ဤအရာကို လုံခြုံစွာ ပြန်မရနိုင်ပါ။",
  "refusal.trashChildMap": "ဤအရာ၏ အစိတ်အပိုင်း တစ်ခုကို မကိုက်ညီနိုင်သဖြင့် လုံခြုံစွာ ပြန်မရနိုင်ပါ။",
};

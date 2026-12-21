import type { enWidgets } from "./widgets.ts";

export const myWidgets: Record<keyof typeof enWidgets, string> = {
  "widget.title": "ယနေ့",
  "widget.empty": "ယနေ့ သင့်ထံ တောင်းဆိုသည့်အရာ မရှိပါ",
  "widget.capture": "မှတ်စုအသစ်",
  "widget.taskDone": "မူလစာမျက်နှာမှ လုပ်ငန်း ပြီးစီးပါပြီ။",
  "widget.habitDone": "မူလစာမျက်နှာမှ အလေ့အထ မှတ်တမ်းတင်ပြီးပါပြီ။",
  "widget.tapFailed": "ထိုနှိပ်မှုကို မသိမ်းနိုင်ပါ။ အက်ပ်ကို ဖွင့်ပြီး ထပ်စမ်းပါ။",
};

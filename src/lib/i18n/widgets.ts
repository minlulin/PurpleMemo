// The home-screen widgets (Batch 7). Plain words only: no "widget provider", no
// "RemoteViews", no "intent". The user is told what the thing on their home
// screen does and what it will not do, and the instruction lives behind the
// HelpTip's "?" like every other instruction in the app.
export const enWidgets = {
  "widget.title": "Today",
  "widget.empty": "Nothing asks for you today",
  "widget.capture": "New memo",
  "widget.hint":
    "Your phone's home screen can hold two panels: today's tasks and habits, where one tap logs a task or a check-in, and a memo button that opens the same box as the shortcut. A tap always opens Purple Memo first, so nothing is written while the app is locked. Add them from your home screen's list of panels.",
  "widget.taskDone": "Task done from the home screen.",
  "widget.habitDone": "Checked in from the home screen.",
  "widget.tapFailed":
    "That tap could not be saved. Open the app and try again.",
  "widget.noWidgets": "This screen has no panels to add on this device.",
} as const;

export const myWidgets: Record<keyof typeof enWidgets, string> = {
  "widget.title": "ယနေ့",
  "widget.empty": "ယနေ့ သင့်ထံ တောင်းဆိုသည့်အရာ မရှိပါ",
  "widget.capture": "မှတ်စုအသစ်",
  "widget.hint":
    "သင့်ဖုန်း၏ မူလစာမျက်နှာတွင် အကွက် နှစ်ခု ထားနိုင်ပါသည် — ယနေ့ လုပ်ငန်းနှင့် အလေ့အထများ (တစ်ချက်နှိပ်လျှင် လုပ်ငန်းပြီးကြောင်း သို့မဟုတ် အလေ့အထမှတ်တမ်း ဝင်သွားပါသည်) နှင့် ဖြတ်လမ်းနှင့် တူညီသော မှတ်စုရိုက်ကွက် ဖွင့်ပေးသည့် ခလုတ်တစ်ခု။ တစ်ချက်နှိပ်တိုင်း Purple Memo ကို အရင်ဖွင့်သဖြင့် အက်ပ် သော့ခတ်ထားစဉ် မည်သည့်အရာမျှ မရေးမှတ်ပါ။ မူလစာမျက်နှာ၏ အကွက်စာရင်းမှ ထည့်ပါ။",
  "widget.taskDone": "မူလစာမျက်နှာမှ လုပ်ငန်း ပြီးစီးပါပြီ။",
  "widget.habitDone": "မူလစာမျက်နှာမှ အလေ့အထ မှတ်တမ်းတင်ပြီးပါပြီ။",
  "widget.tapFailed": "ထိုနှိပ်မှုကို မသိမ်းနိုင်ပါ။ အက်ပ်ကို ဖွင့်ပြီး ထပ်စမ်းပါ။",
  "widget.noWidgets": "ဤစက်တွင် ထည့်ရန် အကွက် မရှိပါ။",
};

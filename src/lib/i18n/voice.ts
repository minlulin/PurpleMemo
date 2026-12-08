// Voice notes (Batch 7). Plain words only: no "MediaRecorder", no "codec", no
// "transcription engine". The user is told where the sound goes, what it costs
// them in space, and what this build does not do — and the instructions live
// behind the HelpTip's "?".
export const enVoice = {
  "voice.title": "Voice notes",
  "voice.hint":
    "Record here and the sound is kept with this note, on this device. A clip counts against the same 112 MiB as your photos and pages, so the space line below is the whole picture. Nothing is uploaded. This build records and plays sound; it does not turn speech into words. Your phone asks for the microphone the first time you record — declining leaves the recordings you already have untouched.",
  "voice.record": "Record",
  "voice.stop": "Stop recording",
  "voice.recording": "Recording… tap Stop when you are done.",
  "voice.saving": "Saving the recording…",
  "voice.empty": "No voice notes on this note yet.",
  "voice.clipCount": "{count} clips",
  "voice.clipN": "Clip {n}",
  "voice.play": "Play",
  "voice.pause": "Stop playing",
  "voice.delete": "Delete",
  "voice.budget": "{used} of {limit} used for photos, pages and voice notes",
  "voice.tooLarge":
    "That recording is {size}, and one clip may be at most {limit}. Record a shorter one.",
  "voice.micRefused":
    "This device did not give the microphone to the app, so nothing was recorded.",
  "voice.recordFailed": "The recorder stopped — {detail}",
  "voice.saved": "Voice note saved.",
  "voice.deleteFailed": "That clip could not be deleted — {detail}",
  "voice.playFailed": "That clip could not be played — {detail}",
  "voice.loading": "Loading…",
  "voice.speech": "Words from speech",
  "voice.speechUnavailable":
    "Turning a recording into words needs a speech reader installed on this device, and this build has none. Your recordings are kept and unaffected, and nothing is sent anywhere.",
  "voice.transcribe": "Turn speech into words",
  "voice.transcribing": "Listening…",
  "voice.transcriptHeading": "Heard in this note's recordings",
  "voice.transcribed":
    "The words were added to this note's own text, so a search finds them. They stay on this device.",
  "voice.transcribeNothing": "No words were heard in that clip.",
  "voice.transcribeFailed": "The speech reader stopped — {detail}",
  "voice.saveAsNote": "Save the words as a note",
  "voice.captureBody":
    "A recording is kept with this note. Open the note it belongs to if you want to listen to it.",
  "voice.savedAsNote":
    "Saved as a note of its own, with the recording attached. It is in your notes and in search.",
  "voice.saveNoteFailed": "That could not be saved as a note — {detail}",
} as const;

export const myVoice: Record<keyof typeof enVoice, string> = {
  "voice.title": "အသံမှတ်စုများ",
  "voice.hint":
    "ဤနေရာတွင် အသံသွင်းလျှင် အသံသည် ဤမှတ်စုနှင့်အတူ ဤစက်ပေါ်တွင် သိမ်းဆည်းပါသည်။ အသံတစ်ခုသည် သင့်ဓာတ်ပုံနှင့် စာမျက်နှာများနှင့် တူညီသော ၁၁၂ MiB ထဲတွင် ပါဝင်သဖြင့် အောက်ပါ နေရာလွတ်စာကြောင်းသည် အလုံးစုံကို ပြပါသည်။ မည်သည့်အရာကိုမျှ အင်တာနက်သို့ မပို့ပါ။ ဤဗားရှင်းသည် အသံကို သွင်းပြီး ဖွင့်နိုင်သည်။ စကားပြောကို စာသားအဖြစ် မပြောင်းပါ။ ပထမဆုံး အသံသွင်းချိန်တွင် သင့်ဖုန်းက မိုက်ခရိုဖုန်း ခွင့်တောင်းပါမည်။ ငြင်းလျှင် သိမ်းထားပြီးသော အသံများ မထိခိုက်ပါ။",
  "voice.record": "အသံသွင်းမည်",
  "voice.stop": "သွင်းခြင်း ရပ်မည်",
  "voice.recording": "သွင်းနေသည်… ပြီးလျှင် ရပ်မည်ကို နှိပ်ပါ။",
  "voice.saving": "အသံကို သိမ်းနေသည်…",
  "voice.empty": "ဤမှတ်စုတွင် အသံမှတ်စု မရှိသေးပါ။",
  "voice.clipCount": "အသံ {count} ခု",
  "voice.clipN": "အသံ {n}",
  "voice.play": "ဖွင့်မည်",
  "voice.pause": "ဖွင့်ခြင်း ရပ်မည်",
  "voice.delete": "ဖျက်မည်",
  "voice.budget": "ဓာတ်ပုံ၊ စာမျက်နှာနှင့် အသံများအတွက် {limit} အနက် {used} သုံးပြီး",
  "voice.tooLarge":
    "ထို အသံသည် {size} ဖြစ်ပြီး တစ်ခုလျှင် အများဆုံး {limit} သာ ရပါသည်။ ပိုတိုအောင် သွင်းပါ။",
  "voice.micRefused": "ဤစက်က အက်ပ်အား မိုက်ခရိုဖုန်း ခွင့်မပြုသဖြင့် မည်သည့်အသံမျှ မသွင်းရပါ။",
  "voice.recordFailed": "အသံသွင်းကိရိယာ ရပ်သွားပါသည် — {detail}",
  "voice.saved": "အသံမှတ်စု သိမ်းပြီးပါပြီ။",
  "voice.deleteFailed": "ထို အသံကို မဖျက်နိုင်ပါ — {detail}",
  "voice.playFailed": "ထို အသံကို မဖွင့်နိုင်ပါ — {detail}",
  "voice.loading": "ဖွင့်နေသည်…",
  "voice.speech": "စကားပြောမှ စာသား",
  "voice.speechUnavailable":
    "အသံဖိုင်ကို စာသားအဖြစ် ပြောင်းရန် ဤစက်တွင် စကားဖတ်ကိရိယာ ထည့်သွင်းထားရန် လိုအပ်ပြီး ဤဗားရှင်းတွင် မပါပါ။ သင့်အသံများကို သိမ်းထားဆဲဖြစ်ပြီး မထိခိုက်ပါ။ မည်သည့်နေရာကိုမျှ မပို့ပါ။",
  "voice.transcribe": "စကားပြောကို စာသားပြောင်းမည်",
  "voice.transcribing": "နားထောင်နေသည်…",
  "voice.transcriptHeading": "ဤမှတ်စု၏ အသံများမှ ကြားရသည့် စာသား",
  "voice.transcribed":
    "ထိုစာသားများကို ဤမှတ်စု၏ စာသားထဲ ထည့်ပြီးဖြစ်သဖြင့် ရှာဖွေမှုက ရှာတွေ့နိုင်ပါသည်။ ဤစက်ပေါ်တွင်သာ ရှိနေပါသည်။",
  "voice.transcribeNothing": "ထို အသံထဲတွင် စကားလုံး မကြားရပါ။",
  "voice.transcribeFailed": "စကားဖတ်ကိရိယာ ရပ်သွားပါသည် — {detail}",
  "voice.saveAsNote": "စာသားကို မှတ်စုအဖြစ် သိမ်းမည်",
  "voice.captureBody":
    "အသံဖိုင်တစ်ခုကို ဤမှတ်စုနှင့်အတူ သိမ်းထားပါသည်။ နားထောင်လိုလျှင် ၎င်း၏ မှတ်စုကို ဖွင့်ပါ။",
  "voice.savedAsNote":
    "သီးခြားမှတ်စုအဖြစ် အသံဖိုင်နှင့်တကွ သိမ်းပြီးပါပြီ။ မှတ်စုများထဲတွင် ရှိပြီး ရှာဖွေမှုတွင်လည်း တွေ့နိုင်ပါသည်။",
  "voice.saveNoteFailed": "မှတ်စုအဖြစ် မသိမ်းနိုင်ပါ — {detail}",
};

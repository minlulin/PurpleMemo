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

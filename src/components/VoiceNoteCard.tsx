// A note's voice notes: record one here, play it back, delete it.
//
// Recording is the webview's own recorder (`MediaRecorder`), not a native API,
// so the same file works on the desk and on the phone. The bytes then go through
// the gallery's content-addressed store and are linked to the note, which is why
// a clip is backed up, deduplicated and counted in the 112 MiB budget exactly
// like a photo (owner decision D2 — one budget, one rule).
//
// What the card says out loud, because it matters:
//
// * a clip counts against the same space as photos and pages, on one line;
// * nothing is uploaded, ever; and
// * this build records and plays sound — it does not turn speech into words.
//
// A phone that refuses the microphone (this build asks the OS for no audio
// permission) gets a sentence naming that, never a silent no-op. Playback needs
// no permission anywhere.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  audioRepo,
  convertVoiceCaptureHere,
  documentsRepo,
  inboxRepo,
  transcriptionRepo,
} from "../data/app.ts";
import {
  type AudioClip,
  audioMimeType,
  extForAudioMime,
  pickRecorderFormat,
} from "../lib/audio.ts";
import { MAX_BACKUP_PHOTO_BYTES } from "../lib/backup.ts";
import { mib, type PhotoBudget } from "../lib/documents.ts";
import { errText } from "../lib/errors.ts";
import {
  activeTranscriptionEngine,
  isTranscriptionAvailable,
  transcribeClip,
} from "../lib/transcription.ts";
import { voiceCaptureToInbox } from "../lib/voiceCapture.ts";
import { HelpTip } from "./HelpTip.tsx";
import { useT } from "./useTranslation.ts";

export function VoiceNoteCard({ noteId }: { noteId: number }) {
  const t = useT();
  const [clips, setClips] = useState<AudioClip[]>([]);
  const [budget, setBudget] = useState<PhotoBudget | null>(null);
  const [recording, setRecording] = useState(false);
  const [saving, setSaving] = useState(false);
  const [playingId, setPlayingId] = useState<number | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [listening, setListening] = useState<number | null>(null);
  const [savingNote, setSavingNote] = useState(false);
  const [heard, setHeard] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const urlRef = useRef<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [stored, usage] = await Promise.all([
        audioRepo.listNoteClips(noteId),
        documentsRepo.budget(),
      ]);
      setClips(stored);
      setBudget(usage);
    } catch (cause) {
      setError(errText(cause));
    }
  }, [noteId]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Drop the microphone. Always called on stop, on error and on unmount. */
  const releaseStream = useCallback(() => {
    const stream = streamRef.current;
    streamRef.current = null;
    if (stream !== null) {
      for (const track of stream.getTracks()) track.stop();
    }
  }, []);

  /** Stop whatever is playing and release its object URL. */
  const stopPlayback = useCallback(() => {
    const audio = audioRef.current;
    audioRef.current = null;
    if (audio !== null) {
      audio.pause();
      audio.onended = null;
    }
    const url = urlRef.current;
    urlRef.current = null;
    if (url !== null) URL.revokeObjectURL(url);
    setPlayingId(null);
  }, []);

  // A recording or a playback that outlives the card would keep the microphone
  // or a blob URL alive for the life of the window.
  useEffect(() => {
    return () => {
      releaseStream();
      const recorder = recorderRef.current;
      recorderRef.current = null;
      if (recorder !== null && recorder.state !== "inactive") {
        recorder.onstop = null;
        recorder.stop();
      }
      stopPlayback();
    };
  }, [releaseStream, stopPlayback]);

  /**
   * Save what was recorded.
   *
   * The extension comes from the MIME type the recorder itself reported, so the
   * stored name describes the bytes. A clip over the per-file ceiling is refused
   * with its size in the sentence, before it is written.
   */
  const finish = async (chunks: Blob[], mime: string) => {
    setRecording(false);
    releaseStream();
    setSaving(true);
    try {
      const blob = new Blob(chunks, { type: mime });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (bytes.length === 0) {
        setError(t("voice.recordFailed", { detail: "0 bytes" }));
        return;
      }
      if (bytes.length > MAX_BACKUP_PHOTO_BYTES) {
        setError(
          t("voice.tooLarge", {
            size: mib(bytes.length),
            limit: mib(MAX_BACKUP_PHOTO_BYTES),
          }),
        );
        return;
      }
      const ext = extForAudioMime(mime) ?? "webm";
      await audioRepo.saveNoteClip(noteId, bytes, ext);
      setError(null);
      await load();
    } catch (cause) {
      setError(t("voice.recordFailed", { detail: errText(cause) }));
    } finally {
      setSaving(false);
    }
  };

  const startRecording = async () => {
    if (recording || saving) return;
    setError(null);
    if (
      typeof MediaRecorder === "undefined" ||
      typeof navigator === "undefined" ||
      navigator.mediaDevices === undefined
    ) {
      setError(t("voice.micRefused"));
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setError(t("voice.micRefused"));
      return;
    }
    const format = pickRecorderFormat((mime) =>
      MediaRecorder.isTypeSupported(mime),
    );
    let recorder: MediaRecorder;
    try {
      recorder =
        format === null
          ? new MediaRecorder(stream)
          : new MediaRecorder(stream, { mimeType: format.mime });
    } catch (cause) {
      releaseStream();
      setError(t("voice.recordFailed", { detail: errText(cause) }));
      return;
    }
    const chunks: Blob[] = [];
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data);
    };
    recorder.onstop = () => {
      recorderRef.current = null;
      void finish(chunks, recorder.mimeType || format?.mime || "");
    };
    recorder.onerror = (event) => {
      const detail = (event as unknown as { error?: { message?: string } })
        .error?.message;
      setError(t("voice.recordFailed", { detail: detail ?? "recorder error" }));
    };
    streamRef.current = stream;
    recorderRef.current = recorder;
    recorder.start();
    setRecording(true);
  };

  const stopRecording = () => {
    const recorder = recorderRef.current;
    if (recorder !== null && recorder.state !== "inactive") recorder.stop();
  };

  const togglePlay = async (clip: AudioClip) => {
    if (playingId === clip.photoId) {
      stopPlayback();
      return;
    }
    stopPlayback();
    setBusyId(clip.photoId);
    setError(null);
    try {
      const bytes = await audioRepo.readClip(clip);
      const url = URL.createObjectURL(
        new Blob([new Uint8Array(bytes)], { type: audioMimeType(clip.ext) }),
      );
      const audio = new Audio(url);
      urlRef.current = url;
      audioRef.current = audio;
      setPlayingId(clip.photoId);
      audio.onended = () => stopPlayback();
      await audio.play();
    } catch (cause) {
      stopPlayback();
      setError(t("voice.playFailed", { detail: errText(cause) }));
    } finally {
      setBusyId(null);
    }
  };

  /**
   * Turn one clip into words, on this device only.
   *
   * The engine is decided by `lib/transcription.ts` — with none installed the
   * card offers no button and says why, so this path is only reached on a build
   * that has a reader. The words are appended to the note's derived text, which
   * is indexed by the same search as the note's own writing; nothing is
   * uploaded, and an empty answer is reported as an empty answer.
   */
  const transcribe = async (clip: AudioClip) => {
    if (listening !== null) return;
    setListening(clip.photoId);
    setHeard(null);
    setError(null);
    try {
      const bytes = await audioRepo.readClip(clip);
      const text = await transcribeClip(activeTranscriptionEngine(), {
        bytes,
        ext: clip.ext,
      });
      if (text.length === 0) {
        setHeard(t("voice.transcribeNothing"));
        return;
      }
      await transcriptionRepo.append(
        noteId,
        text,
        t("voice.transcriptHeading"),
      );
      setHeard(t("voice.transcribed"));
    } catch (cause) {
      setError(t("voice.transcribeFailed", { detail: errText(cause) }));
    } finally {
      setListening(null);
    }
  };

  /**
   * Make this recording its own note, through the inbox.
   *
   * The words become the capture's text — a transcript when one exists, and a
   * sentence naming the recording when it does not — and the capture is then
   * converted by the same idempotent machinery every other capture uses
   * (`inbox.ts`). The clips are linked to the note the conversion created, so
   * the sound travels with the words instead of being left behind.
   */
  const saveAsNote = async () => {
    if (clips.length === 0 || savingNote) return;
    setSavingNote(true);
    setHeard(null);
    setError(null);
    try {
      const capture = await voiceCaptureToInbox(
        inboxRepo,
        clips.map((clip) => clip.photoId),
        { transcript: "", fallback: t("voice.captureBody") },
      );
      await convertVoiceCaptureHere(capture);
      setHeard(t("voice.savedAsNote"));
    } catch (cause) {
      setError(t("voice.saveNoteFailed", { detail: errText(cause) }));
    } finally {
      setSavingNote(false);
    }
  };

  const speechEngine = activeTranscriptionEngine();
  const speechAvailable = isTranscriptionAvailable(speechEngine);

  const removeClip = async (clip: AudioClip) => {
    if (busyId !== null) return;
    if (playingId === clip.photoId) stopPlayback();
    setBusyId(clip.photoId);
    setError(null);
    try {
      await audioRepo.deleteClip(clip);
      await load();
    } catch (cause) {
      setError(t("voice.deleteFailed", { detail: errText(cause) }));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section
      className="settings-section voice-card"
      aria-label={t("voice.title")}
    >
      <div className="document-card-head">
        <h2 className="settings-heading">{t("voice.title")}</h2>
        <HelpTip text={t("voice.hint")} />
      </div>
      {error === null ? null : (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      )}
      <p className="document-card-status">
        {clips.length === 0
          ? t("voice.empty")
          : t("voice.clipCount", { count: clips.length })}
      </p>

      <div className="voice-actions">
        {recording ? (
          <button type="button" className="button" onClick={stopRecording}>
            {t("voice.stop")}
          </button>
        ) : (
          <button
            type="button"
            className="button button-primary"
            onClick={() => void startRecording()}
            disabled={saving}
          >
            {t("voice.record")}
          </button>
        )}
        {recording ? (
          <span className="muted">{t("voice.recording")}</span>
        ) : null}
        {saving ? <span className="muted">{t("voice.saving")}</span> : null}
      </div>

      {clips.length === 0 ? null : (
        <ul className="voice-list">
          {clips.map((clip, index) => (
            <li key={clip.photoId} className="voice-row">
              <span className="voice-name">
                {t("voice.clipN", { n: index + 1 })}
              </span>
              <span className="muted">{mib(clip.sizeBytes)}</span>
              <button
                type="button"
                className="button"
                onClick={() => void togglePlay(clip)}
                disabled={busyId !== null}
              >
                {busyId === clip.photoId
                  ? t("voice.loading")
                  : playingId === clip.photoId
                    ? t("voice.pause")
                    : t("voice.play")}
              </button>
              {speechAvailable ? (
                <button
                  type="button"
                  className="button"
                  onClick={() => void transcribe(clip)}
                  disabled={listening !== null}
                >
                  {listening === clip.photoId
                    ? t("voice.transcribing")
                    : t("voice.transcribe")}
                </button>
              ) : null}
              <button
                type="button"
                className="button button-ghost"
                onClick={() => void removeClip(clip)}
                disabled={busyId !== null}
              >
                {t("voice.delete")}
              </button>
            </li>
          ))}
        </ul>
      )}

      {/* Words from speech: a seam, not a feature that pretends. A build with
          no reader says so in a sentence rather than hiding the question, and
          the words a reader does produce go into the note's searchable text. */}
      {clips.length === 0 ? null : (
        <div className="voice-speech">
          <p className="document-card-status">{t("voice.speech")}</p>
          <div className="voice-actions">
            <button
              type="button"
              className="button"
              onClick={() => void saveAsNote()}
              disabled={savingNote}
            >
              {t("voice.saveAsNote")}
            </button>
          </div>
          <p className="muted">
            {speechAvailable
              ? t("voice.transcribed")
              : t("voice.speechUnavailable")}
          </p>
          {heard === null ? null : <p className="muted">{heard}</p>}
        </div>
      )}

      <p className="document-card-budget">
        {budget === null
          ? null
          : t("voice.budget", {
              used: mib(budget.usedBytes),
              limit: mib(budget.limitBytes),
            })}
      </p>
    </section>
  );
}

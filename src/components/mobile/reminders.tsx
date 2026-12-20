// The phone's reminders panel: one repeating reminder per note, with the
// repeat labels and the future/ready rules in `lib/mobileSettings.ts`.

import { isPermissionGranted } from "@tauri-apps/plugin-notification";
import { useCallback, useState } from "react";
import {
  healthRepo,
  localDeviceId,
  settingsRepo,
  tasksRepo,
  waterRepo,
} from "../../data/app.ts";
import {
  isAndroidPlatform,
  syncAndroidReminders,
} from "../../lib/android-reminders.ts";
import { localISODateTime } from "../../lib/dates.ts";
import { formatDateTime } from "../../lib/format.ts";
import { medAlarmRows } from "../../lib/medReminder.ts";
import {
  reminderDraftReady,
  reminderIsFuture,
} from "../../lib/mobileSettings.ts";
import { SETTING_KEYS } from "../../lib/settings.ts";
import { remindableHere } from "../../lib/sync/reminderDelivery.ts";
import type { ReminderRow } from "../../lib/types.ts";
import {
  waterAlarmRows,
  waterLogInstants,
  waterTotalMl,
} from "../../lib/waterReminder.ts";
import { ConfirmButton } from "../ConfirmButton.tsx";
import { Dialog } from "../Dialog.tsx";
import { EmptyState } from "../EmptyState.tsx";
import { HelpTip } from "../HelpTip.tsx";
import { useLocale, useT } from "../useTranslation.ts";
import { LoadingMessage, LoadMessage, useLoad } from "./common.tsx";

type ReminderRepeat = "none" | "daily" | "weekly" | "monthly";

const REMINDER_REPEATS: readonly ReminderRepeat[] = [
  "none",
  "daily",
  "weekly",
  "monthly",
];

const REPEAT_LABEL_KEYS: Record<
  ReminderRepeat,
  | "mobile.reminders.repeatNone"
  | "mobile.reminders.repeatDaily"
  | "mobile.reminders.repeatWeekly"
  | "mobile.reminders.repeatMonthly"
> = {
  none: "mobile.reminders.repeatNone",
  daily: "mobile.reminders.repeatDaily",
  weekly: "mobile.reminders.repeatWeekly",
  monthly: "mobile.reminders.repeatMonthly",
};

/**
 * Reminders on the Tasks page (Phase B session 4).
 *
 * The list is the pending rows the OS has been handed; creating or editing
 * one arms it immediately instead of waiting for the app's next reconcile
 * pass, because this device is the one that notifies and the user just asked
 * for that time.
 */
export function RemindersPanel() {
  const t = useT();
  const locale = useLocale();
  const load = useCallback(() => tasksRepo.listReminders(false), []);
  const { data, failed, loading, reload } = useLoad(load);
  const [title, setTitle] = useState("");
  const [remindAt, setRemindAt] = useState("");
  const [repeat, setRepeat] = useState<ReminderRepeat>("none");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<ReminderRow | null>(null);

  /**
   * Hand this phone's own alarms to the OS now. A reconcile failure keeps the
   * row — the next app tick arms it — so it must not fail the save.
   */
  const syncPhone = async (): Promise<boolean> => {
    const granted = await isPermissionGranted().catch(() => false);
    if (isAndroidPlatform()) {
      try {
        // §13.1: the alarm is armed only for reminders this device created.
        const rows = remindableHere(
          await tasksRepo.listReminders(false),
          await localDeviceId(),
        );
        const preview = await settingsRepo
          .getNotificationPreview()
          .catch(() => false);
        const now = localISODateTime(new Date());
        // The water and medicine alarms ride the same armed set, and the
        // bridge cancels any armed id a sync does not send — so this sync
        // must carry the rest of today's slots too, or adding a task
        // reminder would silently disarm them until the next app tick.
        const [waterSettings, waterLogs, medications, doses, medSwitch] =
          await Promise.all([
            waterRepo.settings(),
            waterRepo.logsForDay(now.slice(0, 10)),
            healthRepo.listMedications(),
            healthRepo.dosesForDay(now.slice(0, 10)),
            settingsRepo.getJSON<unknown>(SETTING_KEYS.medRemindersEnabled),
          ]);
        const { outcomes } = await syncAndroidReminders(rows, preview, now, [
          ...waterAlarmRows({
            logsToday: waterLogInstants(waterLogs),
            totalMl: waterTotalMl(waterLogs),
            settings: waterSettings,
            now,
          }),
          ...medAlarmRows({
            medications,
            doses,
            enabled: medSwitch !== false,
            now,
            preview,
          }),
        ]);
        if (outcomes.length > 0) await tasksRepo.settleReminders(outcomes);
      } catch {
        // Best effort, exactly like the app-level sync.
      }
    }
    return granted;
  };

  const add = async () => {
    if (busy) return;
    setError(null);
    setNotice(null);
    const draft = { title, remindAt };
    if (!reminderDraftReady(draft)) {
      setError(t("mobile.reminders.incomplete"));
      return;
    }
    if (!reminderIsFuture(draft.remindAt, localISODateTime(new Date()))) {
      setError(t("mobile.reminders.past"));
      return;
    }
    setBusy(true);
    try {
      await tasksRepo.createReminder({
        title: title.trim(),
        remindAt: draft.remindAt,
        repeat,
        note: "",
      });
      const granted = await syncPhone();
      setTitle("");
      setRemindAt("");
      setRepeat("none");
      setNotice(
        granted
          ? t("mobile.reminders.added")
          : t("mobile.reminders.notifyBlocked"),
      );
      reload();
    } catch {
      setError(t("mobile.reminders.addFailed"));
    } finally {
      setBusy(false);
    }
  };

  const saveEdit = async (
    id: number,
    draft: { title: string; remindAt: string; repeat: ReminderRepeat },
  ) => {
    if (busy) return;
    setError(null);
    setNotice(null);
    if (!reminderDraftReady(draft)) {
      setError(t("mobile.reminders.incomplete"));
      return;
    }
    if (!reminderIsFuture(draft.remindAt, localISODateTime(new Date()))) {
      setError(t("mobile.reminders.past"));
      return;
    }
    setBusy(true);
    try {
      await tasksRepo.updateReminder(id, {
        title: draft.title.trim(),
        remindAt: draft.remindAt,
        repeat: draft.repeat,
      });
      await syncPhone();
      setEditing(null);
      reload();
    } catch {
      setError(t("mobile.reminders.saveFailed"));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: number) => {
    if (busy) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await tasksRepo.deleteReminder(id);
      await syncPhone();
      if (editing?.id === id) setEditing(null);
      reload();
    } catch {
      setError(t("mobile.reminders.deleteFailed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="mobile-section-head">
        <h2 className="mobile-section-title">
          {t("mobile.reminders.heading")}
        </h2>
        <HelpTip text={t("mobile.reminders.subtitle")} />
      </div>
      <LoadingMessage loading={loading && data === null} />
      <LoadMessage failed={failed} onRetry={reload} />
      {data !== null && data.length === 0 ? (
        <EmptyState>{t("mobile.reminders.empty")}</EmptyState>
      ) : null}
      <ul className="mobile-list" aria-label={t("mobile.reminders.listAria")}>
        {(data ?? []).map((reminder) => (
          <li key={reminder.id}>
            <span className="mobile-row">
              <span className="mobile-row-text">
                {reminder.title}
                <span className="mobile-row-meta">
                  {formatDateTime(locale, reminder.remind_at)} ·{" "}
                  {t(REPEAT_LABEL_KEYS[reminder.repeat])}
                </span>
              </span>
            </span>
            <div className="row-actions">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setNotice(null);
                  setEditing(reminder);
                }}
              >
                {t("common.edit")}
              </button>
              <ConfirmButton
                className="btn btn-ghost"
                what={t("tasks.reminderWhat")}
                disabled={busy}
                onConfirm={() => remove(reminder.id)}
              >
                {t("common.delete")}
              </ConfirmButton>
            </div>
          </li>
        ))}
      </ul>

      <div className="mobile-card">
        <label className="mobile-field">
          <span>{t("mobile.reminders.title")}</span>
          <input
            className="input"
            type="text"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("mobile.reminders.when")}</span>
          <input
            className="input"
            type="datetime-local"
            value={remindAt}
            onChange={(event) => setRemindAt(event.target.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("mobile.reminders.repeat")}</span>
          <select
            className="input"
            value={repeat}
            onChange={(event) =>
              setRepeat(event.target.value as ReminderRepeat)
            }
          >
            {REMINDER_REPEATS.map((value) => (
              <option key={value} value={value}>
                {t(REPEAT_LABEL_KEYS[value])}
              </option>
            ))}
          </select>
        </label>
        {error !== null ? (
          <p className="mobile-error" role="alert">
            {error}
          </p>
        ) : null}
        {notice !== null ? (
          <p className="alert alert-note" role="status">
            {notice}
          </p>
        ) : null}
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy}
          onClick={() => void add()}
        >
          {t("mobile.reminders.add")}
        </button>
      </div>
      {editing !== null ? (
        <ReminderEditDialog
          reminder={editing}
          busy={busy}
          onClose={() => setEditing(null)}
          onSave={(draft) => void saveEdit(editing.id, draft)}
        />
      ) : null}
    </>
  );
}

/** Edit a reminder's title, time and repeat through `updateReminder`. */
function ReminderEditDialog({
  reminder,
  busy,
  onClose,
  onSave,
}: {
  reminder: ReminderRow;
  busy: boolean;
  onClose: () => void;
  onSave: (draft: {
    title: string;
    remindAt: string;
    repeat: ReminderRepeat;
  }) => void;
}) {
  const t = useT();
  const [title, setTitle] = useState(reminder.title);
  const [remindAt, setRemindAt] = useState(reminder.remind_at);
  const [repeat, setRepeat] = useState<ReminderRepeat>(reminder.repeat);

  return (
    <Dialog
      sheet
      labelledBy="mobile-reminder-edit-title"
      onClose={onClose}
      locked={busy}
    >
      <h2 className="editor-title" id="mobile-reminder-edit-title">
        {t("mobile.reminders.editTitle")}
      </h2>
      <form
        className="mobile-form"
        onSubmit={(event) => {
          event.preventDefault();
          onSave({ title, remindAt, repeat });
        }}
      >
        <label className="mobile-field">
          <span>{t("mobile.reminders.title")}</span>
          <input
            className="input"
            type="text"
            value={title}
            onChange={(event) => setTitle(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("mobile.reminders.when")}</span>
          <input
            className="input"
            type="datetime-local"
            value={remindAt}
            onChange={(event) => setRemindAt(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("mobile.reminders.repeat")}</span>
          <select
            className="input"
            value={repeat}
            onChange={(event) =>
              setRepeat(event.currentTarget.value as ReminderRepeat)
            }
          >
            {REMINDER_REPEATS.map((value) => (
              <option key={value} value={value}>
                {t(REPEAT_LABEL_KEYS[value])}
              </option>
            ))}
          </select>
        </label>
        <div className="mobile-actions">
          <button
            type="button"
            className="btn btn-ghost"
            disabled={busy}
            onClick={onClose}
          >
            {t("common.cancel")}
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? t("notes.saving") : t("common.save")}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

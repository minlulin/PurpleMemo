// The medicine list and today's dose log (Batch 5, Session 2), shared by the
// Health page and the phone's Health screen.
//
// Every row in `medication_doses` is written by one of exactly two deliberate
// acts: a button here, or the reminder's action in Session 3. Nothing sweeps
// the day on a timer — a slot whose time has passed with nothing recorded is
// *read* as missed when the list is drawn (`isMissedSlot`), so the app can be
// shut for a week without inventing a row for every dose nobody took. A missed
// dose is therefore a count and a label, never a warning.

import { useCallback, useEffect, useState } from "react";
import { healthRepo, settingsRepo } from "../data/app.ts";
import { localISODateTime } from "../lib/dates.ts";
import { errText } from "../lib/errors.ts";
import {
  type DoseSlot,
  dayDoseSlots,
  isMissedSlot,
  MAX_MEDICATION_DOSE,
  MAX_MEDICATION_NAME,
  MAX_MEDICATION_NOTES,
  MAX_MEDICATION_TIMES,
  missedDoseCount,
  parseMedicationTimes,
  snoozeTarget,
} from "../lib/health.ts";
import type { MessageKey } from "../lib/i18n.ts";
import { SETTING_KEYS } from "../lib/settings.ts";
import type { MedicationDoseRow, MedicationRow } from "../lib/types.ts";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { EmptyState } from "./EmptyState.tsx";
import { HelpTip } from "./HelpTip.tsx";
import { IconPlus } from "./icons.tsx";
import { useT } from "./useTranslation.ts";

interface MedicinesCardProps {
  /** The local day whose doses are shown, `yyyy-MM-dd`. */
  date: string;
  /** Called after a write, so the page can re-read anything it shows. */
  onChanged?: () => void;
  /** Phone shape: mobile section wrappers instead of settings sections. */
  compact?: boolean;
}

interface FormState {
  /** The medicine being edited, or null for a new one. */
  uid: string | null;
  name: string;
  dose: string;
  times: string[];
  start: string;
  end: string;
  notes: string;
}

const EMPTY_FORM: FormState = {
  uid: null,
  name: "",
  dose: "",
  times: [],
  start: "",
  end: "",
  notes: "",
};

export function MedicinesCard({
  date,
  onChanged,
  compact,
}: MedicinesCardProps) {
  const t = useT();
  const [medications, setMedications] = useState<MedicationRow[]>([]);
  const [doses, setDoses] = useState<MedicationDoseRow[]>([]);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [timeDraft, setTimeDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [remindersOn, setRemindersOn] = useState(true);

  const load = useCallback(async () => {
    const [list, today] = await Promise.all([
      healthRepo.listMedications(),
      healthRepo.dosesForDay(date),
    ]);
    setMedications(list);
    setDoses(today);
  }, [date]);

  useEffect(() => {
    void load().catch((e) => {
      setFailed(true);
      setNotice(errText(e));
    });
    // An unset switch reads as on, the same rule the reminder itself applies.
    void settingsRepo
      .getJSON<unknown>(SETTING_KEYS.medRemindersEnabled)
      .then((stored) => setRemindersOn(stored !== false))
      .catch(() => undefined);
  }, [load]);

  const toggleReminders = async (on: boolean) => {
    setRemindersOn(on);
    try {
      await settingsRepo.setJSON(SETTING_KEYS.medRemindersEnabled, on);
    } catch (e) {
      setRemindersOn(!on);
      setFailed(true);
      setNotice(errText(e));
    }
  };

  const afterWrite = async () => {
    await load();
    onChanged?.();
  };

  const slots = dayDoseSlots(medications, doses, date);
  const missed = missedDoseCount(slots, localISODateTime(new Date()));

  const answer = async (
    slot: DoseSlot,
    status: "taken" | "missed" | "snoozed",
  ) => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    setNotice(null);
    try {
      await healthRepo.logDose({
        medicationUid: slot.medicationUid,
        dueAt: slot.dueAt,
        status,
        snoozedTo:
          status === "snoozed" ? snoozeTarget(slots, slot.dueAt) : null,
      });
      setNotice(
        status === "taken"
          ? t("health.doseLogged", { name: slot.medicationName })
          : status === "snoozed"
            ? t("health.doseSnoozed", { name: slot.medicationName })
            : t("health.medSaved"),
      );
      await afterWrite();
    } catch (e) {
      setFailed(true);
      setNotice(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const edit = (medication: MedicationRow) => {
    setForm({
      uid: medication.uid,
      name: medication.name,
      dose: medication.dose,
      times: parseMedicationTimes(medication.times),
      start: medication.start_date,
      end: medication.end_date,
      notes: medication.notes,
    });
    setNotice(null);
    setFailed(false);
  };

  const remove = async (uid: string) => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await healthRepo.removeMedication(uid);
      if (form.uid === uid) setForm(EMPTY_FORM);
      await afterWrite();
    } catch (e) {
      setFailed(true);
      setNotice(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    setNotice(null);
    const input = {
      name: form.name,
      dose: form.dose,
      times: form.times,
      startDate: form.start,
      endDate: form.end,
      notes: form.notes,
    };
    try {
      if (form.uid === null) {
        await healthRepo.createMedication(input);
      } else {
        await healthRepo.updateMedication(form.uid, input);
      }
      setForm(EMPTY_FORM);
      setNotice(t("health.medSaved"));
      await afterWrite();
    } catch (e) {
      setFailed(true);
      setNotice(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const addTime = () => {
    if (timeDraft === "") return;
    if (form.times.includes(timeDraft)) {
      setTimeDraft("");
      return;
    }
    setForm({
      ...form,
      times: [...form.times, timeDraft].sort().slice(0, MAX_MEDICATION_TIMES),
    });
    setTimeDraft("");
  };

  const sectionClass = compact ? "mobile-quick" : "settings-section";
  const headingClass = compact ? "mobile-section-kicker" : "settings-heading";
  const listClass = compact ? "mobile-list" : "budget-list";
  const rowClass = compact ? "mobile-row" : "budget-row";

  return (
    <>
      <div className={sectionClass}>
        <div className="health-card-head">
          <p className={headingClass}>{t("health.todayDoses")}</p>
          <span className="health-inline">
            <label className="health-toggle">
              <input
                type="checkbox"
                checked={remindersOn}
                onChange={(event) =>
                  void toggleReminders(event.currentTarget.checked)
                }
              />
              <span>{t("health.remindersHeading")}</span>
            </label>
            <HelpTip text={t("health.remindersHint")} />
          </span>
        </div>

        {slots.length === 0 ? (
          <EmptyState>{t("health.noDoses")}</EmptyState>
        ) : (
          <ul className={listClass}>
            {slots.map((slot) => (
              <li
                key={`${slot.medicationUid}-${slot.dueAt}`}
                className={rowClass}
              >
                <span className={compact ? "mobile-row-text" : "row-main"}>
                  <span className={compact ? undefined : "row-title"}>
                    <b>
                      {slot.dueAt.slice(11, 16)} · {slot.medicationName}
                    </b>
                  </span>
                  <span className={compact ? "mobile-row-meta" : "row-sub"}>
                    {slot.status === null
                      ? isMissedSlot(slot, localISODateTime(new Date()))
                        ? t("health.statusMissed")
                        : t("health.noDoseAnswer")
                      : t(statusKey(slot.status))}
                  </span>
                </span>
                <span className="row-actions">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={busy || slot.status === "taken"}
                    onClick={() => void answer(slot, "taken")}
                  >
                    {t("health.doseTaken")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={busy || slot.status === "missed"}
                    onClick={() => void answer(slot, "missed")}
                  >
                    {t("health.doseMissed")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={busy || slot.status === "snoozed"}
                    title={
                      slot.status === "snoozed"
                        ? t("health.snoozeOnce")
                        : undefined
                    }
                    onClick={() => void answer(slot, "snoozed")}
                  >
                    {t("health.doseSnooze")}
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}

        {missed > 0 ? (
          <p className="health-note">
            {t("health.notRecorded", { count: String(missed) })}
          </p>
        ) : null}
      </div>

      <div className={sectionClass}>
        <div className="health-card-head">
          <p className={headingClass}>{t("health.medsHeading")}</p>
          <HelpTip text={t("health.medsHint")} />
        </div>

        {medications.length === 0 ? (
          <EmptyState>{t("health.noMeds")}</EmptyState>
        ) : (
          <ul className={listClass}>
            {medications.map((medication) => (
              <li key={medication.uid} className={rowClass}>
                <span className={compact ? "mobile-row-text" : "row-main"}>
                  <span className={compact ? undefined : "row-title"}>
                    <b>{medication.name}</b>
                    {medication.dose === "" ? null : ` · ${medication.dose}`}
                  </span>
                  <span className={compact ? "mobile-row-meta" : "row-sub"}>
                    {parseMedicationTimes(medication.times).join(", ")}
                    {medication.start_date === "" && medication.end_date === ""
                      ? ""
                      : ` · ${medication.start_date || "…"} → ${medication.end_date || "…"}`}
                  </span>
                </span>
                <span className="row-actions">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={busy}
                    onClick={() => edit(medication)}
                  >
                    {t("health.medEdit")}
                  </button>
                  <ConfirmButton
                    what={medication.name}
                    className="btn btn-ghost"
                    disabled={busy}
                    onConfirm={() => remove(medication.uid)}
                  >
                    {t("health.medRemove")}
                  </ConfirmButton>
                </span>
              </li>
            ))}
          </ul>
        )}

        <div className="health-entry-form">
          <label className="health-field health-field-grow">
            <span className="health-field-label">{t("health.medName")}</span>
            <input
              className="input"
              type="text"
              maxLength={MAX_MEDICATION_NAME}
              value={form.name}
              onChange={(event) =>
                setForm({ ...form, name: event.currentTarget.value })
              }
            />
          </label>
          <label className="health-field">
            <span className="health-field-label">{t("health.medDose")}</span>
            <input
              className="input"
              type="text"
              maxLength={MAX_MEDICATION_DOSE}
              placeholder={t("health.medDosePlaceholder")}
              value={form.dose}
              onChange={(event) =>
                setForm({ ...form, dose: event.currentTarget.value })
              }
            />
          </label>
        </div>

        <div className="health-field">
          <span className="health-field-label">
            {t("health.medTimes")}
            <HelpTip text={t("health.medTimesHint")} />
          </span>
          <div className="health-chips">
            {form.times.map((time) => (
              <button
                key={time}
                type="button"
                className="health-chip"
                aria-label={`${t("health.medRemove")} ${time}`}
                onClick={() =>
                  setForm({
                    ...form,
                    times: form.times.filter((held) => held !== time),
                  })
                }
              >
                {time} ×
              </button>
            ))}
          </div>
          <div className="health-inline">
            <input
              className="input"
              type="time"
              value={timeDraft}
              aria-label={t("health.medAddTime")}
              onChange={(event) => setTimeDraft(event.currentTarget.value)}
            />
            <button
              type="button"
              className="btn btn-ghost"
              disabled={
                timeDraft === "" || form.times.length >= MAX_MEDICATION_TIMES
              }
              onClick={addTime}
            >
              <IconPlus className="icon" />
              {t("health.medAddTime")}
            </button>
          </div>
        </div>

        <div className="health-entry-form">
          <label className="health-field">
            <span className="health-field-label">{t("health.medStart")}</span>
            <input
              className="input"
              type="date"
              value={form.start}
              onChange={(event) =>
                setForm({ ...form, start: event.currentTarget.value })
              }
            />
          </label>
          <label className="health-field">
            <span className="health-field-label">{t("health.medEnd")}</span>
            <input
              className="input"
              type="date"
              value={form.end}
              onChange={(event) =>
                setForm({ ...form, end: event.currentTarget.value })
              }
            />
          </label>
          <label className="health-field health-field-grow">
            <span className="health-field-label">{t("health.medNotes")}</span>
            <input
              className="input"
              type="text"
              maxLength={MAX_MEDICATION_NOTES}
              value={form.notes}
              onChange={(event) =>
                setForm({ ...form, notes: event.currentTarget.value })
              }
            />
          </label>
        </div>

        <div className="health-inline">
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || form.name.trim() === ""}
            onClick={() => void save()}
          >
            {t("health.medSave")}
          </button>
          {form.uid === null ? null : (
            <button
              type="button"
              className="btn btn-ghost"
              disabled={busy}
              onClick={() => setForm(EMPTY_FORM)}
            >
              {t("health.medCancel")}
            </button>
          )}
        </div>

        {notice === null ? null : (
          <p
            className={failed ? "health-note health-note-warn" : "health-note"}
            role={failed ? "alert" : "status"}
          >
            {notice}
          </p>
        )}
      </div>
    </>
  );
}

/** The logged status as its label's key. */
function statusKey(status: MedicationDoseRow["status"]): MessageKey {
  return status === "taken"
    ? "health.statusTaken"
    : status === "snoozed"
      ? "health.statusSnoozed"
      : "health.statusMissed";
}

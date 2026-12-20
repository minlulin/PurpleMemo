// The phone Settings' Backup & restore section: export the same archive the
// desktop makes to a file the user picks with the system save screen, and
// import a backup file (plain .zip or password-protected .pmbk) through the
// same engine, safeguards and pre-import safety copy the desktop uses.

import { useEffect, useRef, useState } from "react";
import { backupRepo, settingsRepo } from "../../data/app.ts";
import {
  backupFileName,
  backupMimeType,
  exportBackupOnPhone,
  type MobileBackupOutcome,
} from "../../lib/android-backup.ts";
import {
  type BackupSummary,
  MAX_BACKUP_ARCHIVE_BYTES,
  MAX_ENCRYPTED_BACKUP_BYTES,
} from "../../lib/backup.ts";
import {
  ENCRYPTED_BACKUP_EXTENSION,
  isEncryptedBackup,
  MIN_BACKUP_PASSWORD_LENGTH,
} from "../../lib/backupContainer.ts";
import {
  describeBackupAge,
  type LastBackupRecord,
} from "../../lib/backupHistory.ts";
import { localISODateTime, todayLocal } from "../../lib/dates.ts";
import { errText } from "../../lib/errors.ts";
import { formatDateTime, formatNumber } from "../../lib/format.ts";
import { Dialog } from "../Dialog.tsx";
import { HelpTip } from "../HelpTip.tsx";
import { useToast } from "../Toast.tsx";
import { useLocale, useT } from "../useTranslation.ts";

export function MobileBackupCard() {
  const t = useT();
  const locale = useLocale();
  const toast = useToast();
  const [lastBackup, setLastBackup] = useState<
    LastBackupRecord | null | undefined
  >(undefined);
  const [exportBusy, setExportBusy] = useState(false);
  const [importBusy, setImportBusy] = useState(false);
  const [passwordBackup, setPasswordBackup] = useState(false);
  const [backupPassword, setBackupPassword] = useState("");
  const [backupPasswordConfirm, setBackupPasswordConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [lockedFile, setLockedFile] = useState<Uint8Array | null>(null);
  const [importPassword, setImportPassword] = useState("");
  const [pending, setPending] = useState<{
    bytes: Uint8Array;
    summary: BackupSummary;
  } | null>(null);
  const busyRef = useRef(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    settingsRepo
      .getLastBackup()
      .then((record) => {
        if (!cancelled) setLastBackup(record);
      })
      .catch(() => {
        if (!cancelled) setLastBackup(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const closePasswordDialog = () => {
    if (importBusy) return;
    setLockedFile(null);
    setImportPassword("");
    setError(null);
  };

  const closeConfirmDialog = () => {
    if (importBusy) return;
    setPending(null);
    setError(null);
  };

  const exportNow = async () => {
    if (busyRef.current) return;
    setError(null);
    // Same plain refusal words and order as the desktop Settings form.
    if (passwordBackup && backupPassword !== backupPasswordConfirm) {
      setError(t("settings.passwordMismatch"));
      setBackupPassword("");
      setBackupPasswordConfirm("");
      return;
    }
    if (passwordBackup && backupPassword === "") {
      setError(t("settings.passwordRequired"));
      setBackupPasswordConfirm("");
      return;
    }
    if (passwordBackup && backupPassword.length < MIN_BACKUP_PASSWORD_LENGTH) {
      setError(
        t("settings.passwordTooShort", { min: MIN_BACKUP_PASSWORD_LENGTH }),
      );
      setBackupPasswordConfirm("");
      return;
    }
    const password = passwordBackup ? backupPassword : undefined;
    busyRef.current = true;
    setExportBusy(true);
    try {
      let exported: Awaited<ReturnType<typeof backupRepo.exportBackup>>;
      try {
        exported = await backupRepo.exportBackup(password);
      } catch (e) {
        setError(errText(e));
        return;
      }
      let outcome: MobileBackupOutcome;
      try {
        outcome = await exportBackupOnPhone({
          name: backupFileName(exported.encrypted, todayLocal()),
          mimeType: backupMimeType(exported.encrypted),
          bytes: exported.bytes,
        });
      } catch {
        setError(t("mobile.settings.backupFailed"));
        return;
      }
      if (outcome === "unavailable") {
        setError(t("mobile.settings.backupUnavailable"));
        return;
      }
      if (outcome === "failed") {
        setError(t("mobile.settings.backupFailed"));
        return;
      }
      if (outcome === "cancelled") return;
      const record: LastBackupRecord = {
        at: exported.summary.exportedAt,
        rows: exported.summary.rowCount,
        photos: exported.summary.photoCount,
      };
      try {
        await settingsRepo.setLastBackup(record);
      } catch {
        // The archive is saved either way; the age line is best-effort.
      }
      setLastBackup(record);
      toast.success(
        t(
          exported.encrypted
            ? "mobile.settings.backupSavedEncrypted"
            : "mobile.settings.backupSaved",
          {
            rows: exported.summary.rowCount,
            photos: exported.summary.photoCount,
          },
        ),
      );
    } finally {
      busyRef.current = false;
      setExportBusy(false);
      // The password was for this one attempt only, whatever its outcome.
      setBackupPassword("");
      setBackupPasswordConfirm("");
    }
  };

  const onPickFile = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    setError(null);
    setPending(null);
    setLockedFile(null);
    setImportPassword("");
    if (file.size > MAX_ENCRYPTED_BACKUP_BYTES) {
      setError(t("settings.tooLarge", { limit: MAX_ENCRYPTED_BACKUP_BYTES }));
      return;
    }
    setImportBusy(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (isEncryptedBackup(bytes)) {
        setLockedFile(bytes);
        return;
      }
      if (bytes.byteLength > MAX_BACKUP_ARCHIVE_BYTES) {
        setError(t("settings.tooLarge", { limit: MAX_BACKUP_ARCHIVE_BYTES }));
        return;
      }
      const { summary, inner } = await backupRepo.inspectBackup(bytes);
      setPending({ bytes: inner, summary });
    } catch (e) {
      setError(errText(e));
    } finally {
      setImportBusy(false);
    }
  };

  const unlockPicked = async () => {
    if (lockedFile === null || busyRef.current) return;
    busyRef.current = true;
    setImportBusy(true);
    setError(null);
    try {
      const { summary, inner } = await backupRepo.inspectBackup(
        lockedFile,
        importPassword,
      );
      setLockedFile(null);
      setPending({ bytes: inner, summary });
    } catch (e) {
      setError(errText(e));
    } finally {
      setImportPassword("");
      busyRef.current = false;
      setImportBusy(false);
    }
  };

  const confirmImport = async () => {
    if (pending === null || busyRef.current) return;
    busyRef.current = true;
    setImportBusy(true);
    setError(null);
    try {
      // Before anything is deleted, copy what is about to be gone. A failure
      // here cancels the import and leaves the data untouched.
      await backupRepo.saveSafetyCopy(localISODateTime(new Date()));
      const result = await backupRepo.importBackup(pending.bytes);
      setPending(null);
      toast.success(
        t("mobile.settings.backupImported", {
          rows: result.rows,
          photos: result.photos,
        }),
      );
      // The imported backup carries its own settings (theme, PIN, …), so the
      // app re-boots from the database instead of trusting live state.
      window.setTimeout(() => window.location.reload(), 900);
    } catch (e) {
      setError(errText(e));
      setImportBusy(false);
    } finally {
      busyRef.current = false;
    }
  };

  const backupHistory =
    lastBackup === null || lastBackup === undefined
      ? null
      : (() => {
          const described = describeBackupAge(locale, lastBackup.at);
          return described === null
            ? null
            : { ...described, record: lastBackup };
        })();
  const importLabel =
    importBusy && pending === null && lockedFile === null
      ? t("settings.importing")
      : t("settings.importBackup");

  return (
    <>
      <div className="mobile-section-head">
        <h2 className="mobile-section-title">{t("settings.backupTitle")}</h2>
        <HelpTip text={t("mobile.settings.backupHint")} />
      </div>
      <div className="mobile-card">
        {backupHistory !== null ? (
          <p className="mobile-row-meta">
            {t("settings.lastBackupAge", {
              age: backupHistory.age,
              date: formatDateTime(locale, backupHistory.record.at),
              rows: formatNumber(locale, backupHistory.record.rows),
              photos: formatNumber(locale, backupHistory.record.photos),
            })}
          </p>
        ) : lastBackup === null ? (
          <p className="mobile-row-meta">{t("settings.lastBackupNever")}</p>
        ) : null}
        {error !== null && pending === null && lockedFile === null ? (
          <p className="mobile-error" role="alert">
            {error}
          </p>
        ) : null}
        <label className="check-label">
          <input
            type="checkbox"
            checked={passwordBackup}
            disabled={exportBusy || importBusy}
            onChange={(event) => {
              setPasswordBackup(event.currentTarget.checked);
              setBackupPassword("");
              setBackupPasswordConfirm("");
            }}
          />{" "}
          {t("settings.protectBackup", { ext: ENCRYPTED_BACKUP_EXTENSION })}
        </label>
        {!passwordBackup ? (
          <p className="alert alert-warn" role="status">
            {t("mobile.settings.backupPlainWarning")}
          </p>
        ) : null}
        {passwordBackup ? (
          <>
            <label className="mobile-field">
              <span>{t("settings.backupPassword")}</span>
              <input
                className="input"
                type="password"
                autoComplete="new-password"
                value={backupPassword}
                disabled={exportBusy}
                onChange={(event) =>
                  setBackupPassword(event.currentTarget.value)
                }
              />
            </label>
            <label className="mobile-field">
              <span>{t("settings.confirmBackupPassword")}</span>
              <input
                className="input"
                type="password"
                autoComplete="new-password"
                value={backupPasswordConfirm}
                disabled={exportBusy}
                onChange={(event) =>
                  setBackupPasswordConfirm(event.currentTarget.value)
                }
              />
            </label>
          </>
        ) : null}
        <div className="mobile-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={exportBusy || importBusy}
            onClick={() => void exportNow()}
          >
            {exportBusy ? t("settings.exporting") : t("settings.exportBackup")}
          </button>
          <button
            type="button"
            className="btn"
            disabled={exportBusy || importBusy}
            onClick={() => fileRef.current?.click()}
          >
            {importLabel}
          </button>
        </div>
        <input
          ref={fileRef}
          type="file"
          hidden
          accept=".zip,.pmbk,application/zip,application/vnd.purplememo.backup"
          onChange={(event) => {
            const files = event.currentTarget.files;
            event.currentTarget.value = "";
            void onPickFile(files);
          }}
        />
      </div>

      {lockedFile !== null ? (
        <Dialog
          sheet
          labelledBy="mobile-backup-password-title"
          onClose={closePasswordDialog}
          locked={importBusy}
        >
          <h2 className="editor-title" id="mobile-backup-password-title">
            {t("mobile.settings.backupPasswordTitle")}
          </h2>
          <label className="mobile-field">
            <span>{t("settings.backupPassword")}</span>
            <input
              className="input"
              type="password"
              autoComplete="current-password"
              value={importPassword}
              disabled={importBusy}
              onChange={(event) => setImportPassword(event.currentTarget.value)}
            />
          </label>
          {error !== null ? (
            <p className="mobile-error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-ghost"
              disabled={importBusy}
              onClick={closePasswordDialog}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={importBusy || importPassword === ""}
              onClick={() => void unlockPicked()}
            >
              {importBusy ? t("common.checking") : t("settings.openBackup")}
            </button>
          </div>
        </Dialog>
      ) : null}

      {pending !== null ? (
        <Dialog
          sheet
          labelledBy="mobile-backup-confirm-title"
          onClose={closeConfirmDialog}
          locked={importBusy}
        >
          <h2 className="editor-title" id="mobile-backup-confirm-title">
            {t("mobile.settings.backupConfirmTitle")}
          </h2>
          <p className="muted">
            {t("settings.summary", {
              date: formatDateTime(locale, pending.summary.exportedAt),
              rows: formatNumber(locale, pending.summary.rowCount),
              tables: formatNumber(locale, pending.summary.tableCount),
              photos: formatNumber(locale, pending.summary.photoCount),
            })}
          </p>
          {error !== null ? (
            <p className="mobile-error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-ghost"
              disabled={importBusy}
              onClick={closeConfirmDialog}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={importBusy}
              onClick={() => void confirmImport()}
            >
              {importBusy ? t("settings.importing") : t("settings.replaceAll")}
            </button>
          </div>
        </Dialog>
      ) : null}
    </>
  );
}

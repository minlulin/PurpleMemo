// Quick-capture dialog, shared by the desktop shell and the Android shell.
// The shell owns the state and the write; this is the one dialog markup so the
// two platforms cannot drift apart.

import { Dialog } from "./Dialog.tsx";
import { HelpTip } from "./HelpTip.tsx";
import { IconClose, IconSpinner } from "./icons.tsx";
import { QuickAddChips, type QuickAddState } from "./QuickAddChips.tsx";
import { useT } from "./useTranslation.ts";

export interface CaptureDialogProps {
  /** Set while the dialog is open. */
  open: boolean;
  text: string;
  error: string | null;
  capturing: boolean;
  quick: QuickAddState;
  onText: (value: string) => void;
  onSubmit: () => void;
  onClose: () => void;
}

export function CaptureDialog({
  open,
  text,
  error,
  capturing,
  quick,
  onText,
  onSubmit,
  onClose,
}: CaptureDialogProps) {
  const t = useT();
  if (!open) return null;
  return (
    <Dialog
      labelledBy="capture-title"
      className="vault-narrow"
      onClose={onClose}
    >
      <div className="modal-head">
        <h2 className="side-heading" id="capture-title">
          {t("capture.title")}
        </h2>
        <HelpTip text={t("capture.hint")} />
        <button
          type="button"
          className="btn btn-icon"
          aria-label={t("capture.close")}
          title={t("common.close")}
          // biome-ignore lint/a11y/noAutofocus: the dialog's first stop
          autoFocus
          onClick={onClose}
        >
          <IconClose className="icon" />
        </button>
      </div>
      <form
        className="entry-form"
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
      >
        <label>
          {t("capture.label")}
          <textarea
            className="input"
            rows={4}
            aria-label={t("capture.aria")}
            placeholder={t("capture.placeholder")}
            value={text}
            onChange={(e) => onText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                onSubmit();
              }
            }}
          />
          <QuickAddChips parts={quick.parts} onRemove={quick.dismiss} />
        </label>
        {error ? (
          <p className="alert alert-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="editor-actions">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={capturing}
          >
            {capturing && <IconSpinner className="icon" />}
            {capturing ? t("capture.capturing") : t("capture.submit")}
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={capturing}
            onClick={onClose}
          >
            {t("common.cancel")}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

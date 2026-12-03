// A section's instruction text, folded behind a small "?" in its header.
//
// The owner decision: the app carried a lot of inline instructional copy and
// the UI read as machine-written. Hints now live one tap away; the caller
// places the button at the top-right of the section it explains.
//
// One component for desktop and phone on purpose: it is a real <button> with
// an accessible name, and the popup is the shared `Dialog` — scrim, Escape,
// backdrop click, focus trap and focus return all come from there rather than
// being reimplemented per platform.

import { useId, useState } from "react";
import { Dialog } from "./Dialog.tsx";
import { IconClose, IconHelp } from "./icons.tsx";
import { useT } from "./useTranslation.ts";

interface HelpTipProps {
  /** The instruction text, already translated by the caller. */
  text: string;
  /** Optional heading for the popup; the shared Help label is used without it. */
  title?: string;
}

export function HelpTip({ text, title }: HelpTipProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const titleId = useId();

  return (
    <>
      <button
        type="button"
        className="btn btn-icon help-tip"
        aria-label={t("help.label")}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <IconHelp className="icon" />
      </button>
      {open && (
        <Dialog
          labelledBy={titleId}
          onClose={() => setOpen(false)}
          className="help-tip-modal"
        >
          <div className="dash-card-head">
            <h3 className="settings-heading" id={titleId}>
              {title ?? t("help.label")}
            </h3>
            <button
              type="button"
              className="btn btn-icon"
              aria-label={t("common.close")}
              onClick={() => setOpen(false)}
            >
              <IconClose className="icon" />
            </button>
          </div>
          <p className="muted help-tip-text">{text}</p>
        </Dialog>
      )}
    </>
  );
}

// Shared empty state (P4 polish): one consistent look — a soft box icon plus
// centered muted text — replacing the ad-hoc `<p className="muted">` empty
// placeholders that pages used to scatter.

import type { ReactNode } from "react";
import { IconBox } from "./icons.tsx";

interface EmptyStateProps {
  children: ReactNode;
  /** Optional action that takes the reader to the section where they can act. */
  actionLabel?: string;
  onAction?: () => void;
}

export function EmptyState({
  children,
  actionLabel,
  onAction,
}: EmptyStateProps) {
  return (
    <div className="empty-state">
      <IconBox className="icon empty-state-icon" />
      <p>{children}</p>
      {actionLabel !== undefined && onAction !== undefined ? (
        <button
          type="button"
          className="btn empty-state-action"
          onClick={onAction}
        >
          {actionLabel}
        </button>
      ) : null}
    </div>
  );
}

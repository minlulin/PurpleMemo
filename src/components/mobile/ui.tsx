// Shared phone layout pieces (Phase 2). Every phone screen builds on these so
// the layout stays one system: a page body, titled sections, figure tiles, a
// segmented control, a bottom sheet and a loading skeleton.
// Styling lives in `src/styles/mobile.css`; no literal values here.

import { type ReactNode, useId } from "react";
import { HelpTip } from "../HelpTip.tsx";
import { IconClose } from "../icons.tsx";
import { useT } from "../useTranslation.ts";

/** The page body inside the shell's scroll area. */
export function MobileScreen({ children }: { children: ReactNode }) {
  return <section className="mobile-page">{children}</section>;
}

/**
 * A titled group of content. The section title is a real heading, so the
 * screen's title in the app bar is never repeated inside the page, and an
 * optional hint becomes the "?" button in the heading row.
 */
export function MobileSection({
  title,
  hint,
  badge,
  children,
}: {
  title: string;
  hint?: string;
  badge?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="mobile-section">
      <div className="mobile-section-head">
        <h2 className="mobile-section-title">{title}</h2>
        {badge === undefined && hint === undefined ? null : (
          <div className="mobile-section-tools">
            {badge}
            {hint !== undefined ? <HelpTip text={hint} /> : null}
          </div>
        )}
      </div>
      {children}
    </section>
  );
}

/** The two-column grid that holds figure tiles. */
export function MobileStatGrid({ children }: { children: ReactNode }) {
  return <div className="mobile-stat-grid">{children}</div>;
}

/** One compact figure tile: a label above its value. `wide` spans both columns. */
export function MobileStat({
  label,
  value,
  wide = false,
}: {
  label: string;
  value: string;
  wide?: boolean;
}) {
  return (
    <div className={wide ? "mobile-stat is-wide" : "mobile-stat"}>
      <span className="mobile-stat-label">{label}</span>
      <span className="mobile-stat-value figure">{value}</span>
    </div>
  );
}

/**
 * A segmented control: two or more choices in one pill, the active one filled.
 * Material 3's replacement for a row of toggle buttons or a dropdown when the
 * choices are few and always visible.
 */
export function MobileSegmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  /** Accessible name of the whole group. */
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <fieldset className="mobile-segmented" aria-label={label}>
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            className={active ? "mobile-segment is-active" : "mobile-segment"}
            aria-pressed={active}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        );
      })}
    </fieldset>
  );
}

/**
 * A bottom sheet inside the phone shell: a scrim and a panel that rises from
 * the bottom edge, for content that belongs to the current screen (filters,
 * pickers) rather than a separate page. Mirrors the More sheet's shape.
 */
export function MobileSheet({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const t = useT();
  const titleId = useId();
  return (
    <>
      <button
        type="button"
        className="mobile-sheet-scrim"
        aria-label={t("common.close")}
        onClick={onClose}
      />
      <div
        className="mobile-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className="mobile-sheet-head">
          <h2 className="mobile-sheet-title" id={titleId}>
            {title}
          </h2>
          <button
            type="button"
            className="mobile-icon-btn"
            aria-label={t("common.close")}
            onClick={onClose}
          >
            <IconClose className="icon" />
          </button>
        </div>
        {children}
      </div>
    </>
  );
}

const SKELETON_ROWS = ["a", "b", "c", "d", "e", "f"] as const;

/**
 * Placeholder rows while a list loads: the list's own shape in neutral bars,
 * so the screen does not jump when the data arrives.
 */
export function MobileSkeletonList({ rows = 4 }: { rows?: number }) {
  const t = useT();
  return (
    <div
      className="mobile-skeleton"
      role="status"
      aria-label={t("common.loading")}
    >
      {SKELETON_ROWS.slice(0, rows).map((key) => (
        <span key={key} className="mobile-skeleton-row" aria-hidden="true" />
      ))}
    </div>
  );
}

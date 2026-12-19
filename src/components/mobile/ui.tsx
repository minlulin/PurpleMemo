// Shared phone layout pieces (Phase 2). Every phone screen builds on these so
// the layout stays one system: a page body, titled sections and figure tiles.
// Styling lives in `src/styles/mobile.css`; no literal values here.

import type { ReactNode } from "react";
import { HelpTip } from "../HelpTip.tsx";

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

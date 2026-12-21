// P3f More page: overflow navigation for the secondary sections. The sidebar
// keeps seven top-level items plus search (Phase 4); everything else lives
// here, with one line that says what the section holds.

import {
  IconBusiness,
  IconContacts,
  IconDownload,
  IconGallery,
  IconHabits,
  IconHealth,
  IconInbox,
  IconJournal,
  IconLoans,
  IconMemories,
  IconMore,
  IconSettings,
  IconTrash,
  IconVault,
} from "../components/icons.tsx";
import { useT } from "../components/useTranslation.ts";
import type { MessageKey } from "../lib/i18n.ts";
import type { PageKey } from "../lib/navigation.ts";

const SECONDARY_PAGES: {
  key: PageKey;
  label: MessageKey;
  blurb: MessageKey;
}[] = [
  { key: "inbox", label: "nav.inbox", blurb: "nav.blurb.inbox" },
  { key: "journal", label: "nav.journal", blurb: "nav.blurb.journal" },
  { key: "habits", label: "nav.habits", blurb: "nav.blurb.habits" },
  { key: "health", label: "nav.health", blurb: "nav.blurb.health" },
  { key: "business", label: "nav.business", blurb: "nav.blurb.business" },
  { key: "loans", label: "nav.loans", blurb: "nav.blurb.loans" },
  { key: "contacts", label: "nav.contacts", blurb: "nav.blurb.contacts" },
  { key: "memories", label: "nav.memories", blurb: "nav.blurb.memories" },
  { key: "gallery", label: "nav.gallery", blurb: "nav.blurb.gallery" },
  { key: "vault", label: "nav.vault", blurb: "nav.blurb.vault" },
  { key: "trash", label: "nav.trash", blurb: "nav.blurb.trash" },
  { key: "exports", label: "nav.exports", blurb: "nav.blurb.exports" },
  { key: "settings", label: "nav.settings", blurb: "nav.blurb.settings" },
];

const PAGE_ICONS: Partial<Record<PageKey, typeof IconHabits>> = {
  inbox: IconInbox,
  journal: IconJournal,
  habits: IconHabits,
  health: IconHealth,
  business: IconBusiness,
  loans: IconLoans,
  contacts: IconContacts,
  memories: IconMemories,
  gallery: IconGallery,
  vault: IconVault,
  trash: IconTrash,
  exports: IconDownload,
  settings: IconSettings,
};

export default function MorePage({
  onNavigate,
}: {
  onNavigate: (key: PageKey) => void;
}) {
  const t = useT();
  return (
    <div className="budget-page">
      <header className="page-header">
        <div className="page-header-main">
          <div className="page-title-row">
            <span className="page-icon-badge">
              <IconMore className="icon" />
            </span>
            <div>
              {/* Same words as the sidebar item that opens it (`nav.more`). */}
              <h2 className="editor-title">{t("nav.more")}</h2>
            </div>
          </div>
        </div>
      </header>

      <div className="more-grid">
        {SECONDARY_PAGES.map((p) => {
          const Icon = PAGE_ICONS[p.key] ?? IconMore;
          return (
            <button
              key={p.key}
              type="button"
              className="more-card"
              onClick={() => onNavigate(p.key)}
            >
              <span className="more-card-icon">
                <Icon className="icon" />
              </span>
              <span className="more-card-body">
                <span className="more-card-title">{t(p.label)}</span>
                <span className="more-card-blurb">{t(p.blurb)}</span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

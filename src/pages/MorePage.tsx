// P3f More page: overflow navigation for the secondary sections. The sidebar
// keeps seven top-level items plus search (Phase 4); everything else lives
// here, with one line that says what the section holds.

import {
  IconBusiness,
  IconContacts,
  IconDownload,
  IconGallery,
  IconHabits,
  IconInbox,
  IconJournal,
  IconLoans,
  IconMemories,
  IconMore,
  IconSettings,
  IconTrash,
  IconVault,
} from "../components/icons.tsx";
import type { PageKey } from "../lib/navigation.ts";

export const SECONDARY_PAGES: {
  key: PageKey;
  label: string;
  blurb: string;
}[] = [
  { key: "inbox", label: "Inbox", blurb: "Quick capture, sorted later" },
  { key: "journal", label: "Journal", blurb: "One entry per day" },
  { key: "habits", label: "Habits", blurb: "Daily logs and streaks" },
  { key: "health", label: "Health", blurb: "Medicines and appointments" },
  { key: "business", label: "Business", blurb: "Jobs, shops and payments" },
  { key: "loans", label: "Loans", blurb: "What is owed, and to whom" },
  { key: "contacts", label: "Address book", blurb: "Contacts and birthdays" },
  { key: "memories", label: "Memories", blurb: "Date-based entries" },
  { key: "gallery", label: "Gallery", blurb: "Photos linked to your data" },
  { key: "vault", label: "Vault", blurb: "Password-protected secrets" },
  { key: "trash", label: "Trash", blurb: "Deleted items you can restore" },
  {
    key: "exports",
    label: "Exports",
    blurb: "Markdown, CSV and vCard archive",
  },
  { key: "settings", label: "Settings", blurb: "Theme, PIN, key export" },
];

const PAGE_ICONS: Partial<Record<PageKey, typeof IconHabits>> = {
  inbox: IconInbox,
  journal: IconJournal,
  habits: IconHabits,
  health: IconHabits,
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
              <h2 className="editor-title">All tools</h2>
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
                <span className="more-card-title">{p.label}</span>
                <span className="more-card-blurb">{p.blurb}</span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

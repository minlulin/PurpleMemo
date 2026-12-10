// The catalogues, assembled.
//
// One file per subject next to this one, each holding its English keys; the
// matching Burmese keys sit in `<subject>.my.ts` beside it and are merged in
// `myCatalogues.ts`, which is imported ON DEMAND (audit M7) — an English
// install never downloads or parses the Burmese half. `en` is the typed source
// of truth, and each `my*` record must cover every one of its keys or it does
// not compile. The merge follows catalogue order, which nothing reads.

import { enBudget } from "./budget.ts";
import { enBusiness } from "./business.ts";
import { enCalendar } from "./calendar.ts";
import { enCapture } from "./capture.ts";
import { enCommon } from "./common.ts";
import { enContacts } from "./contacts.ts";
import { enDashboard } from "./dashboard.ts";
import { enDates } from "./dates.ts";
import { enDocuments } from "./documents.ts";
import { enExports } from "./exports.ts";
import { enGallery } from "./gallery.ts";
import { enHabits } from "./habits.ts";
import { enHealth } from "./health.ts";
import { enImport } from "./import.ts";
import { enInbox } from "./inbox.ts";
import { enJournal } from "./journal.ts";
import { enLinkPicker } from "./link-picker.ts";
import { enLinks } from "./links.ts";
import { enLoans } from "./loans.ts";
import { enLock } from "./lock.ts";
import { enMemories } from "./memories.ts";
import { enMobile } from "./mobile.ts";
import { enMyanmar } from "./myanmar.ts";
import { enNav } from "./nav.ts";
import { enNotes } from "./notes.ts";
import { enOnboarding } from "./onboarding.ts";
import { enPairing } from "./pairing.ts";
import { enRefusal } from "./refusal.ts";
import { enReminders } from "./reminders.ts";
import { enReset } from "./reset.ts";
import { enRust } from "./rust.ts";
import { enSearch } from "./search.ts";
import { enSettings } from "./settings.ts";
import { enShell } from "./shell.ts";
import { enShopping } from "./shopping.ts";
import { enTasks } from "./tasks.ts";
import { enTemplates } from "./templates.ts";
import { enTrash } from "./trash.ts";
import { enVault } from "./vault.ts";
import { enVoice } from "./voice.ts";
import { enWater } from "./water.ts";
import { enWidgets } from "./widgets.ts";

export const en = {
  ...enCommon,
  ...enShell,
  ...enNav,
  ...enSettings,
  ...enRust,
  ...enMobile,
  ...enPairing,
  ...enReminders,
  ...enCapture,
  ...enSearch,
  ...enLock,
  ...enInbox,
  ...enRefusal,
  ...enTrash,
  ...enNotes,
  ...enDocuments,
  ...enTasks,
  ...enDashboard,
  ...enReset,
  ...enLinkPicker,
  ...enLinks,
  ...enImport,
  ...enContacts,
  ...enBusiness,
  ...enLoans,
  ...enHabits,
  ...enShopping,
  ...enGallery,
  ...enJournal,
  ...enMemories,
  ...enExports,
  ...enDates,
  ...enOnboarding,
  ...enVault,
  ...enBudget,
  ...enCalendar,
  ...enWater,
  ...enHealth,
  ...enTemplates,
  ...enMyanmar,
  ...enWidgets,
  ...enVoice,
} as const;

export type MessageKey = keyof typeof en;

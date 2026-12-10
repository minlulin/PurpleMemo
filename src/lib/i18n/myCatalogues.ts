// The Burmese half of the catalogue, in its own chunk (audit M7).
//
// Loaded on demand by `loadLocaleCatalogue("my")` in `lib/i18n.ts`, so an
// English install never downloads or parses it.

import { myBudget } from "./budget.my.ts";
import { myBusiness } from "./business.my.ts";
import { myCalendar } from "./calendar.my.ts";
import { myCapture } from "./capture.my.ts";
import type { MessageKey } from "./catalogues.ts";
import { myCommon } from "./common.my.ts";
import { myContacts } from "./contacts.my.ts";
import { myDashboard } from "./dashboard.my.ts";
import { myDates } from "./dates.my.ts";
import { myDocuments } from "./documents.my.ts";
import { myExports } from "./exports.my.ts";
import { myGallery } from "./gallery.my.ts";
import { myHabits } from "./habits.my.ts";
import { myHealth } from "./health.my.ts";
import { myImport } from "./import.my.ts";
import { myInbox } from "./inbox.my.ts";
import { myJournal } from "./journal.my.ts";
import { myLinkPicker } from "./link-picker.my.ts";
import { myLinks } from "./links.my.ts";
import { myLoans } from "./loans.my.ts";
import { myLock } from "./lock.my.ts";
import { myMemories } from "./memories.my.ts";
import { myMobile } from "./mobile.my.ts";
import { myMyanmar } from "./myanmar.my.ts";
import { myNav } from "./nav.my.ts";
import { myNotes } from "./notes.my.ts";
import { myOnboarding } from "./onboarding.my.ts";
import { myPairing } from "./pairing.my.ts";
import { myRefusal } from "./refusal.my.ts";
import { myReminders } from "./reminders.my.ts";
import { myReset } from "./reset.my.ts";
import { myRust } from "./rust.my.ts";
import { mySearch } from "./search.my.ts";
import { mySettings } from "./settings.my.ts";
import { myShell } from "./shell.my.ts";
import { myShopping } from "./shopping.my.ts";
import { myTasks } from "./tasks.my.ts";
import { myTemplates } from "./templates.my.ts";
import { myTrash } from "./trash.my.ts";
import { myVault } from "./vault.my.ts";
import { myVoice } from "./voice.my.ts";
import { myWater } from "./water.my.ts";
import { myWidgets } from "./widgets.my.ts";

export const my: Record<MessageKey, string> = {
  ...myBudget,
  ...myBusiness,
  ...myCalendar,
  ...myCapture,
  ...myCommon,
  ...myContacts,
  ...myDashboard,
  ...myDates,
  ...myDocuments,
  ...myExports,
  ...myGallery,
  ...myHabits,
  ...myHealth,
  ...myImport,
  ...myInbox,
  ...myJournal,
  ...myLinkPicker,
  ...myLinks,
  ...myLoans,
  ...myLock,
  ...myMemories,
  ...myMobile,
  ...myMyanmar,
  ...myNav,
  ...myNotes,
  ...myOnboarding,
  ...myPairing,
  ...myRefusal,
  ...myReminders,
  ...myReset,
  ...myRust,
  ...mySearch,
  ...mySettings,
  ...myShell,
  ...myShopping,
  ...myTasks,
  ...myTemplates,
  ...myTrash,
  ...myVault,
  ...myVoice,
  ...myWater,
  ...myWidgets,
};

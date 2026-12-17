// The phone's screens, one module per domain in `components/mobile/`.
//
// This file is their one public path: `MobileShell.tsx` imports every screen
// from here, so which module holds one is this folder's business.
//
// Rules live in `lib/mobileShell.ts` / `lib/mobileSearch.ts`; the screens are
// the wiring over the shared repositories, which are the same ones the desktop
// pages use. Nothing there mints identity — `createNote` / `createTask` /
// `addItem` do that, so a record typed on the phone is as sync-ready as one
// typed on the desktop.
//

export { BudgetScreen, EntryCompose } from "./mobile/budget.tsx";
export { BusinessScreen, JobCompose, ShopCompose } from "./mobile/business.tsx";
export { CalendarScreen } from "./mobile/calendar.tsx";
export { DashboardScreen } from "./mobile/dashboard.tsx";
export { HabitsScreen } from "./mobile/habits.tsx";
export { HealthScreen } from "./mobile/health.tsx";
export { InboxScreen } from "./mobile/inbox.tsx";
export { JournalScreen } from "./mobile/journal.tsx";
export { LoanCompose, LoansScreen } from "./mobile/loans.tsx";
export { MemoriesScreen } from "./mobile/memories.tsx";
export { NoteCompose, NoteReaderScreen, NotesScreen } from "./mobile/notes.tsx";
export { RemindersPanel } from "./mobile/reminders.tsx";
export { MobileSearch } from "./mobile/search.tsx";
export { SettingsScreen } from "./mobile/settings.tsx";
export { ShoppingItemCompose, ShoppingScreen } from "./mobile/shopping.tsx";
export { TaskCompose, TasksScreen } from "./mobile/tasks.tsx";
export { TrashScreen } from "./mobile/trash.tsx";
export { VaultScreen } from "./mobile/vault.tsx";
export { WaterSetupScreen } from "./mobile/water.tsx";

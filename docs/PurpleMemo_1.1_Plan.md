> **Proposal (2026-12-24):** written the day after 1.0.0 published. Nothing here
> is approved or started. It is a menu for the owner to cut down.

# Purple Memo 1.1 — proposed scope

## 1. Where the project stands after 1.0.0

Purple Memo 1.0.0 is a single-user, offline, encrypted notebook and
life/money manager: Tauri 2 desktop (Windows x64, signed, in-app updates) and a
sideloaded Android companion (arm64-v8a, Android 8.0+), schema v28, sync
protocol v2 over LAN pairing, English and Burmese, four themes (Purple Dark,
Purple Light, OLED Black, Ember).

What is already strong:

- **Notes**: Markdown, `[[wiki links]]` with backlinks, templates, note
  history (last 10 versions), voice notes, page photos, PNG redaction, a
  search index that keeps Burmese syllables whole, filters and saved searches.
- **Life**: tasks and reminders with daily/weekly/monthly repeat, habits with
  schedules and measurable targets, journal, memories, calendar, health check-in
  (mood/energy/sleep) with heatmap, medicines and dose reminders, water tracker.
- **Money**: wallets with kinds and transfers, income/expense, splits, entry
  rules, category plans with rollover, standing bills with drafts, limits,
  recurring payments, business jobs, loans.
- **Other modules**: contacts with CSV/vCard import, shopping lists, gallery,
  vault (AES-256-GCM), trash, readable exports, backups (`.zip` / encrypted
  `.pmbk`) and separate key export.
- **Phone**: share sheet intake, quick capture, biometric unlock, two
  home-screen panels, LAN sync to the desktop.
- **Discipline**: a fail-closed local gate (`npm run verify`), frozen old
  databases migrated on every run, honest disclosures where a feature is not
  measured.

What is open or deferred (stated in our own docs):

| Open item | Where it is recorded |
|---|---|
| OCR of page photos and speech-to-text are **unmeasured**; the UI says so | `scripts/ocr-report.mjs`, `scripts/transcription-report.mjs`, RELEASE_NOTES 0.6/0.7 |
| No water home-screen widget | RELEASE_NOTES 0.7 |
| Page redaction is PNG-only | RELEASE_NOTES 0.6, 0.8, 0.9 |
| Phone has no backup, no export, no updater; one phone at a time | README, RELEASE_NOTES 0.6 |
| Sync starts only on a tap on the phone (no automatic sync) | README, ANDROID_DESIGN §5 |
| No rendered-component tests (gate forbids `*.test.tsx` until jsdom lands) | `docs/GATE_LIMITS.md` |
| No runtime accessibility check; forced-colors only checked by eye | `docs/GATE_LIMITS.md` |
| Phone UI phases 1–5 not yet viewed on a device; owner device checklist open | `docs/ANDROID_BUILD_TODO.md` |
| Android is compiled, not exercised; two-device sync proven on loopback only | `docs/GATE_LIMITS.md` |
| Linux and macOS: source only, no artifact | README |
| Reminders are device-local; timezone change needs an app restart | ANDROID_BUILD_TODO |

## 2. What the top personal apps do (research, 2025–2026)

Sources at the end. Short reading:

- **Obsidian**: local Markdown, wiki-links, backlinks *and unlinked mentions*,
  Daily Notes, templates, **Bases** (database views over notes), widgets.
- **Things 3**: the best task workflow — Today, This Evening, Upcoming,
  Anytime, Someday; repeating tasks/projects; tags; rich widgets.
- **TickTick**: tasks + calendar + habits + focus timer + broad widgets.
- **Todoist**: natural-language quick add ("pay rent tomorrow 9am"), flexible
  recurring dates, location reminders.
- **Capacities / Anytype**: linked objects with properties, backlinks, daily
  notes, templates, **local-first and end-to-end encrypted** (Anytype),
  sidebar widgets, Markdown/CSV import and export.
- **Bear**: clean Markdown, heading links, **OCR search over images/PDF**,
  polished export.
- **Day One / Apple Journal**: journal prompts and templates, streaks and
  writing insights, state-of-mind connected to health, rich media entries.
- **Apple Notes / Samsung Notes**: document scanning with text search,
  handwriting, lock.
- **Craft**: daily notes with tasks attached to their source context.

**Table stakes in 2026**: quick capture, full-text search, tags/folders,
attachments, sync that feels automatic, a working export/backup path,
repeating notes/tasks, widgets, OCR on scanned pages, conflict-safe history.

**Where Purple Memo already wins**: every app above is either a notebook *or*
a task app; the research found **no top personal app with native budgeting
and money tracking**. Purple Memo's life + money in one encrypted local
database is a real difference. Privacy is a differentiator, not a table stake:
most apps are cloud-first, and a lock screen is not encryption.

**Where Purple Memo is behind the table stakes**:

1. Scan/photo text is not actually searchable until OCR ships (the column and
   card exist; the engine does not).
2. Sync needs a manual tap; top apps sync without the user thinking about it.
3. Task capture is plain: no dates/times parsed from text, repeat is only four
   fixed choices, no tags or priority, no Upcoming/Someday views.
4. Money has no statement import — a budget that cannot read a bank CSV asks
   the user to type every row.
5. Phone home screen has two panels but no water panel; no update notice.

## 3. Proposed 1.1 theme: "finish the seams, then remove the friction"

1.1 is a minor release. It may move schema to v29 (additive) and, only if
fields travel between devices, sync protocol to v3. Keep the 1.0 promise
untouched: one library, no account, no cloud, forward-only schema, honest
refusals.

### Headline A — Scanned pages and voice notes become searchable (offline)

**Status (2026-12-24): desktop path done; phone and real samples open.** The
Windows built-in reader (`Windows.Media.Ocr`) is wired behind the seam
(`src-tauri/src/ocr.rs`, `ocr_status` / `ocr_recognize`, `src/lib/ocr.ts`), and
the first measurement is recorded in [`OCR_MEASUREMENT.md`](OCR_MEASUREMENT.md):
100.0% character and word accuracy on two rendered English samples, en-US
recognizer only; photographed paper and Burmese are not measured. Android has
no reader and says so. The last desktop acceptance item is closed: the gate
proves page text lands in the search index and is cleared when its page link
is removed or its photo deleted
(`page_text_is_indexed_and_cleared_when_the_page_is_removed` in
`src-tauri/src/db/tests.rs`, and the page-text tests in `src/lib/ocr.test.ts`
over real SQLite with the schema's own triggers). The wipe runs inside
`galleryRepo.removeRef` and `galleryRepo.deletePhoto`, not as a separate step
callers must remember.

The schema column `notes.ocr_text`, the search index and the UI card already
exist. Only the engine is missing.

- **OCR first, because it is reachable offline with no download.** Windows has
  `Windows.Media.Ocr` built in; Android has ML Kit text recognition, bundled in
  the APK for Latin and Myanmar if the size is acceptable. One Rust command
  seam (`ocr_status` / `ocr_recognize`) lets `src/lib/ocr.ts` see one
  interface on both.
- **Measure before promising.** Run `scripts/ocr-report.mjs` on real page
  photos per language and record the result in the release notes. Ship the
  languages that pass; the card stays honest for the rest.
- **Speech-to-text stays out unless measured.** A 0.6–2.5 GB model is not an
  app download. Keep `voice.speechUnavailable` as written.
- Done when: a page photo's text is found by normal search on desktop and
  phone, a Burmese page is not promised unless measured, and the gate has a
  test that OCR text lands in the index and is wiped when the page is removed.

### Headline B — Sync without a tap (still LAN only)

- **Automatic sync while both devices are open on the same network.** The
  desktop listener already holds the paired port while the app runs; the phone
  gets a short foreground/back-off loop (and a "sync when I open the app"
  trigger). No relay, no cloud, no new protocol message: the phone still starts
  every exchange with the existing sealed envelopes.
- **Visible state**: "synced 2 min ago", "3 changes waiting", "desktop not
  found on this network — try Sync now". A switch to keep manual-only.
- **Close the two-device gap**: one real Wi-Fi run on the Redmi with a captive
  portal or sleeping phone; record it in `docs/GATE_LIMITS.md`.
- Done when: two devices converge with no tap within the chosen interval, a
  refused or missing peer says why, and protocol stays v2 if no wire change is
  needed.

### Headline C — Capture faster

- **Natural-language quick capture**: type `Pay rent 25000 tomorrow 9am #bills`
  in the capture box and get a task with due date/time, an expense draft with
  amount, and a tag — with a preview row the user confirms before save
  (Todoist-style, but offline and rule-based, no model).
- **Richer task fields**: repeat every N days / chosen weekdays / monthly on a
  day, with an end date; task tags and a priority; an **Upcoming** grouping
  next to Today. This is a schema change (v29) and must sync.
- **One-tap Today**: a "Today's note" button that opens or creates today's
  journal entry, as Obsidian Daily Notes and Craft do.
- Done when: the parse table is covered by unit tests, an unrecognised word
  stays plain text, no capture writes without confirmation, and a task with a
  new repeat rule syncs and fires on the phone.

### Finish list (small, each independent)

1. **Water home-screen widget** — deferred since 0.7; needs one action and one
   drawing surface.
2. **Phone update notice** — a Settings row that checks the GitHub release on
   tap and opens the APK link in the browser (still sideload, no silent
   install).
3. **Bank CSV import for Budget** — map columns, preview, then apply existing
   `entry_rules` to suggest categories; nothing is written until confirmed;
   duplicates by date+amount+description are refused.
4. **JPEG page redaction** — re-encode in Rust (or keep PNG-only and say so in
   1.1 notes; decide before building).
5. **Rendered-component test runner** — add jsdom and testing-library, remove
   the "no `*.test.tsx`" gate rule, and move the Dialog focus trap, Escape
   handling and toast focus rules from source-shape tests to real ones.
6. **Phone UI device pass** — view phases 1–5 on the Redmi and record it; close
   the owner checklist in `docs/ANDROID_BUILD_TODO.md`.
7. **Unlinked mentions** (Obsidian/Bear parity) — in the note reader, list
   notes that mention this note's name without a `[[link]]`. Read-only, no
   schema change.
8. **Backup nudge** — desktop backs up on a schedule to a chosen folder (a
   second, automatic copy; the manual export stays). Only if scope is left.

### Explicitly not in 1.1

- **No cloud AI, no accounts, no hosted relay.** Every top app now sells AI;
  ours is offline by promise. An optional on-device model can be studied in
  1.2 after a measurement, as a separate module, never as a default.
- No new module, no new theme, no navigation rework.
- No app-store distribution, no phone updater that installs silently.
- No rewrite of sync protocol; v2 stays the wire unless a new synced column
  forces v3 (then both devices update, as in 1.0).

## 4. Suggested order

| Wave | Work | Gate |
|---|---|---|
| 0 | Close 1.0 device checklist; fix what it finds | patch 1.0.x only if data-loss/crash |
| 1 | Headline A (OCR seam + measurement) | tests + OCR report + notes |
| 2 | Headline C (capture parse, schema v29, repeats, Today note) | migrations, sync allowlist, i18n both locales |
| 3 | Headline B (auto sync + two-device proof) | harness, device run, GATE_LIMITS updated |
| 4 | Finish list in the order above | each with its own check |
| 5 | Version 1.1.0, RELEASE_NOTES "Not in this release", `verify:release` | schema v29 named in notes, protocol number stated |

Keep the 1.0 rule: a feature waits for 1.1, so a 1.0.x can always be cut from
a known-good tree. No new dependency unless a headline needs it; any new one
(jsdom, testing-library, ML Kit binding) is pinned and audited like the rest.

## 5. Open questions for the owner

1. Which two headlines? A + B is the smallest risk; A + C adds the most visible
   value but moves schema to v29.
2. Is ML Kit's APK size acceptable for the phone app? If not, OCR is
   desktop-only first, and the phone says so.
3. Does 1.1 include a way to report a problem (a link to GitHub issues in
   Settings)? 1.0 still has no support line.
4. Bank CSV import: which banks' CSV shapes must work (KBZ, CB, AYA, Wave)?
   The mapping needs one real sample per bank, not a guess.

## 6. Sources

- Obsidian core plugins, Bases, widgets: <https://help.obsidian.md/plugins>, <https://help.obsidian.md/bases>, <https://obsidian.md/help/widgets>
- Things 3 scheduling, repeating tasks, widgets: <https://culturedcode.com/things/support/articles/2803579>, <https://culturedcode.com/things/support/articles/2803564>
- TickTick notes, habits, widgets: <https://help.ticktick.com/articles/7055780476358754304>, <https://help.ticktick.com/articles/7055781878401335296>, <https://help.ticktick.com/articles/7055780404896202752>
- Todoist features and reminders: <https://www.todoist.com/features>, <https://www.todoist.com/help/todoist/features/introduction-to-reminders-9PezfU>
- Capacities daily notes and templates: <https://docs.capacities.io/reference/dates-and-daily-notes>, <https://docs.capacities.io/reference/templates>
- Anytype links, sync/security, templates: <https://doc.anytype.io/anytype/create/links>, <https://doc.anytype.io/anytype/data/sync-and-backup>
- Bear links/backlinks and OCR/security FAQ: <https://bear.app/faq/how-to-use-the-info-panel-table-of-contents-and-backlinks-in-bear>, <https://bear.app/faq/how-to-encrypt-lock-notes-with-bear>
- Day One templates and encryption: <https://dayoneapp.com/guides/tips-and-tutorials/templates>, <https://dayoneapp.com/guides/day-one-sync/end-to-end-encryption-faq>
- Apple Notes and Journal: <https://support.apple.com/guide/iphone/add-links-iph908d1558b/ios>, <https://support.apple.com/guide/iphone/journal-for-your-wellbeing-iph7b79617d5/ios>
- Craft daily notes and tasks: <https://support.craft.do/en/plan-and-do/daily-notes>, <https://support.craft.do/en/plan-and-do/tasks>
- Google Keep features: <https://workspace.google.com/products/keep/>
- Samsung Notes features: <https://www.samsung.com/us/support/answer/ANS10001384>

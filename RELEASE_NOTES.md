# Purple Memo 1.0.0

> These notes describe 1.0.0, the first release under the 1.0 promise. The
database is schema v28. Pairing and sync speak protocol v2, which is not
compatible with a 0.9.0 device: **update both devices** before pairing them.

## New in 1.0.0

### Honest screens and clear words

False empty states wait for data to load; a failed load says so with a try
again button on every desktop page and on the phone. Health and Budget gained
day navigation and per-section failures. Every new screen string is translated
into Burmese.

### Navigation and accessibility

FAB actions replace the menu history entry so Back never lands on a closed
menu; leaving a compose form asks before discarding; the note reader returns
to the tab it came from; opened inbox captures open their saved target. Dialogs
move focus to their first control, toasts stay ten seconds and pause on hover or
focus, and the More sheet traps focus.

### Checks and release gates

The release gate now requires a fresh Android artefact, checks JNI bridge
method names, fails a missing signing key when the release flag is set, and
requires expiry dates on accepted advisories. Pairing and sync speak one
protocol number, v2, on the QR code, the pairing request and every sealed
message: a device on the old version is refused in plain words — update
both — before any code is spent.

### Not in this release

No new module or dependency. Speech-to-text and OCR stay unmeasured. The
Android APK is built and signed at release time; its SHA-256 is in *Verify your
download* below.

## New in 0.9.0

Nothing new is added in this release. The work below closes gaps in behaviour
that already ships.

### Failure messages now speak both languages

Every refusal a person can meet on the main screens now comes from the
translated catalogue. This release moves the remaining hard-coded English
messages in the Health, Vault, Gallery and Contacts paths onto keyed refusals,
each with a Burmese line. A Burmese user now sees a failure in Burmese on those
screens too, and a test fails the gate when a Burmese line carries an English
word.

### Screen-reader guard for the two editors

The Notes and Journal preview no longer announces every keystroke; that fix
shipped in 0.8.0. This release adds a test that fails the gate if either page
gains a live preview region, renders a second hidden status region, or stops
using the shared settled-message hook.

### Checks and cleanup

- The last "unfinished build" text (`budget.viewTodo`) is removed from both
  catalogues and from the Budget page.
- Dependency pins were re-checked and deliberately left unchanged. The release
  ships on the same versions as 0.8.0.
- The release procedure now includes a first-hour plan for a broken release and
  the checksum steps for the phone app (`docs/RELEASE.md`).

### Not in this release

Speech-to-text and OCR stay unmeasured, so no language is promised. There is no
water home-screen widget, page redaction stays PNG-only, and no new theme,
module or navigation section is added.

## New in 0.8.0

### The keyboard does more

- **Move between sections** with `Ctrl+1` to `Ctrl+7`, and open Settings
  with `Ctrl+,`. `Ctrl+[` and `Ctrl+]` step back and forward.
- **Start something new** with `Ctrl+N` (note), `Ctrl+Shift+T` (task),
  `Ctrl+Shift+E` (expense) and `Ctrl+Shift+J` (today's journal).
  `Ctrl+K` opens search and `Ctrl+Shift+M` captures from anywhere.
- **Walk a list** with `↑`/`↓` or `j`/`k`, open the row with `Enter`,
  select a task or shopping item with `Space`, and delete with `Delete` —
  which asks first and moves the row to Trash. This works in Notes,
  Tasks, Shopping and Contacts.
- **Write faster**: `Ctrl+S` saves, `Ctrl+P` shows or hides the preview,
  `Ctrl+B` is bold, `Ctrl+I` is italic, and `Ctrl+Shift+L` inserts a
  link. In Notes, `Ctrl+E` switches between writing and reading.
- Press `?` to see every shortcut in one list. A shortcut never fires
  while you are typing, and never behind an open dialog.

### Fixes and hardening

- Dates show in one format on every screen, and a stored date that
  cannot be read shows nothing instead of a wrong day.
- A draft that stops saving says so, instead of losing the words
  silently.
- Every desktop page now names itself in the window title and keeps a
  readable heading in High Contrast mode.
- The build gate checks more of what a release depends on: the signing
  key, the dependency advisory list with an expiry for each accepted
  entry, the generated Android manifest, screen text lookups, and the
  test suite's own logs kept out of a real install.

## New in 0.7.0

Notes and journal entries can link to each other: write `[[Note name]]`
and the link opens that note; a name with no note yet offers to create
one, and a name shared by several notes asks instead of guessing.
Every note also shows its backlinks — the notes and journal entries
that link to it. The link is plain text in the body, so phone sync
needed no new table.

The interface got a clean-up pass in the design language of top apps:
explanations and instructions moved behind the "?" help buttons
instead of sitting on the screen, page subtitle taglines are gone,
technical terms in Settings became plain words, decoration (glow,
card shine, icon wells) was removed, the phone gained Material depth
with flat rows, and the desktop sidebar shrank from nineteen items
to seven plus search. Themes went from seven to three — Purple Dark,
Purple Light and OLED Black — plus a new Ember theme; a stored
Midnight, Forest, Sepia or Clean White choice now opens as Purple
Dark.

The sections below describe the 0.6.0 feature set this release builds
on.

Purple Memo is a personal offline notebook and life/money manager for one
person — notes, journal, tasks and reminders, budget and business tracking,
contacts, and a photo library, in a single encrypted local database.

0.6.0 added five more themes, fingerprint or face unlock on the phone, a
pairing that survives the panel closing, a line in Settings that tells you when
you last backed up, a water tracker with a daily goal and reminders, habit
schedules — daily, chosen weekdays, a weekly target or a measurable amount —
a search you can narrow with plain words and keep for later, text shared into
the app from any other app, a Today list that opens the Dashboard with what the
day asks, and a Calendar that gathers a month at a glance. Nothing you already
have is rewritten: this build **moves to schema v28**, and the
migrations add the new water table, four contact fields, six habit columns, a
synced identity for quick captures, a table for saved searches, a rebuilt
notes index that keeps Burmese words whole, a wallet model — a kind and an
opening balance for every wallet, plus money moved between wallets — and
standing bills, which draft what they owe and write nothing until you approve
the draft, entry rules that prefill the entry form, one payment split
across categories, and a monthly plan for each category: a target to keep
to, an unspent difference carried into the next month when you ask for it,
a save-by date spread into a monthly amount, and money moved between two
plans without writing an entry, and a health module kept for the days when
the body is the thing worth noting: a 30-second mood, energy and sleep
check-in with a heatmap of the weeks behind it, a medicine list with reminders
that log a dose when you answer them, and a short list of health notes on the
journal day (see *Scope and compatibility*).

## Install the phone app

`app-universal-release.apk` is for **arm64-v8a** phones running **Android 8.0
(API 26) or newer**. It is not on any app store: copy it to the phone and open
it, allowing "install unknown apps" for the file manager you use. It is signed
with the same key as 0.3.0, so installing it over a previous release keeps the
phone's data. A phone still carrying a debug build has to uninstall it first —
Android refuses an APK signed by a different key.

The phone never contacts GitHub and has **no automatic updates** — a new
release is a new APK you install by hand. **Settings → Diagnostics** on the
phone names the version it is running.

The phone has **no backup or export of its own** — its safety net is the
desktop. Sync with the desktop before a factory reset: a reset loses the
phone's device-local reminders and settings outright.

## Five new themes

The appearance picker now offers seven: the **Dark** and **Light** you had,
plus **OLED** (true black for OLED panels), **Midnight**, **Forest**, **Sepia**
and **Clean**. Both the phone and the desktop offer all seven, and each machine
remembers its own choice.

Every text pair in all seven themes is checked against WCAG AA, and focus rings
against 3:1, by a test that fails the build — a new palette cannot ship with a
label you cannot read, and a later tweak to a colour cannot quietly dim one.

## Fingerprint or face unlock on the phone

A phone with an enrolled fingerprint or face can now open Purple Memo without
typing the PIN.

- **Off by default.** Turn it on in the phone's Settings → *Fingerprint or face
  unlock*, which asks for your current PIN first. If the phone has no sensor,
  nothing enrolled, or no PIN set, the row says which of those it is rather
  than offering a switch that cannot work.
- **The PIN is still the root unlock.** The prompt sits beside the PIN on the
  lock screen; "Use PIN" is always there, cancelling it is silent (you chose
  the PIN, and that is a valid choice), and the forgot-PIN screen never offers
  it. A lockout or a refused fingerprint says so and leaves the PIN in charge.
- It is a setting about *this handset's sensor*, so it never travels in a
  backup and a restore cannot switch it on for another phone.

## Sync: a pairing that lasts

In 0.3.0 every sync needed a fresh code from the desktop. Now the phone
remembers the address of the desktop it paired with, and the desktop keeps a
window up that only that pinned phone can use — tap **Sync now** on the phone
and it connects. Nothing about the trust changes: the pairing key, not the
address, is what proves the desktop, so a wrong or moved address can only fail
to connect.

### What stays listening, and what that means

**While Purple Memo is running, the desktop keeps its pairing port bound on
your local network.** That is how the phone syncs without a code, and it is
on by default — the setting is **Settings → Paired phone → Let my paired phone
stay connected**.

- The port answers only envelopes sealed under your pairing key. A desktop with
  no paired phone refuses everything; the standing window has no code to hand
  out; a phone you removed is refused before its key is looked at.
- It stays bound while the notebook is **locked**, while the app is in the
  background, and while the window is hidden in the tray — a locked notebook is
  still a radio. Anything else on the network can see that a port is open, and
  nothing else can read or write.
- Turn the switch **off** and the desktop goes back to listening only while a
  pairing code is on screen. A factory reset closes the port either way.

**If you are upgrading, this arrives switched on.** The setting did not exist
in 0.3.0, and a missing setting means on, so 0.4.0 starts holding the port open
as soon as it runs. If you would rather the desktop listen only while you are
pairing, open Settings → Paired phone and turn it off — it takes effect
immediately, with no restart.

Also in this section:

- **One phone at a time.** Pairing a second phone is refused until you
  **Forget this phone**; the phone's own **Forget this desktop** does the same
  from the other side. Both remove the pin, the remembered address and the
  replay records in one step, and tell you how many undelivered changes they
  would drop before they drop them.
- **The desktop's replay floor survives a restart.** The highest counter it has
  accepted from your phone is kept on disk per pairing, so a restart neither
  re-opens an older envelope nor refuses the phone's next one — a second sync
  used to fail on exactly that. This is the desktop's side of the check: the
  phone's own guard for incoming envelopes lives in memory and starts fresh
  when the phone app restarts.
- **Still local.** No relay, no account, no cloud, and every exchange still
  starts with a tap on the phone — this changes how long the desktop listens,
  not who starts a sync.

## Backups: knowing when you last made one

**Settings → Backup** now records the last successful export this machine made
and shows how long ago it was, with the rows and photos it holds. Until the
first one it says so plainly, and once a backup is more than 30 days old the
line turns into a warning — the point of a backup is that it is recent.

The record describes files on *this* machine, so it is not carried in an
archive and a restore never inherits another computer's timestamp.

The archive itself is unchanged: every data table and photo into one `.zip`,
or a password-protected `.pmbk` (PBKDF2-SHA256 600,000 iterations,
AES-256-GCM). The 112 MiB photo allowance and the 128 MiB archive cap still
apply, and the database key is still **not** in the archive — export it
separately from **Settings → Key export**.

## Water: a daily goal you can actually reach

The Dashboard now carries a glass that fills as you drink, one tap to add your
cup, and a small row of the last seven days against the goal.

- **The goal is your body weight in kilograms × 35 ml**, rounded to the nearest
  100 ml. A **hot climate** setting adds 15%, and a manual goal always wins over
the formula. Until a weight or a goal is set the card invites setup instead of
showing a number that means nothing.
- **Reminders follow your pace, not the clock.** The next one is due one
  interval after your last drink (or your wake window's start), only inside the
  wake window, and never once the goal is met. The interval, the wake window,
  the cup size and a switch to turn reminders off are all in Settings → Water.
- **The phone uses the OS alarm clock**, so a reminder still arrives with the
  app closed or Dozed. A reminder already due is shown once, not repeatedly.
- **Every drink is a row in the new `water_logs` table**, so it syncs to the
  desktop like the rest of the ledger, and it is carried in backups. The
  settings themselves (weight, goal, wake window) are a preference of the
  machine you set them on, like the theme: they do not sync to the other
  device, though they are carried in that machine's own backups.

## Search: narrow with words, keep what you find

The search box now understands a few plain words that narrow a search without
any special syntax to learn: `tag:` for a note's tag, `has:photo`, `is:overdue`
for a task past its due date, `before:` and `after:` for a date, and `type:` for
one kind of record. They compose with ordinary text, and a word the search does
not recognise stays ordinary text instead of causing an error.

- A search you use often can be **saved by name** and appears beside the search
  box on both the desktop and the phone. Renaming or removing one travels
  between the two devices with the rest of your sync.
- Matches are **highlighted** in the results, whole words at a time, and a
  Burmese word is never split mid-syllable.
- Burmese search itself is fixed: the notes index used to break a word into
  bare consonant fragments, so a short word matched unrelated notes. It now
  keeps a Burmese syllable together, with no change to the index size and no
  special case for English accents (`cafe` still finds `café`).

## Share into Purple Memo, Today, and the Calendar

- **Share → Purple Memo.** Text shared from another app arrives in the inbox as
  an ordinary capture. The phone offers Purple Memo in its share sheet for
  plain text, and the share waits until the notebook is unlocked, so nothing is
  written behind the lock screen. A share longer than 32 KiB keeps its
  beginning, and the capture says so.
- **Today's list.** The top of the Dashboard now answers "what does today ask?"
  in one place — tasks due, habits still due, reminders for the day and
  captures waiting to be sorted — and the phone shows the same as a row of
  counts.
- **The Calendar.** A month at a glance, with that day's records listed beneath
  it, today ringed, and holidays and full moons marked. It is on the desktop
  and on the phone.

## Upgrades tested against real old databases

The test suite now carries four databases written by released versions —
0.1.0, 0.1.1, 0.2.0 and 0.5.0 — and migrates a copy of each on every run of the
local gate. So the upgrade path from those releases is exercised against the file
that release actually produced, not a hand-built approximation, and a test
fails if the committed fixtures are ever modified instead of copied.

## Fixes

- A second sync no longer fails after Purple Memo restarts: the desktop keeps
  its accepted-counter floor on disk, so it does not refuse the phone's next
  envelope.
- Sync and pairing failures report the reason instead of a bare
  `[object Object]`, and a refusal names the setting or the screen that fixes
  it.
- Two Burmese theme labels corrected.
- Pairing codes and key fingerprints are grouped for reading aloud and for
  comparing two screens.

## Verify your download

Four files come with this release: the Windows installer, its updater
signature file (`.sig`), `latest.json`, and the Android APK. The `.sig` file
and `latest.json` are for the app's own updater.

**The Windows installer** has an updater signature, but no Microsoft code
signature (Authenticode). Windows may show a SmartScreen warning when you open
it. Compare the SHA-256 of the file you downloaded with the value in the release
body:

```
certutil -hashfile "Purple Memo_1.0.0_x64-setup.exe" SHA256     (Windows)
sha256sum "Purple Memo_1.0.0_x64-setup.exe"                     (Linux, macOS)
```

The 1.0.0 Windows installer is:

```
41D98162 0F13A04F 01D0C6CE 7B0EE3BF 7C5984ED 1F578F5E 6193C881 B748A97C
```

**The phone app** carries no signature you can see in a file manager, so compare
the file you downloaded with the value for `app-universal-release.apk` in the
release body:

```
certutil -hashfile app-universal-release.apk SHA256     (Windows)
sha256sum app-universal-release.apk                     (Linux, macOS)
```

The 1.0.0 phone app is:

```
B5427AA2 BF8827BC CFCB16F7 C9F5FEB7 529DD5BA F99A0AA5 94054995 AA47E2EC
```

Every release since 0.3.0 is signed with the same certificate, fingerprint
`D5F8786D E30C3E81 CE3819EE 0A69858C 30DF4874 34F46BC1 9779DCD4 D63F2089`. An
APK signed by any other certificate refuses to install over the one you have, so a
wrong download fails at install instead of replacing your records.

## Scope and compatibility

- This release publishes the **Windows desktop build** and the **Android APK**.
  Linux and macOS build from source as best-effort only; no artifact is
  published for them.
- The desktop installs its own updates: **Settings → Updates → Check for
  updates**. The phone does not; see above.
- **This release moves to schema v28.** The migrations add the water ledger
  (`water_logs`), four contact fields (`org`, `title`, `nickname`, `photo`,
  filled by a vCard import), six habit columns (`schedule_kind`,
  `schedule_days`, `weekly_target`, `target_amount` on `habits`, `skipped` and
  `amount` on `habit_logs`), a cross-device `uid` on quick captures, and a
  `saved_filters` table for saved searches, the health module's four tables
  (`mood_logs`, `medications`, `medication_doses`, `health_logs` — a daily
  check-in, the medicine list, the doses you answered and the day's health
  notes, all additive), and the text read from a note's page photos
  (`notes.ocr_text` — found by the same search as your typing, and kept on
  this computer only; nothing is uploaded), and a note keeps its own history:
  its last ten earlier versions are kept when you save a change
  (`note_versions`, on this device only, oldest dropped silently); a page can
  be blacked out before it is shared, and the saved page is a new image with
  those pixels replaced rather than a box drawn over the old one (PNG pages
  only, because a JPEG cannot be rewritten without a codec this build does
  not have); the capture table is rebuilt so an
  expense can be its target, and every capture is kept with its id. The notes
  search index is also rebuilt once so Burmese words stay whole — it holds only
  a copy of your notes, so the rebuild loses nothing. The wallet model adds
  `wallets.kind` (cash, mobile money, bank or other),
  `wallets.opening_balance_cents` (what each wallet held when you counted it,
  `0` for every wallet that existed before) and a `transfers` table: money out
  of one wallet and into another, with an optional cash-out fee. A fee is
  written as an ordinary expense row in the sending wallet, so the month's
  spending still adds up, and a wallet's balance is its opening balance plus
  income minus expense plus transfers in minus transfers out. The four seeded
  wallets take their real kinds (Kpay, Wave Money and CB Pay are mobile
  money; Banking is a bank) and every existing wallet opens at `0`, so no
  balance moves until you set one. Standing bills are two new tables: a
  `schedules` row is a bill you pay again and again (rent on the 1st, a
  top-up every Friday) and holds no money — only what the payment should say
  and when it falls due. When the app opens on or after that day, it makes a
  `schedule_drafts` row for every cycle that passed — one draft per missed
  cycle, so a month away owes the month's cycles, not one — and writes that
  as **nothing** until you approve it on Today. Approve writes an ordinary
  expense row (or correct the amount first); skip dismisses it without
  writing money. A **rule** is a word or phrase and the category (and wallet)
  the entry form should start at: type “rent” and the form starts at Rent.
  A rule is a prefill only — it fires while the form is filled in and never
  rewrites an entry you already saved. A **split** writes one payment across
  two or more categories; the parts must add up to the entry's amount, they
  are written with the entry in one batch, and a category report counts the
  parts instead — so the month's spending is unchanged. A **plan** is one
  row per category in `category_targets`: either a monthly target and a
  rollover switch, or a save-by date and its amount, never both. A save-by
  date is spread into a monthly amount (rounded up) over the months left; the
  card shows what is spent of that plan and what is still needed. With
  rollover on, last month's difference carries once — unspent money adds to
  the plan and an overspend reduces it, never below zero and never
  compounded. Moving money between two plans changes the two plans only: no
  entry is written and one plan may not drop to zero. They rewrite and remove
  nothing else. A habit check-in
  keeps `done = 1` and a skip is a row with `done = 0, skipped = 1`, so an
  existing check-in reads the same as before. A dropped money edit, a dropped
  split edit or a cascaded money child now leaves a trace copy in Trash:
  `trash_items.entity_type` gains the money types, so the copy stays on this
  device only and can be restored when its parent records still exist. A
  backup taken by the previous release imports unchanged — the new tables (including the two
  standing-bill tables and `category_targets`) arrive empty and the new contact fields empty,
  without a backup-format bump. Migrations remain
  forward-only: a build older than the database's version refuses to open it,
  and reinstalling an older version does not roll your data back. To go back,
  restore a backup taken before the upgrade.
- Backups restore rows and photos. The database encryption key is never part of
  a backup — export it separately from **Settings → Key export** and keep it
  somewhere safe. If the operating system's credential store loses the key, the
  app refuses to open the database and offers **Restore exported key…**, which
  is why the exported file matters.
- The phone has no backup or export of its own: its records reach safety only
  by syncing to the desktop.
- Rolling the phone back is lossy. There is no in-app downgrade, so it means
  uninstalling — which removes the phone's records, its device-local reminders
  and its settings — then installing the older APK and pairing the fresh
  install to the desktop again. Take a desktop backup first.

## Voice notes, home-screen panels, and words from a recording

Two of these are on the phone's home screen, one is inside a note, and the
fourth is a question this build answers honestly rather than pretending.

- **A voice note lives with its note.** Open a note and the **Voice notes**
  card records through the device's own microphone and keeps the sound with
  that note. A clip is stored exactly like a photo — same content-addressed
  file, same backup, same Trash rules — and it **counts against the same
  112 MiB** as your photos and pages, so the one space line is the whole
  picture. Nothing is uploaded. Deleting a clip deletes its file.
- **Recording works on the phone.** The phone asks Android for the microphone
  the first time you press Record (the app declares the permission; nothing is
  requested at install) and records through the same card the desktop uses. If
  you decline the dialog, or switch the permission off later, the card says the
  device did not allow the microphone and records nothing — it never fails
  silently. Declining affects recording only: playback and deletion keep
  working.
- **Words from speech are not claimed.** Turning a recording into text needs an
  offline speech model of 0.6–2.5 GB, which this build does not ship and will
  not download at install. The card says a speech reader is not installed, and
  offers no button. The measurement that a future build must produce first is
  `scripts/transcription-report.mjs`, and on this machine it prints
  **UNMEASURED** — so **no language is promised, Burmese included**. When a
  reader is installed, the words it hears are appended to the note's own
  device-local text (below its heading, never replacing the page text), and the
  existing search finds them, because that text shares the notes index.
- **Two home-screen panels.** *Today* shows the day's tasks and the habits still
  owed a check-in, one tap each; *New memo* opens the capture box. Both read a
  small summary the app publishes — the database is encrypted, so a launcher
  cannot read it — and **every tap opens Purple Memo first**: a tap logged while
  the app is locked waits, and the write happens only after you unlock. Nothing
  is written from the home screen, and desktop builds have no panels at all.
- **No water panel yet.** A one-tap cup log needs its own action and its own
  drawing surface; rather than half-build it, it is deferred and said so here.
  The Today panel already opens the app, where the water card is one tap away.

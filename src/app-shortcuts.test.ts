// The app shell's global keyboard shortcuts.
//
// These live in a React effect that `node --test` cannot mount, so the bindings
// are pinned by reading the shell source — the same trick `ipc.test.ts` uses on
// the IPC boundary.
//
// Why bother: the shortcut that failed in the installed app was invisible to
// every other check. `Ctrl+Shift+M` was labelled as such in the help overlay,
// and the handler asked for `ctrlKey && metaKey && shiftKey` — a chord no
// desktop keyboard sends, so the branch was dead on the one platform this app
// ships for. Nothing in the suite failed; the button beside it worked fine.
// The rules below are the ones that class of bug breaks.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const APP = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
const NOTES_PAGE = readFileSync(
  new URL("./pages/NotesPage.tsx", import.meta.url),
  "utf8",
);
const TASKS_PAGE = readFileSync(
  new URL("./pages/TasksPage.tsx", import.meta.url),
  "utf8",
);
const BUDGET_PAGE = readFileSync(
  new URL("./pages/BudgetPage.tsx", import.meta.url),
  "utf8",
);
const SHOPPING_PAGE = readFileSync(
  new URL("./pages/ShoppingPage.tsx", import.meta.url),
  "utf8",
);
const CONTACTS_PAGE = readFileSync(
  new URL("./pages/ContactsPage.tsx", import.meta.url),
  "utf8",
);
const LIST_KEYBOARD = readFileSync(
  new URL("./components/ListKeyboard.tsx", import.meta.url),
  "utf8",
);
const LIST_KEYBOARD_LIB = readFileSync(
  new URL("./lib/listKeyboard.ts", import.meta.url),
  "utf8",
);
const JOURNAL_PAGE = readFileSync(
  new URL("./pages/JournalPage.tsx", import.meta.url),
  "utf8",
);
const EDITOR_KEYBOARD = readFileSync(
  new URL("./components/EditorKeyboard.tsx", import.meta.url),
  "utf8",
);
const EDITOR_KEYBOARD_LIB = readFileSync(
  new URL("./lib/editorKeyboard.ts", import.meta.url),
  "utf8",
);

/** The body of the shell's keydown handler, by brace matching. */
function shortcutHandler(): string {
  const start = APP.search(/const onKey = \(e: KeyboardEvent\) => \{/);
  assert.notEqual(start, -1, "the shell's onKey handler is gone");
  const open = APP.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < APP.length; i += 1) {
    if (APP[i] === "{") depth += 1;
    else if (APP[i] === "}") {
      depth -= 1;
      if (depth === 0) return APP.slice(start, i + 1);
    }
  }
  throw new Error("onKey body is not brace-balanced");
}

const HANDLER = shortcutHandler();

test("the capture shortcut fires on Ctrl+Shift+M alone, not a chord", () => {
  const branch = HANDLER.slice(HANDLER.indexOf('key === "m"'));
  assert.ok(branch.length > 0, "no capture shortcut in the handler");
  // The regression: `&&` between the two modifier flags. Ctrl+Meta is Cmd+Ctrl,
  // which nothing sends together on Windows or macOS. Nowhere in the handler
  // may the two flags be ANDed, for any binding.
  assert.doesNotMatch(
    HANDLER,
    /e\.ctrlKey\s*&&\s*e\.metaKey/,
    "a shortcut demands Ctrl AND Meta, so it never fires on desktop",
  );
  assert.match(
    HANDLER,
    /const mod = \(e\.ctrlKey \|\| e\.metaKey\) && !e\.altKey;/,
    "mod must be (Ctrl or Cmd) without Alt, stated once for every branch",
  );
  assert.match(
    HANDLER,
    /mod && e\.shiftKey && key === "m"/,
    "capture must be (Ctrl or Cmd) + Shift",
  );
});

test("the lock shortcut accepts Ctrl OR Cmd, without Shift", () => {
  // Without Shift, so a future Ctrl+Shift+L editor chord cannot lock the app.
  assert.match(HANDLER, /mod && !e\.shiftKey && key === "l"/);
  assert.match(HANDLER, /mod && !e\.shiftKey && key === "k"/);
});

test("Ctrl+K opens the global search dialog", () => {
  assert.match(HANDLER, /key === "k"[\s\S]{0,120}setSearchOpen\(true\)/);
  assert.match(APP, /data-shortcut="Ctrl\+K"[\s\S]{0,250}Search/);
  assert.match(APP, /<GlobalSearchDialog/);
});

test("every shortcut the help overlay lists is handled, and vice versa", () => {
  // `data-shortcut` is what the overlay scrapes, so a label with no handler is
  // a promise the app does not keep, and a handler with no label is a shortcut
  // nobody can find. The seven sidebar sections carry theirs from the nav
  // table itself (`Ctrl+${index + 1}`), so they are pinned separately below;
  // every other binding is a literal label in the shell.
  const labels = [...APP.matchAll(/data-shortcut="([^"]+)"/g)].map(
    (m) => m[1] ?? "",
  );
  const handled: { label: string; key: string }[] = [
    { label: "?", key: "?" },
    { label: "Ctrl+L", key: "l" },
    { label: "Ctrl+K", key: "k" },
    { label: "Ctrl+Shift+M", key: "m" },
    { label: "Ctrl+,", key: "," },
    { label: "Ctrl+[", key: "[" },
    { label: "Ctrl+]", key: "]" },
    { label: "Ctrl+N", key: "n" },
    { label: "Ctrl+Shift+T", key: "t" },
    { label: "Ctrl+Shift+E", key: "e" },
    { label: "Ctrl+Shift+J", key: "j" },
    { label: "Ctrl+Shift+B", key: "b" },
    { label: "Ctrl+Shift+S", key: "s" },
    { label: "Ctrl+R", key: "r" },
    { label: "F5", key: "F5" },
    // Ctrl+E is handled by the Notes page, not the shell; pinned below.
    { label: "Ctrl+E", key: "e" },
    // The list keys are handled by the list pages' shared hook, not the
    // shell; pinned below. Their labels name both spellings of a move.
    { label: "↑ / ↓", key: "ArrowDown" },
    { label: "J / K", key: "j" },
    { label: "Enter", key: "Enter" },
    { label: "Space", key: " " },
    { label: "Delete", key: "Delete" },
    // The editor chords are handled by the writing pages' shared hook,
    // not the shell; pinned below.
    { label: "Ctrl+S", key: "s" },
    { label: "Ctrl+P", key: "p" },
    { label: "Ctrl+Shift+L", key: "l" },
    { label: "Ctrl+B", key: "b" },
    { label: "Ctrl+I", key: "i" },
  ];
  const pageHandled = new Set([
    "Ctrl+E",
    "↑ / ↓",
    "J / K",
    "Enter",
    "Space",
    "Delete",
    "Ctrl+S",
    "Ctrl+P",
    "Ctrl+Shift+L",
    "Ctrl+B",
    "Ctrl+I",
  ]);
  assert.deepEqual(
    [...labels].sort(),
    handled.map((h) => h.label).sort(),
    "the overlay's labels and the handled bindings must be the same set — add both together",
  );
  for (const shortcut of handled) {
    if (pageHandled.has(shortcut.label)) continue;
    // A plain substring, not a regex: `?`, `[` and `]` are the literal keys
    // the handler compares, and building a pattern from them would escape
    // away their meaning.
    assert.ok(
      HANDLER.includes(`key === "${shortcut.key}"`) ||
        HANDLER.includes(`e.key === "${shortcut.key}"`),
      `the overlay lists ${shortcut.label} but the handler never compares that key`,
    );
  }
});

test("Ctrl+1..7 walk the sidebar's own table, and list themselves from it", () => {
  assert.match(
    HANDLER,
    /mod && !e\.shiftKey && \/\^\[1-7\]\$\/\.test\(key\)/,
    "navigation digits must be Ctrl/Cmd+1..7 without Shift",
  );
  assert.match(
    HANDLER,
    /NAV_ITEMS\[Number\(key\) - 1\]/,
    "the digit must index the sidebar table, not a second hardcoded list",
  );
  assert.match(
    APP,
    /data-shortcut=\{`Ctrl\+\$\{index \+ 1\}`\}/,
    "each sidebar button carries its digit, so the overlay lists Ctrl+1..7",
  );
  const navItems = APP.slice(
    APP.indexOf("const NAV_ITEMS"),
    APP.indexOf("];", APP.indexOf("const NAV_ITEMS")),
  );
  assert.equal(
    [...navItems.matchAll(/key: "/g)].length,
    7,
    "Ctrl+1..7 assumes exactly seven sidebar sections",
  );
});

test("navigation, history and create chords reach their shell actions", () => {
  assert.match(HANDLER, /key === ","[\s\S]{0,120}navigate\("settings"\)/);
  assert.match(HANDLER, /key === "\["[\s\S]{0,120}stepHistory\("back"\)/);
  assert.match(HANDLER, /key === "\]"[\s\S]{0,120}stepHistory\("forward"\)/);
  assert.match(HANDLER, /key === "n"[\s\S]{0,120}startCreate\("note"\)/);
  assert.match(
    HANDLER,
    /e\.shiftKey && key === "t"[\s\S]{0,120}startCreate\("task"\)/,
  );
  assert.match(
    HANDLER,
    /e\.shiftKey && key === "e"[\s\S]{0,120}startCreate\("expense"\)/,
  );
  assert.match(
    HANDLER,
    /e\.shiftKey && key === "j"[\s\S]{0,160}openJournalDay\(todayLocal\(\)\)/,
    "Shift+J lands on today's journal through the existing intent",
  );
  assert.match(HANDLER, /e\.shiftKey && key === "b"[\s\S]{0,120}backUpNow\(\)/);
  assert.match(HANDLER, /e\.shiftKey && key === "s"[\s\S]{0,120}syncNow\(\)/);
});

test("create intents are consumed by the pages that own the forms", () => {
  // The shell hands each page its token; the page runs the same flow its own
  // button or form runs, and consumes the token so a revisit creates nothing.
  assert.match(APP, /createIntent\?\.kind === "note"/);
  assert.match(APP, /createIntent\?\.kind === "task"/);
  assert.match(APP, /createIntent\?\.kind === "expense"/);
  assert.match(NOTES_PAGE, /createIntentToken/);
  assert.match(
    NOTES_PAGE,
    /onCreateIntentConsumed\?\.\(p\.createIntentToken\);[\s\S]{0,80}void handleNew\(\)/,
    "Ctrl+N must run the New note button's own create",
  );
  assert.match(TASKS_PAGE, /titleInputRef\.current\?\.focus\(\)/);
  assert.match(BUDGET_PAGE, /amountInputRef\.current\?\.focus\(\)/);
  assert.match(
    BUDGET_PAGE,
    /setKind\("expense"\)/,
    "the expense shortcut must open the form as an expense, not income",
  );
});

test("Ctrl+E is listed, handled on the Notes page, and yields to Shift+E", () => {
  assert.match(APP, /data-shortcut="Ctrl\+E"/);
  assert.match(NOTES_PAGE, /e\.key\.toLowerCase\(\) !== "e"/);
  assert.match(
    NOTES_PAGE,
    /e\.shiftKey\) return;/,
    "Ctrl+Shift+E is new-expense; the view toggle must not also fire",
  );
});

test("backup now is the shared export, loaded lazily out of startup", () => {
  assert.match(
    APP,
    /await import\("\.\/lib\/backupExport\.ts"\)/,
    "the backup module must stay out of the shell's startup graph (M7)",
  );
  assert.match(APP, /exportBackupToFile\(\{/);
  assert.doesNotMatch(
    APP,
    /^import .*backupExport/m,
    "a static backup import would pull the backup module into startup",
  );
});

test("sync now readies the paired phone, or says plainly why not", () => {
  assert.match(APP, /ensurePairedPhoneReachableNow\(\)/);
  assert.match(APP, /outcome === "no-pin"[\s\S]{0,120}shortcuts\.syncNoPhone/);
  assert.match(APP, /outcome === "off"[\s\S]{0,120}shortcuts\.syncOff/);
  assert.match(APP, /shortcuts\.syncReady/);
});

test("refresh remounts the page instead of reloading the WebView", () => {
  assert.match(HANDLER, /e\.key === "F5"/);
  assert.match(HANDLER, /mod && !e\.shiftKey && key === "r"/);
  assert.match(HANDLER, /setRefreshToken\(\(token\) => token \+ 1\)/);
  assert.match(
    APP,
    /key=\{`\$\{page\}:\$\{refreshToken\}`\}/,
    "the refresh token must be part of main's key or nothing remounts",
  );
});

test("a shortcut never fires while the user is typing", () => {
  // Checked before the branches, so a capture shortcut cannot eat a keystroke
  // typed into the capture box itself. Refresh alone is handled earlier —
  // only to swallow the keystroke (below), never to act on it.
  const typing = HANDLER.indexOf("const typing =");
  const typingReturn = HANDLER.indexOf("if (typing) return;");
  assert.ok(typing > -1 && typingReturn > -1, "the typing guard is gone");
  for (const branch of ['e.key === "?"', 'key === "n"', 'key === "1"']) {
    const at = HANDLER.indexOf(branch);
    if (at > -1) {
      assert.ok(
        typingReturn < at,
        `the typing guard must come before the ${branch} branch`,
      );
    }
  }
  assert.ok(
    typingReturn < HANDLER.indexOf("/^[1-7]$/"),
    "navigation digits must sit behind the typing guard",
  );
  assert.match(HANDLER, /target\?\.tagName === "INPUT"/);
  assert.match(HANDLER, /target\?\.tagName === "TEXTAREA"/);
  assert.match(HANDLER, /target\?\.tagName === "SELECT"/);
  assert.match(HANDLER, /target\?\.isContentEditable === true/);
});

test("refresh is swallowed while typing, so the WebView cannot reload", () => {
  // F5/Ctrl+R left alone reloads the app to the lock screen, draft and all.
  // The branch runs before the typing guard returns, always preventDefaults,
  // and only acts when not typing and no dialog is open.
  const refresh = HANDLER.indexOf('e.key === "F5"');
  const typingReturn = HANDLER.indexOf("if (typing) return;");
  assert.ok(refresh > -1 && refresh < typingReturn);
  const branch = HANDLER.slice(refresh, typingReturn);
  assert.match(branch, /e\.preventDefault\(\)/);
  assert.match(branch, /if \(!typing && !dialogOpen\)/);
});

test("global shortcuts do nothing while a dialog is open", () => {
  // No stacking a second dialog, and no navigating or locking out from
  // behind one; Escape/Tab belong to the dialog itself.
  assert.match(
    HANDLER,
    /const dialogOpen = document\.querySelector\("\[role=dialog\]"\) !== null;/,
  );
  const guard = HANDLER.indexOf("if (dialogOpen) return;");
  assert.ok(guard > -1, "the dialog guard is gone");
  assert.ok(
    guard < HANDLER.indexOf('e.key === "?"'),
    "the dialog guard must come before every branch it protects",
  );
});

test("the list keys are handled by the shared hook, on all four list pages", () => {
  // Every key the overlay lists for lists is compared in the pure mapper
  // the hook runs — a listed key with no comparison is a dead promise.
  for (const key of [
    "ArrowDown",
    "ArrowUp",
    "j",
    "k",
    "Enter",
    " ",
    "Delete",
  ]) {
    assert.ok(
      LIST_KEYBOARD_LIB.includes(`case "${key}":`),
      `the overlay lists a list key the mapper never compares: ${key}`,
    );
  }
  for (const [name, page] of [
    ["Notes", NOTES_PAGE],
    ["Tasks", TASKS_PAGE],
    ["Shopping", SHOPPING_PAGE],
    ["Contacts", CONTACTS_PAGE],
  ] as const) {
    assert.match(page, /useListKeyboard\(\{/, `${name} lost its list keys`);
    assert.match(page, /data-kb-cursor=/, `${name} rows carry no cursor`);
    assert.match(page, /is-kb-cursor/, `${name} cursor is not visible`);
    assert.match(
      page,
      /<ListDeleteConfirm/,
      `${name} Delete must summon the confirm question`,
    );
    assert.match(
      page,
      /onDeleteRequest: \(id\) => setPendingDeleteId\(id\)/,
      `${name} Delete must ask, never delete directly`,
    );
  }
  // Space toggles only where done exists: Tasks and Shopping wire it,
  // Notes and Contacts leave it a no-op by omitting the handler.
  assert.match(TASKS_PAGE, /onToggle:/);
  assert.match(SHOPPING_PAGE, /onToggle:/);
  assert.doesNotMatch(NOTES_PAGE, /onToggle:/);
  assert.doesNotMatch(CONTACTS_PAGE, /onToggle:/);
});

test("list keys keep the typing, dialog and confirm guards", () => {
  // Typing: the same four field shapes as the shell, via the shared
  // predicate, checked before any action is mapped.
  assert.match(
    LIST_KEYBOARD,
    /isTypingTarget\(target\?\.tagName, target\?\.isContentEditable\)/,
  );
  for (const tag of ["INPUT", "TEXTAREA", "SELECT"]) {
    assert.ok(LIST_KEYBOARD_LIB.includes(`tagName === "${tag}"`));
  }
  assert.match(LIST_KEYBOARD_LIB, /isContentEditable === true/);
  // No acting behind a dialog.
  assert.match(
    LIST_KEYBOARD,
    /document\.querySelector\("\[role=dialog\]"\) !== null\) return;/,
  );
  // While the delete question is up the list is inert — Delete cannot
  // re-ask it — and Escape answers no.
  const confirmGuard = LIST_KEYBOARD.indexOf("if (page.confirmOpen) {");
  assert.ok(confirmGuard > -1, "the confirm guard is gone");
  assert.ok(
    confirmGuard < LIST_KEYBOARD.indexOf("listKeyAction(e.key, e)"),
    "the confirm guard must come before keys are mapped to actions",
  );
  assert.match(
    LIST_KEYBOARD,
    /e\.key === "Escape"[\s\S]{0,80}page\.onCancelDelete\(\)/,
  );
  // The question is the app's one deletion pattern, already armed, with
  // focus on the safe answer.
  assert.match(LIST_KEYBOARD, /<ConfirmButton\s+startArmed/);
  assert.match(
    LIST_KEYBOARD,
    /buttons\?\.\[buttons\.length - 1\]\?\.focus\(\)/,
  );
});

test("the editor chords are handled by the shared hook, on both writing pages", () => {
  // Every editor key the overlay lists is compared in the pure mapper
  // the hook runs — a listed key with no comparison is a dead promise.
  for (const key of ["s", "p", "l", "b", "i"]) {
    assert.ok(
      EDITOR_KEYBOARD_LIB.includes(`case "${key}":`),
      `the overlay lists an editor key the mapper never compares: ${key}`,
    );
  }
  // Ctrl and Cmd both, never both demanded; Shift exact, so the link
  // chord cannot lock and the shifted shell neighbours fall through.
  assert.match(
    EDITOR_KEYBOARD_LIB,
    /!\(modifiers\.ctrlKey \|\| modifiers\.metaKey\) \|\| modifiers\.altKey/,
  );
  assert.doesNotMatch(EDITOR_KEYBOARD_LIB, /ctrlKey\s*&&\s*.*metaKey/);
  assert.match(
    EDITOR_KEYBOARD_LIB,
    /case "l":\s*return modifiers\.shiftKey \? "link" : null;/,
    "only Ctrl+Shift+L is a link; Ctrl+L stays the shell's lock",
  );
  for (const [name, page] of [
    ["Notes", NOTES_PAGE],
    ["Journal", JOURNAL_PAGE],
  ] as const) {
    assert.match(page, /useEditorKeyboard\(\{/, `${name} lost its editor keys`);
    assert.match(
      page,
      /data-editor-text/,
      `${name} writing field is not marked for the text chords`,
    );
    assert.match(
      page,
      /onSave:[\s\S]{0,80}handleSave\(\)/,
      `${name} Ctrl+S must run the Save button's own path`,
    );
    assert.match(page, /onTogglePreview:/, `${name} lost Ctrl+P`);
    assert.match(page, /onEditContent:/, `${name} lost the text chords`);
  }
  // Notes preview goes through the persisted view-mode writer; the
  // journal hides its preview pane by class, never by unmounting it.
  assert.match(NOTES_PAGE, /changeViewMode\(previewToggleMode\(viewMode\)\)/);
  assert.match(JOURNAL_PAGE, /showPreview \? "" : " mode-edit"/);
});

test("editor chords fire while typing, swallow the WebView's, and yield to dialogs", () => {
  // No typing guard in the hook: writing is exactly when these fire.
  assert.doesNotMatch(
    EDITOR_KEYBOARD,
    /isTypingTarget|tagName === "TEXTAREA"/,
    "the editor hook grew a typing guard — its chords exist for typing",
  );
  // Page scope first, then the swallow, then the dialog and enabled
  // guards: a matched chord on the page never reaches the WebView's
  // save-page or print dialog, and never acts behind a dialog either.
  const scope = EDITOR_KEYBOARD.indexOf(
    "page.rootRef.current?.contains(target)",
  );
  const swallow = EDITOR_KEYBOARD.indexOf("e.preventDefault();");
  const dialog = EDITOR_KEYBOARD.indexOf(
    'document.querySelector("[role=dialog]") !== null',
  );
  const enabled = EDITOR_KEYBOARD.indexOf("if (!page.enabled) return;");
  assert.ok(
    scope > -1 && swallow > scope,
    "scope must come before the swallow",
  );
  assert.ok(dialog > swallow, "the swallow must come before the dialog guard");
  assert.ok(enabled > dialog, "the dialog guard must come before acting");
  // The text chords act only in the marked writing field — never in
  // the title or tags, where markdown markers mean nothing.
  assert.match(EDITOR_KEYBOARD, /target\.dataset\.editorText === undefined/);
  assert.match(EDITOR_KEYBOARD, /target instanceof HTMLTextAreaElement/);
  // The cursor is put back where the edit says, after the render.
  assert.match(EDITOR_KEYBOARD, /target\.setSelectionRange\(/);
});

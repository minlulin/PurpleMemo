// The i18n layer. These tests pin the properties that make
// partial localization safe: both catalogues cover the same keys with the same
// placeholders, plurals choose by count, and a forgotten key fails loudly in
// development while an installed build keeps working.

import { strict as assert } from "node:assert";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { test } from "node:test";

import {
  DEFAULT_LOCALE,
  en,
  enPlurals,
  getLocale,
  interpolate,
  isLocale,
  isMessageKeyError,
  LOCALES,
  loadLocaleCatalogue,
  localeFromLanguageTag,
  type MessageKey,
  missingMessageKeys,
  my,
  myPlurals,
  placeholdersIn,
  setLocale,
  subscribeLocale,
  translateFor,
  translatePluralFor,
} from "./i18n.ts";

// Burmese is a dynamic import now (M7), so it has to be in memory before the
// catalogue assertions below can read it.
await loadLocaleCatalogue("my");

test("both catalogues cover exactly the same keys", () => {
  // The typing already requires `my` to be a Record of every English key. This
  // is the runtime half: a stray extra key would still be a translation nobody
  // can reach, and a gap would be a blank control in Burmese.
  assert.deepEqual(missingMessageKeys("my"), []);
  assert.deepEqual(Object.keys(my).sort(), Object.keys(en).sort());
  assert.deepEqual(missingMessageKeys("en"), []);
});

/**
 * Every key under `prefix` that carries words must be Burmese in `my`, not the
 * English value pasted back. Key parity alone cannot see that; a namespace
 * that exists but still reads English is the same gap with more steps.
 */
function assertNamespaceTranslated(prefix: string, minKeys: number): void {
  const keys = (Object.keys(en) as MessageKey[]).filter((key) =>
    key.startsWith(prefix),
  );
  assert.ok(
    keys.length >= minKeys,
    `${prefix} should cover its page (${keys.length} keys)`,
  );
  for (const key of keys) {
    const english = en[key];
    // A template of placeholders and punctuation ("{kind} “{name}”") holds no
    // words of its own, so it is legitimately the same in both languages.
    const words = english.replace(/\{[^}]*\}/g, "");
    if (!/[A-Za-z]{2,}/.test(words)) continue;
    assert.notEqual(my[key], english, `${key} is still the English text`);
    assert.match(my[key], /[\u1000-\u109F]/, `${key} has no Burmese text`);
  }
}

test("the Budget namespace is translated, not copied from English", () => {
  assertNamespaceTranslated("budget.", 100);
});

test("the Business namespace is translated, not copied from English", () => {
  assertNamespaceTranslated("business.", 90);
});

test("the Loans namespace is translated, not copied from English", () => {
  assertNamespaceTranslated("loans.", 30);
});

test("the Habits namespace is translated, not copied from English", () => {
  assertNamespaceTranslated("habits.", 14);
});

test("the Shopping namespace is translated, not copied from English", () => {
  assertNamespaceTranslated("shopping.", 18);
});

test("the navigation namespace is translated, not copied from English", () => {
  assertNamespaceTranslated("nav.", 27);
});

test("the Water namespace is translated, not copied from English", () => {
  // The whole water card, the reminder and the setup page share this one
  // catalogue, so it is the page with the most surfaces to drift.
  assertNamespaceTranslated("water.", 21);
});

test("the Water settings labels are translated, not copied from English", () => {
  // `settings.water*` is the Settings card's own copy (goal, cup, wake window,
  // interval, toggles) — the half a `water.`-only test would miss.
  assertNamespaceTranslated("settings.water", 17);
});

test("the phone's Water messages are translated, not copied from English", () => {
  assertNamespaceTranslated("mobile.water.", 1);
});

test("the Pairing namespace is translated, not copied from English", () => {
  // Plural pairing sentences moved to `enPlurals`/`myPlurals`; the shared
  // catalogue keeps the other 53 pairing keys.
  assertNamespaceTranslated("pairing.", 53);
});

test("the Gallery namespace is translated, not copied from English", () => {
  assertNamespaceTranslated("gallery.", 24);
});

test("the Calendar namespace is translated, not copied from English", () => {
  assertNamespaceTranslated("calendar.", 20);
});

test("the Journal namespace is translated, not copied from English", () => {
  assertNamespaceTranslated("journal.", 18);
});

test("the Memories namespace is translated, not copied from English", () => {
  assertNamespaceTranslated("memories.", 24);
});

test("the Exports namespace is translated, not copied from English", () => {
  assertNamespaceTranslated("exports.", 24);
});

test("the Exports field-mapping prose is translated, not copied from English", () => {
  // The schema and path columns stay literal; only the Notes column is prose,
  // and it is the same catalogue text the archive writes into EXPORT-FIELDS.md.
  assertNamespaceTranslated("exports.mapping.", 15);
});

test("weekday headings are abbreviated in Burmese, not left in English", () => {
  // Two-letter abbreviations are the case a translation pass forgets, so they
  // get their own assertion rather than riding along with the Habits page.
  assertNamespaceTranslated("weekday.", 7);
});

test("the Burmese weekday abbreviations run Sunday to Saturday in order", () => {
  // Each is the day's distinguishing syllable (ကြာသပတေး → ကြာ, သောကြာ → သော).
  // Being off by one is not visible to a not-English check, and Thursday and
  // Friday both start with ကြ, so the ordered sequence is what pins it.
  const days = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  assert.deepEqual(
    days.map((day) => my[`weekday.${day}` as MessageKey]),
    ["နွေ", "လာ", "ဂါ", "ဟူး", "ကြာ", "သော", "နေ"],
  );
});

test("month names and the label template are translated", () => {
  // The month heading is a template plus a name, so it needs both halves:
  // twelve Burmese names and a `month.year` that puts the year where Burmese
  // puts it. A page-level namespace test cannot see either.
  assertNamespaceTranslated("month.", 16);
  // The names themselves, in calendar order — only October is visible through
  // the label template below, so a wrong or swapped month would otherwise ship.
  assert.deepEqual(
    Array.from(
      { length: 12 },
      (_, i) => my[`month.${String(i + 1).padStart(2, "0")}` as MessageKey],
    ),
    [
      "ဇန်နဝါရီ",
      "ဖေဖော်ဝါရီ",
      "မတ်",
      "ဧပြီ",
      "မေ",
      "ဇွန်",
      "ဇူလိုင်",
      "ဩဂုတ်",
      "စက်တင်ဘာ",
      "အောက်တိုဘာ",
      "နိုဝင်ဘာ",
      "ဒီဇင်ဘာ",
    ],
  );
  for (let n = 1; n <= 12; n += 1) {
    const key = `month.${String(n).padStart(2, "0")}` as MessageKey;
    assert.notEqual(my[key], en[key], `${key} is still the English month`);
  }
  assert.equal(
    translateFor("my", "month.year", { month: my["month.10"], year: "2026" }),
    "2026 ခုနှစ် အောက်တိုဘာလ",
  );
});

test("placeholders match between the two languages", () => {
  // A translator who drops `{count}` turns a sentence into a dead end; one who
  // invents `{name}` renders the braces. Both are caught here, per key.
  for (const key of Object.keys(en) as MessageKey[]) {
    assert.deepEqual(
      placeholdersIn(my[key]),
      placeholdersIn(en[key]),
      `placeholder mismatch for ${key}`,
    );
  }
  for (const key of Object.keys(enPlurals) as (keyof typeof enPlurals)[]) {
    assert.deepEqual(
      placeholdersIn(myPlurals[key].one),
      placeholdersIn(enPlurals[key].one),
      `plural placeholder mismatch for ${key}`,
    );
    assert.deepEqual(
      placeholdersIn(myPlurals[key].other),
      placeholdersIn(enPlurals[key].other),
      `plural placeholder mismatch for ${key}`,
    );
  }
});

test("interpolation fills known slots and preserves unknown ones", () => {
  assert.equal(interpolate("Delete {what}", { what: "note" }), "Delete note");
  assert.equal(
    interpolate("{count} of {total}", { count: 2, total: 5 }),
    "2 of 5",
  );
  // An unknown slot stays visible rather than becoming "undefined".
  assert.equal(interpolate("Hi {name}", {}), "Hi {name}");
});

test("plural forms are chosen by the count", () => {
  const key = "session.remindersDue";
  assert.equal(
    translatePluralFor("en", key, 1),
    "1 reminder is due — open Purple Memo.",
  );
  assert.equal(
    translatePluralFor("en", key, 2),
    "2 reminders are due — open Purple Memo.",
  );
  // Zero is the plural in English, and Burmese does not inflect at all.
  assert.match(translatePluralFor("en", key, 0), /reminders/);
  // Burmese has no singular/plural inflection; only the filled count changes.
  assert.match(translatePluralFor("my", key, 1), /^သတိပေးချက် 1 ခု/);
  assert.match(translatePluralFor("my", key, 2), /^သတိပေးချက် 2 ခု/);
});

test("a missing key throws in development and returns the key in release", () => {
  const missing = "test.not-a-key" as MessageKey;
  assert.throws(
    () => translateFor("en", missing, {}, "development"),
    /Missing message key/,
  );
  assert.equal(translateFor("en", missing, {}, "production"), missing);
  assert.equal(translateFor("my", missing, {}, "production"), missing);
});

test("a missing Burmese message falls back to English in release", () => {
  // The release contract: an untranslated string is readable, never blank. The
  // key is removed and restored so the catalogue itself stays complete.
  const saved = my["common.cancel"];
  delete (my as Partial<Record<MessageKey, string>>)["common.cancel"];
  try {
    assert.equal(translateFor("my", "common.cancel"), "Cancel");
    assert.throws(
      () => translateFor("my", "common.cancel", {}, "development"),
      /Missing message key/,
    );
  } finally {
    my["common.cancel"] = saved;
  }
});

test("only Burmese language tags select Burmese", () => {
  assert.equal(localeFromLanguageTag("my"), "my");
  assert.equal(localeFromLanguageTag("my-MM"), "my");
  assert.equal(localeFromLanguageTag("MY-mm"), "my");
  assert.equal(localeFromLanguageTag("en-GB"), "en");
  assert.equal(localeFromLanguageTag("ja-JP"), DEFAULT_LOCALE);
  assert.equal(localeFromLanguageTag(undefined), DEFAULT_LOCALE);
  assert.equal(isLocale("en"), true);
  assert.equal(isLocale("my"), true);
  assert.equal(isLocale("fr"), false);
  assert.equal(isLocale(undefined), false);
  assert.deepEqual([...LOCALES], ["en", "my"]);
});

test("switching locale notifies subscribed components exactly once", () => {
  const seen: string[] = [];
  const unsubscribe = subscribeLocale(() => seen.push(getLocale()));
  try {
    setLocale("my");
    assert.equal(getLocale(), "my");
    // Setting the same locale again is not a change.
    setLocale("my");
    assert.deepEqual(seen, ["my"]);
  } finally {
    unsubscribe();
    setLocale("en");
  }
});

test("the Refusal namespace is translated, not copied from English", () => {
  assertNamespaceTranslated("refusal.", 90);
});

test("the import refusals and row reasons have Burmese text", () => {
  // Presence is checked by the catalogue test; this catches an English copy
  // pasted into the Burmese side of the import feature.
  const keys: MessageKey[] = [
    "import.savingTemplate",
    "import.saveTemplateTitle",
    "import.csvFilter",
    "import.templateSaved",
    "import.error.tooLarge",
    "import.error.tooManyRows",
    "import.error.missingColumn",
    "import.error.missingColumns",
    "import.reason.titleRequired",
    "import.reason.dueDate",
    "import.reason.done",
    "import.reason.repeat",
    "import.reason.nameRequired",
    "import.reason.birthday",
    "import.reason.photoTooLarge",
  ];
  for (const key of keys) {
    assert.notEqual(translateFor("my", key), translateFor("en", key), key);
  }
});

// -- A Burmese line stays Burmese ---------------------------------------------
//
// Burmese text is made of Burmese words. A Latin run may stay Latin only when
// it is a name, a file format, a unit, a key name, a search operator or a value
// the user types — and the last two only inside the keys where the user sees
// them. An English word anywhere else fails here: "table" in an old
// invalid-name refusal, or a "Save" nobody translated.
//
// Each list is a scope, so a token cannot leak into the wrong kind of line.
const LATIN_RUN = /[A-Za-z][A-Za-z0-9._-]*/g;

// Allowed in any line: brands, formats, units, crypto names, keyboard keys and
// the search operator names the hint spells out.
const BASE_LATIN = new Set([
  "pin",
  "purple",
  "memo",
  "purplememo-pair",
  "kbz",
  "pay",
  "android",
  "windows",
  "biometric",
  "oled",
  "qr",
  "vip",
  "csv",
  "vcard",
  "vcf",
  "json",
  "markdown",
  "yaml",
  "png",
  "pdf",
  "zip",
  "backup.json",
  "mail.com",
  "mya",
  "yyyy",
  "yyyy-mm-dd",
  "mm-dd",
  "mmk",
  "mib",
  "bytes",
  "kg",
  "k",
  "m",
  "v2",
  "aes-256-gcm",
  "pbkdf2-sha256",
  "sqlcipher",
  "keystore",
  "hash",
  "iteration",
  "iterations",
  "utf-8",
  "iso",
  "rfc",
  "crlf",
  "ctrl",
  "tab",
  "carriage",
  "return",
  "quoting",
  "semicolon",
  "apostrophe",
  "tag",
  "has",
  "is",
  "type",
  "before",
  "after",
  "photo",
  "overdue",
  "task",
  "home",
  "shift",
  "enter",
  "http",
  "https",
]);

// Allowed only in the export docs, which name the columns and folders the
// export writes: these are data names, not prose.
const EXPORT_TOKENS = new Set([
  "amount",
  "amount_cents",
  "repaid_cents",
  "due_date",
  "state",
  "shop",
  "paid",
  "notes",
  "front",
  "matter",
  "journal",
  "finance",
  "tasks",
  "tasks.csv",
  "contacts",
  "contacts.csv",
  "contacts.vcf",
  "export-fields.md",
]);

// Allowed only in the CSV import reasons, which list the cell values a file may
// hold: the user types these words, so a translation would be wrong.
const VALUE_TOKENS = new Set([
  "done",
  "true",
  "false",
  "yes",
  "no",
  "repeat",
  "none",
  "daily",
  "weekly",
  "monthly",
]);

function latinAllowed(key: string, run: string): boolean {
  const token = run.toLowerCase();
  if (BASE_LATIN.has(token)) return true;
  if (key.startsWith("exports.") && EXPORT_TOKENS.has(token)) return true;
  if (key.startsWith("import.reason.") && VALUE_TOKENS.has(token)) return true;
  // An all-caps run is an acronym or a unit: PIN, MMK, MiB, ID.
  return /[A-Z]/.test(run) && run === run.toUpperCase();
}

test("no Burmese line carries an English prose word", () => {
  const offenders: string[] = [];
  for (const [key, value] of Object.entries(my)) {
    // `{limit}` is filled at runtime, so only the sentence is checked.
    const text = String(value).replace(/\{[a-zA-Z0-9_]+\}/g, " ");
    for (const run of text.match(LATIN_RUN) ?? []) {
      if (!latinAllowed(key, run)) offenders.push(`${key}: "${run}"`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("every listed Latin token is still used", () => {
  // The three lists are an inventory, not a wish: a token no line uses would sit
  // there and quietly bless a real English word later. Delete it, or use it.
  const usedBase = new Set<string>();
  const usedExports = new Set<string>();
  const usedValues = new Set<string>();
  for (const [key, value] of Object.entries(my)) {
    const text = String(value).replace(/\{[a-zA-Z0-9_]+\}/g, " ");
    for (const run of text.match(LATIN_RUN) ?? []) {
      const token = run.toLowerCase();
      usedBase.add(token);
      if (key.startsWith("exports.")) usedExports.add(token);
      if (key.startsWith("import.reason.")) usedValues.add(token);
    }
  }
  const unused = [
    ...[...BASE_LATIN].filter((t) => !usedBase.has(t)).map((t) => `BASE ${t}`),
    ...[...EXPORT_TOKENS]
      .filter((t) => !usedExports.has(t))
      .map((t) => `EXPORT ${t}`),
    ...[...VALUE_TOKENS]
      .filter((t) => !usedValues.has(t))
      .map((t) => `VALUE ${t}`),
  ];
  assert.deepEqual(unused, []);
});

test("a scoped Latin word is allowed only in its own keys", () => {
  assert.equal(latinAllowed("import.reason.done", "done"), true);
  assert.equal(latinAllowed("notes.body", "done"), false);
  assert.equal(latinAllowed("exports.mapping.loans", "amount"), true);
  assert.equal(latinAllowed("notes.body", "amount"), false);
  assert.equal(latinAllowed("refusal.backupCorruptTable", "table"), false);
});

test("every catalogue key is reached by the app or a known dynamic family", () => {
  // Dead keys drift: a screen changes its wording or drops a control and the
  // old string sits in both catalogues forever. Every key must appear as a
  // literal in app source, or belong to a family the app builds at runtime.
  // The dynamic families are named here so a new one is a deliberate choice.
  const dynamicFamilies = [
    "rust.error.",
    "shell.navGroup.",
    "settings.theme",
    "settings.biometric.",
    "mobile.settings.theme",
    "health.activity.",
    "health.mood.",
    "health.kind.",
  ];
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const normalized = path.split(sep).join("/");
      if (statSync(path).isDirectory()) walk(path);
      else if (
        /\.(ts|tsx)$/.test(name) &&
        !normalized.includes("/lib/i18n/") &&
        !normalized.endsWith("/lib/i18n.ts") &&
        !/\.test\.tsx?$/.test(name)
      ) {
        files.push(path);
      }
    }
  };
  walk("src");
  const source = files.map((path) => readFileSync(path, "utf8")).join("\n");
  const unused = (Object.keys(en) as MessageKey[]).filter((key) => {
    if (dynamicFamilies.some((prefix) => key.startsWith(prefix))) return false;
    return !source.includes(`"${key}"`) && !source.includes(`'${key}'`);
  });
  assert.deepEqual(unused, [], "catalogue keys no app code reaches");
});

test("a key-carrying error is recognized and a plain Error is not", () => {
  const keyed = Object.assign(new Error("keyed"), {
    messageKey: "import.reason.done",
    params: {},
  });
  assert.equal(isMessageKeyError(keyed), true);
  assert.equal(isMessageKeyError(new Error("plain")), false);
  assert.equal(isMessageKeyError("not an error"), false);
});

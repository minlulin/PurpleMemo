import { strict as assert } from "node:assert";
import { loadLocaleCatalogue } from "./i18n.ts";

await loadLocaleCatalogue("my");

import { readFileSync } from "node:fs";
import { test } from "node:test";
import { strFromU8, unzipSync } from "fflate";
import { createMockDriver } from "../data/mock-driver.ts";
import {
  CONTACT_CSV_ALIASES,
  mapContactRows,
  vcardToContacts,
} from "./contactImport.ts";
import { parseCsv as parseImportCsv } from "./csv.ts";
import {
  ALL_EXPORT_GROUPS,
  buildExportArchive,
  buildExportFiles,
  centsToDecimal,
  contactsCsv,
  contactVcard,
  createExportsRepo,
  csvText,
  EXPORT_FIELD_MAPPING,
  type ExportContact,
  type ExportData,
  fieldMappingMarkdown,
  journalExportPath,
  journalMarkdown,
  noteFromMarkdown,
  noteMarkdown,
  sanitizeFilePart,
  tasksCsv,
} from "./exports.ts";
import { createLoansRepo } from "./loans.ts";
import { createNotesRepo } from "./notes.ts";
import { mapTaskRows, TASK_CSV_ALIASES } from "./taskImport.ts";

function fixture(): ExportData {
  return {
    collections: [
      { id: 1, name: "ရန်ကုန်", created_at: "2026-01-01" },
      { id: 2, name: "Work", created_at: "2026-01-01" },
    ],
    notes: [
      {
        id: 7,
        title: 'Same: "name"?',
        content: "Line one\r\nLine two, with a comma\n\u1031\u1019\u1031",
        tags: "alpha, beta",
        collection_id: 1,
        pinned: 1,
        archived: 1,
        created_at: "2026-01-02",
        updated_at: "2026-01-03",
      },
      {
        id: 8,
        title: 'Same: "name"?',
        content: "Second note",
        tags: "",
        collection_id: null,
        pinned: 0,
        archived: 0,
        created_at: "2026-01-04",
        updated_at: "2026-01-05",
      },
    ],
    noteAttachments: new Map([[7, ["photos/2026/01/abc.jpg"]]]),
    journal: [
      {
        id: 3,
        entry_date: "2026-10-20",
        content: "Journal body",
        created_at: "2026-10-20",
        updated_at: "2026-10-20",
      },
    ],
    income: [
      {
        id: 11,
        amount_cents: 125050,
        category: "Salary",
        wallet: "KBZ",
        entry_date: "2026-10-01",
        note: "=SUM(A1:A2)",
        created_at: "2026-10-01",
      },
    ],
    expenses: [
      {
        id: 12,
        amount_cents: 99,
        category: "Food",
        wallet: "Cash",
        entry_date: "2026-10-02",
        note: "tea, snack",
        created_at: "2026-10-02",
      },
    ],
    loans: [
      {
        id: 13,
        uid: null,
        counterparty: "Aung",
        direction: "lent",
        amount_cents: 5000,
        repaid_cents: 2000,
        due_date: "2026-09-01",
        note: "",
        created_at: "2026-08-01",
        state: "overdue",
      },
    ],
    jobs: [
      {
        id: 14,
        uid: null,
        title: "Repair",
        shop_id: 4,
        total_cents: 10000,
        paid_cents: 2500,
        job_date: "2026-10-03",
        warranty_days: 30,
        status: "open",
        note: "+1 day",
        created_at: "2026-10-03",
        shop: "Shop, One",
      },
    ],
    payables: [
      {
        id: 15,
        title: "Parts",
        amount_cents: 3000,
        shop_id: null,
        due_date: null,
        paid: 0,
        note: "@lookup",
        created_at: "2026-10-04",
        shop: null,
      },
    ],
    tasks: [
      {
        id: 31,
        title: "Pay electricity bill",
        due_date: "2026-11-01",
        done: 0,
        repeat: "monthly",
        note: "- Online portal",
        created_at: "2026-10-01",
      },
      {
        id: 32,
        title: "File receipt",
        due_date: null,
        done: 1,
        repeat: "none",
        note: "",
        created_at: "2026-10-02",
      },
    ],
    contacts: [
      {
        contact: {
          id: 21,
          name: "Daw \u1000\u103c\u100a\u103a",
          address: "No. 1, Main St; Yangon",
          birthday: "10-20",
          notes: "Met at, coffee",
          created_at: "2026-01-01",
          org: "",
          title: "",
          nickname: "",
          photo: "",
        },
        channels: [
          {
            id: 1,
            contact_id: 21,
            kind: "phone",
            value: "+95 9 123",
            is_primary: 1,
            sort_order: 0,
          },
          {
            id: 2,
            contact_id: 21,
            kind: "email",
            value: "a@example.com",
            is_primary: 0,
            sort_order: 1,
          },
        ],
        tags: ["family", "yangon"],
      },
    ],
    today: "2026-10-20",
  };
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\r" && text[i + 1] === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += 1;
    } else {
      field += char;
    }
  }
  return rows;
}

test("file names are safe, unique and preserve non-Latin titles", () => {
  const bundle = buildExportFiles(fixture(), ALL_EXPORT_GROUPS, "2026-10-20");
  const notePaths = bundle.files
    .map((file) => file.path)
    .filter((path) => path.startsWith("notes/"));
  assert.equal(notePaths.length, 2);
  assert.equal(new Set(notePaths).size, 2);
  for (const path of notePaths) {
    const name = path.slice(path.lastIndexOf("/") + 1);
    assert.doesNotMatch(name, /[<>:"/\\|?*]/);
    assert.ok([...name].every((char) => char.charCodeAt(0) >= 32));
  }
  assert.equal(sanitizeFilePart("CON", "note"), "CON-file");
  assert.equal(sanitizeFilePart("   ", "note"), "note");
  assert.equal(sanitizeFilePart("a/b", "note"), "a b");
});

test("journalExportPath keeps real dates and names an impossible one undated", () => {
  const row = (entry_date: string) => ({
    id: 1,
    entry_date,
    content: "",
    created_at: "2026-01-01",
    updated_at: "2026-01-01",
  });
  assert.equal(
    journalExportPath(row("2026-10-20")),
    "journal/2026/2026-10-20.md",
  );
  // A backup can carry a row `upsertEntry` would refuse; export must not
  // pretend the date is a real calendar day.
  assert.equal(
    journalExportPath(row("2026-02-31")),
    "journal/undated/2026-02-31.md",
  );
  assert.equal(
    journalExportPath(row("2026/13/45")),
    "journal/undated/2026 13 45.md",
  );
});

test("markdown front matter carries archive state, tags and attachments", () => {
  const bundle = buildExportFiles(fixture(), ALL_EXPORT_GROUPS, "2026-10-20");
  const note = bundle.files.find(
    (file) => file.path === "notes/7-same-name.md",
  );
  assert.ok(note);
  assert.match(note.text, /^---\n/);
  assert.match(note.text, /tags: \["alpha", "beta"\]/);
  assert.match(
    note.text,
    /collection: "\u101b\u1014\u103a\u1000\u102f\u1014\u103a"/,
  );
  assert.match(note.text, /archived: true/);
  assert.match(note.text, / {2}- "photos\/2026\/01\/abc.jpg"/);
  assert.match(note.text, /\u1031\u1019\u1031/);
  const journal = bundle.files.find(
    (file) => file.path === "journal/2026/2026-10-20.md",
  );
  assert.ok(journal);
  assert.match(journal.text, /date: "2026-10-20"/);
});

test("CSV keeps CRLF, quoting and decimal money, and neutralizes formulas", () => {
  const bundle = buildExportFiles(fixture(), ALL_EXPORT_GROUPS, "2026-10-20");
  const income = bundle.files.find(
    (file) => file.path === "finance/income.csv",
  );
  assert.ok(income);
  assert.ok(income.text.endsWith("\r\n"));
  const rows = parseCsv(income.text);
  assert.equal(rows[0]?.[0], "id");
  assert.equal(rows[1]?.[2], "125050");
  assert.equal(rows[1]?.[3], "1250.50");
  assert.equal(rows[1]?.[6], "'=SUM(A1:A2)");
  assert.equal(centsToDecimal(5), "0.05");
  assert.equal(centsToDecimal(-125), "-1.25");
  assert.equal(csvText("+1,000"), '"\'+1,000"');
  assert.equal(csvText("plain"), "plain");
  // A trigger behind leading whitespace is still a formula payload: sheets
  // trim the spaces, then evaluate the cell.
  assert.ok(csvText(" =SUM(A1:A2)").startsWith("'"));
  assert.ok(csvText("  +1+1").startsWith("'"));
  assert.ok(csvText(" \t-2+3").startsWith("'"));
  assert.equal(csvText("John Smith"), "John Smith");
  assert.equal(csvText("   "), '"   "');
  const expenses = bundle.files.find(
    (file) => file.path === "finance/expenses.csv",
  );
  assert.ok(expenses);
  assert.equal(parseCsv(expenses.text)[1]?.[6], "tea, snack");
});

test("vCard 4.0 escapes, folds and preserves primary channels and month-day birthdays", () => {
  const bundle = buildExportFiles(fixture(), ALL_EXPORT_GROUPS, "2026-10-20");
  const card = bundle.files.find((file) => file.path === "contacts.vcf");
  assert.ok(card);
  assert.ok(card.text.startsWith("BEGIN:VCARD\r\nVERSION:4.0\r\n"));
  assert.ok(card.text.endsWith("END:VCARD\r\n"));
  assert.match(card.text, /BDAY:--10-20\r\n/);
  assert.match(card.text, /TEL;VALUE=text;TYPE=voice;PREF=1:\+95 9 123/);
  assert.match(card.text, /NOTE:Met at\\, coffee/);
  assert.match(card.text, /No\. 1\\, Main St\\; Yangon/);
  assert.match(card.text, /\u1000\u103c\u100a\u103a/);
  for (const line of card.text.split("\r\n")) {
    assert.ok(new TextEncoder().encode(line).length <= 75, line);
  }
});

test("the archive contains every selected file and omits unselected groups", async () => {
  const data = fixture();
  const all = buildExportFiles(data, ALL_EXPORT_GROUPS, "2026-10-20");
  const bytes = await buildExportArchive(all.files);
  const entries = unzipSync(bytes);
  for (const file of all.files) {
    assert.equal(strFromU8(entries[file.path] ?? new Uint8Array()), file.text);
  }
  assert.ok(entries["README.txt"]);
  assert.ok(entries["EXPORT-FIELDS.md"]);

  const notesOnly = buildExportFiles(
    data,
    {
      notes: true,
      journal: false,
      finance: false,
      tasks: false,
      contacts: false,
    },
    "2026-10-20",
  );
  assert.ok(notesOnly.files.some((file) => file.path.startsWith("notes/")));
  assert.ok(!notesOnly.files.some((file) => file.path === "contacts.vcf"));
  assert.ok(!notesOnly.files.some((file) => file.path === "contacts.csv"));
  assert.ok(!notesOnly.files.some((file) => file.path === "tasks.csv"));
  assert.ok(!notesOnly.files.some((file) => file.path.startsWith("journal/")));
  assert.ok(!notesOnly.files.some((file) => file.path.startsWith("finance/")));
  assert.equal(notesOnly.counts.notes, 2);
  assert.equal(notesOnly.counts.tasks, 0);
  assert.equal(notesOnly.counts.contacts, 0);
});

test("the archive's prose follows the locale while schema names stay literal", () => {
  const bundle = buildExportFiles(
    fixture(),
    ALL_EXPORT_GROUPS,
    "2026-10-20",
    "my",
  );
  const files = new Map(bundle.files.map((file) => [file.path, file.text]));
  const readme = files.get("README.txt") ?? "";
  const fields = files.get("EXPORT-FIELDS.md") ?? "";
  assert.match(readme, /ဖတ်နိုင်သော ထုတ်ယူချက်/);
  assert.match(fields, /ဒေတာကွက် ဆက်စပ်မှု/);
  // Table and column names are what the CSV headers actually say, and the
  // destination is a real path; only the prose around them is translated.
  assert.match(fields, /\| collections \| id, name \|/);
  assert.match(fields, /finance\/income\.csv/);
});

test("field mapping names every exported table and every deliberate exclusion", () => {
  const sources = EXPORT_FIELD_MAPPING.map((row) => row.source).join("\n");
  for (const table of [
    "collections",
    "notes",
    "journal_entries",
    "income_entries",
    "expense_entries",
    "loans",
    "jobs",
    "payables",
    "tasks",
    "contacts",
    "trash_items",
    "vault_items",
    "settings",
  ]) {
    assert.match(sources, new RegExp(table));
  }
  const docs = readFileSync(
    new URL("../../docs/EXPORTS.md", import.meta.url),
    "utf8",
  );
  for (const line of fieldMappingMarkdown().split("\n")) {
    if (line.startsWith("|")) assert.ok(docs.includes(line), line);
  }
});

test("tasks.csv and contacts.csv round-trip losslessly through the CSV importers", () => {
  const data = fixture();
  const tasksText = tasksCsv(data.tasks);
  const importedTasks = mapTaskRows(
    parseImportCsv(tasksText, ["title"], TASK_CSV_ALIASES).rows,
  );
  assert.deepEqual(importedTasks.errors, []);
  assert.deepEqual(importedTasks.valid, [
    {
      title: "Pay electricity bill",
      due_date: "2026-11-01",
      done: 0,
      repeat: "monthly",
      note: "- Online portal",
    },
    {
      title: "File receipt",
      due_date: null,
      done: 1,
      repeat: "none",
      note: "",
    },
  ]);

  const contactsText = contactsCsv(data.contacts);
  const importedContacts = mapContactRows(
    parseImportCsv(contactsText, ["name"], CONTACT_CSV_ALIASES).rows,
  );
  assert.deepEqual(importedContacts.errors, []);
  assert.deepEqual(importedContacts.valid, [
    {
      name: "Daw \u1000\u103c\u100a\u103a",
      address: "No. 1, Main St; Yangon",
      birthday: "10-20",
      notes: "Met at, coffee",
      org: "",
      title: "",
      nickname: "",
      photo: "",
      channels: [
        { kind: "phone", value: "+95 9 123", is_primary: 1, sort_order: 0 },
        { kind: "email", value: "a@example.com", is_primary: 0, sort_order: 1 },
      ],
      tags: ["family", "yangon"],
    },
  ]);
});

test("an untitled note's Markdown heading follows the export locale", () => {
  const untitled = {
    id: 9,
    title: "",
    content: "Body",
    tags: "",
    collection_id: null,
    pinned: 0,
    archived: 0,
    created_at: "2026-01-01",
    updated_at: "2026-01-01",
  } as never;
  const english = noteMarkdown(untitled, null, []);
  assert.match(english, /^# Untitled note$/m);
  const burmese = noteMarkdown(untitled, null, [], "my");
  assert.match(burmese, /^# ခေါင်းစဉ်မဲ့ မှတ်စု$/m);
  // The front matter keeps the stored (blank) title; only the heading is prose.
  assert.match(burmese, /^title: ""$/m);
});

test("markdown helpers keep a trailing newline without adding blank ones", () => {
  const journal = journalMarkdown(fixture().journal[0] as never);
  assert.ok(journal.endsWith("\n"));
  assert.ok(!journal.endsWith("\n\n"));
  const note = noteMarkdown(fixture().notes[1] as never, null, []);
  assert.match(note, /collection: null/);
  assert.ok(note.endsWith("\n"));
});

test("contactVcard escapes CATEGORIES as text; the separators stay literal", () => {
  // There used to be an `escapeVcardList` byte-for-byte identical to
  // `escapeVcardText`, used only for this line. List values are escaped as
  // text (RFC 6350 §3.3) and then joined with the literal commas that separate
  // the items — so a tag containing a comma must not become two values and a
  // tag containing a semicolon must not start a parameter.
  const entry: ExportContact = {
    contact: {
      id: 1,
      name: "Aye",
      address: "",
      birthday: null,
      notes: "",
      created_at: "2026-01-01",
      org: "",
      title: "",
      nickname: "",
      photo: "",
    },
    channels: [],
    tags: ["fun, friends", "work; team"],
  };
  const line = contactVcard(entry)
    .split("\r\n")
    .find((l) => l.startsWith("CATEGORIES:"));
  assert.equal(
    line,
    "CATEGORIES:fun\\, friends,work\\; team",
    "escaped inside the tag, literal between tags",
  );
});

test("a 3.0 card round-trips through export and import unchanged", () => {
  // Export and import are one loop for the fields schema v16 added: a card
  // taken off a phone, written back out by `contactVcard` and read in again
  // has to produce the same row — including the photo bytes the data URI
  // encodes.
  const original = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    "FN:Mary Jones",
    "N:Jones;Mary;;;",
    "NICKNAME:May,MJ",
    "ORG:Acme Ltd;Sales",
    "TITLE:Account Manager",
    "CATEGORIES:friends,suppliers",
    "ADR;TYPE=home:;;12 Market Road;Yangon;;11181;Myanmar",
    "BDAY:1990-04-18",
    "NOTE:Met at the market",
    "TEL;TYPE=cell;PREF=1:+95 9 123 456",
    "TEL;TYPE=home:+95 9 777 888",
    "EMAIL;TYPE=work:mary@example.com",
    "URL:https://example.com/mary",
    "PHOTO;ENCODING=b;TYPE=PNG:iVBORw0KGgo=",
    "END:VCARD",
  ].join("\r\n");

  const imported = vcardToContacts(original);
  assert.deepEqual(imported.errors, []);
  const insert = imported.valid[0];
  assert.ok(insert, "the card maps to one contact");

  const entry: ExportContact = {
    contact: {
      id: 21,
      name: insert.name,
      address: insert.address,
      birthday: insert.birthday,
      notes: insert.notes,
      created_at: "2026-01-01",
      org: insert.org,
      title: insert.title,
      nickname: insert.nickname,
      photo: insert.photo,
    },
    channels: insert.channels.map((channel, index) => ({
      id: index + 1,
      contact_id: 21,
      kind: channel.kind,
      value: channel.value,
      is_primary: channel.is_primary,
      sort_order: channel.sort_order,
    })),
    tags: insert.tags,
  };

  const reimported = vcardToContacts(contactVcard(entry));
  assert.deepEqual(reimported.errors, []);
  assert.deepEqual(reimported.valid[0], insert);
  assert.equal(
    reimported.valid[0]?.photo,
    insert.photo,
    "the photo bytes survive the round trip",
  );
});

test("createExportsRepo reads collections and loans through the caller's repos", async () => {
  // The exporter used to issue its own `SELECT * FROM collections` and
  // `SELECT * FROM loans` — the same statements the notes and loans repos
  // own. The spies replace those methods and must be the ones `collect` reads
  // through, so an ordering or derivation change in the repos reaches the
  // export instead of being shadowed by a second copy of the query.
  const driver = createMockDriver();
  const seen: string[] = [];
  const notes = {
    ...createNotesRepo(driver),
    async listCollections() {
      seen.push("collections");
      return [];
    },
  };
  const loans = {
    ...createLoansRepo(driver),
    async listLoans() {
      seen.push("loans");
      return [];
    },
  };
  const repo = createExportsRepo(driver, { notes, loans });
  const data = await repo.collect("2026-10-31", {
    notes: true,
    journal: false,
    finance: true,
    tasks: false,
    contacts: false,
  });
  assert.deepEqual(seen, ["collections", "loans"]);
  assert.deepEqual(data.collections, []);
  assert.deepEqual(data.loans, []);
});

test("app.ts hands the export repo the singletons it already built", () => {
  // The runtime test above proves the parameter is honored; this proves the
  // production composition root actually passes it — a default-constructed
  // export repo would keep every test green while reading its own copies.
  const app = readFileSync(new URL("../data/app.ts", import.meta.url), "utf8");
  assert.match(app, /createExportsRepo\(driver, \{/);
  assert.match(app, /notes: notesRepo/);
  assert.match(app, /loans: loansRepo/);
});

test("a note's Markdown returns from export as the same note, structure and all", () => {
  // The export's promise is that the file is readable without this app — and
  // the app has to be able to read it too, or "export" is a one-way door. The
  // body is not interpreted: headings, bullets and check boxes come back
  // byte-for-byte, because none of them are rewritten on the way out.
  const content = [
    "## Measurements",
    "",
    "- width 42 cm",
    "- height 29 cm",
    "- [x] checked against the vendor sheet",
    "- [ ] asked about the second batch",
    "",
    "> the frame is 3 cm, so buy the 45 cm glass",
  ].join("\n");
  const note = {
    id: 7,
    uid: "note-7",
    title: "Frame \u2014 quote & sizes",
    content,
    tags: "shop,frames",
    pinned: 1,
    archived: 0,
    collection_id: null,
    created_at: "2026-10-12T03:00:00.000Z",
    updated_at: "2026-10-12T03:00:00.000Z",
  };
  const markdown = noteMarkdown(note as never, null, []);
  // Readable on its own: the structure is plain Markdown, not escaped JSON.
  assert.match(markdown, /^## Measurements$/m);
  assert.match(markdown, /^- \[x\] checked against the vendor sheet$/m);

  const read = noteFromMarkdown(markdown);
  assert.ok(read, "the exported note must parse back");
  assert.equal(read.title, note.title);
  assert.equal(read.content, content, "no line was added, dropped or reflowed");
  assert.deepEqual(read.tags, ["shop", "frames"]);
  assert.equal(read.pinned, true);
  assert.equal(read.archived, false);
});

test("a note with no front matter is not guessed at", () => {
  assert.equal(noteFromMarkdown("# Just a heading\n\nsome text\n"), null);
  assert.equal(noteFromMarkdown(""), null);
});

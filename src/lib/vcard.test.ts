// vCard reading and mapping: the three generations of the format a phone
// writes, the 2.1 quoted-printable text that makes a Burmese address book
// readable at all, and the fields schema v16 added somewhere to put.
//
// The end-to-end cases go through `vcardToContacts` rather than the parser
// alone, because the parser handing back a correct string is only half the
// property — the value has to reach the contact row it belongs in.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import { vcardToContacts } from "./contactImport.ts";
import {
  MAX_VCARD_PHOTO_BYTES,
  parseVcards,
  splitVcardValues,
  unescapeVcardText,
  vcardPhoto,
} from "./vcard.ts";

/** `သီတာ` as vCard 2.1 writes it: UTF-8 bytes, each as `=XX`. */
const MYANMAR_QP = "=E1=80=9E=E1=80=AE=E1=80=90=E1=80=AC";
const MYANMAR = "သီတာ";

function card(...lines: string[]): string {
  return ["BEGIN:VCARD", ...lines, "END:VCARD"].join("\r\n");
}

test("a 2.1 card decodes its quoted-printable Myanmar name", () => {
  const text = card(
    "VERSION:2.1",
    `FN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:${MYANMAR_QP}`,
    "TEL;CELL;PREF:+95 9 123",
  );

  const [parsed] = parseVcards(text);
  assert.equal(parsed?.version, "2.1");
  assert.equal(parsed?.properties.find((p) => p.name === "FN")?.value, MYANMAR);

  const { valid, errors } = vcardToContacts(text);
  assert.deepEqual(errors, []);
  assert.equal(valid[0]?.name, MYANMAR);
  assert.deepEqual(
    valid[0]?.channels.map((c) => [c.kind, c.value, c.is_primary]),
    [["phone", "+95 9 123", 1]],
  );
});

test("a folded quoted-printable value decodes across the fold", () => {
  // Folded the way Samsung writes it: the break falls after the `=` that
  // starts the third byte, and the continuation is indented.
  const folded = `FN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:=E1=80=9E=E1=80=AE=E1=80=\r\n 90=E1=80=AC`;
  const softBroken = `FN:Soft\r\nNOTE;ENCODING=QUOTED-PRINTABLE:first line=\r\nsecond line`;

  assert.equal(
    parseVcards(card("VERSION:2.1", folded))[0]?.properties.find(
      (p) => p.name === "FN",
    )?.value,
    MYANMAR,
  );
  assert.equal(
    vcardToContacts(card("VERSION:2.1", softBroken)).valid[0]?.notes,
    "first linesecond line",
  );
});

test("bare 2.1 params, group prefixes and text escapes", () => {
  const text = card(
    "VERSION:2.1",
    "FN:Daw Aye",
    "item1.TEL;WORK;VOICE:555-0100",
    "item1.TEL;CELL:555-0101",
    "NOTE:Line one\\nLine two\\, with comma\\; and semicolon",
  );

  const [parsed] = parseVcards(text);
  const tel = parsed?.properties.find((p) => p.name === "TEL");
  assert.equal(tel?.group, "item1");
  assert.deepEqual(tel?.params.TYPE, ["WORK", "VOICE"]);

  const { valid } = vcardToContacts(text);
  assert.deepEqual(
    valid[0]?.channels.map((c) => c.value),
    ["555-0100", "555-0101"],
  );
  assert.equal(
    valid[0]?.notes,
    "Line one\nLine two, with comma; and semicolon",
  );
  assert.deepEqual(unescapeVcardText("a\\\\b\\,c\\;d\\Ne"), "a\\b,c;d\ne");
  assert.deepEqual(splitVcardValues("a\\,b;c", ";"), ["a\\,b", "c"]);
});

test("a multi-card file with blank lines and mixed versions", () => {
  const text = [
    "\uFEFF",
    card("VERSION:3.0", "FN:First"),
    "",
    card("VERSION:2.1", "FN:Second"),
    "  ",
    card("VERSION:4.0", "FN:Third"),
    "",
  ].join("\r\n");

  const cards = parseVcards(text);
  assert.deepEqual(
    cards.map((entry) => entry.version),
    ["3.0", "2.1", "4.0"],
  );
  assert.deepEqual(
    vcardToContacts(text).valid.map((contact) => contact.name),
    ["First", "Second", "Third"],
  );
});

test("a 4.0 card maps ORG, TITLE, NICKNAME, CATEGORIES, ADR and BDAY", () => {
  const text = card(
    "VERSION:4.0",
    "FN:Mary Jones",
    "ORG:Acme Ltd;Sales",
    "TITLE:Account Manager",
    "NICKNAME:May,MJ",
    "CATEGORIES:friends,suppliers, friends",
    "ADR;TYPE=home:;;12 Market Road;Yangon;;11181;Myanmar",
    "BDAY:1990-04-18",
    "EMAIL;TYPE=work;PREF=1:mary@example.com",
    "URL:https://example.com/mary",
  );

  const { valid, errors } = vcardToContacts(text);
  assert.deepEqual(errors, []);
  assert.deepEqual(valid[0], {
    name: "Mary Jones",
    address: "12 Market Road, Yangon, 11181, Myanmar",
    birthday: "1990-04-18",
    notes: "",
    org: "Acme Ltd · Sales",
    title: "Account Manager",
    nickname: "May, MJ",
    photo: "",
    channels: [
      {
        kind: "email",
        value: "mary@example.com",
        is_primary: 1,
        sort_order: 0,
      },
      {
        kind: "other",
        value: "https://example.com/mary",
        is_primary: 0,
        sort_order: 1,
      },
    ],
    tags: ["friends", "suppliers"],
  });
});

test("BDAY accepts all four shapes phones write and drops an impossible one", () => {
  const birthdays = [
    ["19900418", "1990-04-18"],
    ["1990-04-18", "1990-04-18"],
    ["--0418", "04-18"],
    ["--04-18", "04-18"],
    ["1990-02-30", null],
    ["not a date", null],
  ];

  for (const [input, expected] of birthdays) {
    const { valid, errors } = vcardToContacts(
      card("VERSION:3.0", "FN:Person", `BDAY:${input}`),
    );
    assert.deepEqual(errors, [], `BDAY:${input} must not fail the card`);
    assert.equal(valid[0]?.birthday, expected, `BDAY:${input}`);
  }
});

test("a 3.0 base64 photo becomes a data URI with its declared media type", () => {
  // 9 bytes of PNG signature prefix.
  const base64 = "iVBORw0KGgo=";
  const text = card(
    "VERSION:3.0",
    "FN:With Photo",
    `PHOTO;ENCODING=b;TYPE=PNG:${base64}`,
  );

  const [parsed] = parseVcards(text);
  const photo = parsed?.properties.find((p) => p.name === "PHOTO");
  assert.ok(photo);
  assert.deepEqual(vcardPhoto(photo), {
    uri: `data:image/png;base64,${base64}`,
    bytes: 8,
  });
  assert.equal(
    vcardToContacts(text).valid[0]?.photo,
    `data:image/png;base64,${base64}`,
  );
});

test("a 2.1 photo with no media type defaults to JPEG", () => {
  const text = card(
    "VERSION:2.1",
    "FN:Photo",
    "PHOTO;ENCODING=BASE64;JPEG:QUJD",
  );

  const [parsed] = parseVcards(text);
  const photo = parsed?.properties.find((p) => p.name === "PHOTO");
  assert.ok(photo);
  assert.deepEqual(vcardPhoto(photo), {
    uri: "data:image/jpeg;base64,QUJD",
    bytes: 3,
  });
});

test("a 4.0 data URI and an http(s) photo URL pass through", () => {
  const dataUri = "data:image/gif;base64,R0lGODlh";
  const url = "https://example.com/avatar.png";

  for (const value of [dataUri, url]) {
    const [parsed] = parseVcards(
      card("VERSION:4.0", "FN:Photo", `PHOTO:${value}`),
    );
    const photo = parsed?.properties.find((p) => p.name === "PHOTO");
    assert.ok(photo);
    assert.equal(vcardPhoto(photo)?.uri, value);
    assert.equal(
      vcardToContacts(card("VERSION:4.0", "FN:Photo", `PHOTO:${value}`))
        .valid[0]?.photo,
      value,
    );
  }
});

test("a photo over the size cap is an import error, not a truncated avatar", () => {
  // 2.1 MB decoded: a byte over the 2 MiB cap.
  const oversized = "A".repeat(
    Math.ceil(((MAX_VCARD_PHOTO_BYTES + 1) * 4) / 3) + 4,
  );
  const { valid, errors } = vcardToContacts(
    card("VERSION:3.0", "FN:Too Big", `PHOTO;ENCODING=b:${oversized}`),
  );

  assert.deepEqual(valid, []);
  assert.deepEqual(errors, [{ row: 1, reason: "import.reason.photoTooLarge" }]);
});

test("a card with no name is reported by its 1-based card index", () => {
  const text = [
    card("VERSION:3.0", "FN:Named"),
    "",
    card("VERSION:3.0", "TITLE:No name here"),
  ].join("\r\n");

  const { valid, errors } = vcardToContacts(text);
  assert.equal(valid.length, 1);
  assert.deepEqual(errors, [{ row: 2, reason: "import.reason.nameRequired" }]);
});

test("a card without FN takes its name from N, given name first", () => {
  const { valid, errors } = vcardToContacts(
    card("VERSION:3.0", "N:Jones;Mary;Ann;;"),
  );

  assert.deepEqual(errors, []);
  assert.equal(valid[0]?.name, "Mary Jones Ann");
});

test("an Android-style 2.1 export maps end to end", () => {
  // Three cards, the shape Samsung's \"Export to .vcf\" writes: bare TEL
  // params, quoted-printable Burmese text, a folded NOTE and a base64 photo.
  const text = [
    "BEGIN:VCARD",
    "VERSION:2.1",
    "N;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:;=E1=80=9E=E1=80=AE=E1=80=90=E1=80=AC;;;",
    "FN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:=E1=80=9E=E1=80=AE=E1=80=90=E1=80=AC",
    "TEL;CELL;PREF:09 123 456",
    "TEL;HOME:09 777 888",
    "EMAIL;INTERNET:thida@example.com",
    "ADR;HOME:;;No 5, Inya Road;Yangon;;;Myanmar",
    "BDAY:19880203",
    "CATEGORIES:Family",
    "END:VCARD",
    "",
    "BEGIN:VCARD",
    "VERSION:2.1",
    "N:Smith;John;;;",
    "FN:John Smith",
    "TEL;WORK:+1 555 0100",
    "NOTE:Met at the\\nmarket",
    "PHOTO;ENCODING=BASE64;JPEG:QUJD",
    "END:VCARD",
    "",
    "BEGIN:VCARD",
    "VERSION:2.1",
    "TEL;CELL:0912345",
    "END:VCARD",
    "",
  ].join("\r\n");

  const { valid, errors } = vcardToContacts(text);

  assert.deepEqual(errors, [{ row: 3, reason: "import.reason.nameRequired" }]);
  assert.deepEqual(valid, [
    {
      name: MYANMAR,
      address: "No 5, Inya Road, Yangon, Myanmar",
      birthday: "1988-02-03",
      notes: "",
      org: "",
      title: "",
      nickname: "",
      photo: "",
      channels: [
        { kind: "phone", value: "09 123 456", is_primary: 1, sort_order: 0 },
        { kind: "phone", value: "09 777 888", is_primary: 0, sort_order: 1 },
        {
          kind: "email",
          value: "thida@example.com",
          is_primary: 0,
          sort_order: 2,
        },
      ],
      tags: ["Family"],
    },
    {
      name: "John Smith",
      address: "",
      birthday: null,
      notes: "Met at the\nmarket",
      org: "",
      title: "",
      nickname: "",
      photo: "data:image/jpeg;base64,QUJD",
      channels: [
        { kind: "phone", value: "+1 555 0100", is_primary: 1, sort_order: 0 },
      ],
      tags: [],
    },
  ]);
});

test("an unindented QP soft-break continuation may itself contain a colon", () => {
  // Regression: the join used to require the continuation to carry no `:`,
  // so value text like "world: tail" truncated the value and the tail
  // parsed as a bogus WORLD property. A trailing `=` on a QP line IS the
  // soft break, whatever the next line holds.
  const text = card(
    "VERSION:2.1",
    "FN:Colon",
    "NOTE;ENCODING=QUOTED-PRINTABLE:Hello=",
    "world: tail",
  );
  const parsed = parseVcards(text)[0];
  assert.equal(
    parsed?.properties.find((p) => p.name === "NOTE")?.value,
    "Helloworld: tail",
  );
  assert.equal(
    parsed?.properties.some((p) => p.name === "WORLD"),
    false,
  );
});

test("a base64 value ending in padding does not swallow the next property", () => {
  const text = card(
    "VERSION:3.0",
    "FN:Photo",
    "PHOTO;ENCODING=b;TYPE=JPEG:QUJDRA==",
    "NOTE:after",
  );
  const parsed = parseVcards(text)[0];
  assert.equal(
    parsed?.properties.find((p) => p.name === "NOTE")?.value,
    "after",
  );
});

test("unknown properties and a card-less file are ignored, never an error", () => {
  const text = card("VERSION:3.0", "FN:Known", "X-FUTURE-THING:value");

  assert.deepEqual(vcardToContacts(text).errors, []);
  assert.deepEqual(vcardToContacts("no cards here").valid, []);
  assert.deepEqual(vcardToContacts("").errors, []);
});

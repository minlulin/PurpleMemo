// Unit tests for the page-text seam: normalization, the page pipeline, the
// stored text, and the accuracy numbers the batch report quotes.
//
// No engine is installed in this build, so the pipeline is driven through a
// stub that returns known text. That is deliberate and is not a stand-in for a
// real accuracy measurement: the tests here prove the pipeline, the arithmetic
// and the refusal, and `scripts/ocr-report.mjs` is what measures an engine the
// owner installs.

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { createMockDriver } from "../data/mock-driver.ts";
import { first } from "../test-utils.ts";
import {
  accuracyRow,
  accuracyTable,
  activeOcrEngine,
  characterAccuracy,
  createDocumentTextRepo,
  editDistance,
  isOcrAvailable,
  NO_OCR_ENGINE,
  normalizeOcrText,
  OCR_PAGE_SEPARATOR,
  type OcrEngine,
  OcrUnavailableError,
  percent,
  readDocumentText,
  wordAccuracy,
} from "./ocr.ts";

/** An engine that answers each page with the next canned text, in order. */
function stubEngine(pages: string[]): OcrEngine {
  let next = 0;
  return {
    id: "stub",
    langs: ["eng"],
    async recognize() {
      const text = pages[next] ?? "";
      next += 1;
      return { text, confidence: 0.9 };
    },
  };
}

test("normalizeOcrText undoes the artifacts of line-based reading", () => {
  assert.equal(
    normalizeOcrText("super-\nmarket price\r\n4500  \n\n\n\ntotal\t\n"),
    "supermarket price\n4500\n\ntotal",
  );
  // A genuine hyphen between capital letters is part of the word, not a break.
  assert.equal(normalizeOcrText("CO-\nOP"), "CO-\nOP");
  // An empty reading stays empty: this function never invents text.
  assert.equal(normalizeOcrText("   \n\n"), "");
});

test("readDocumentText keeps page order, counts blank pages, never invents one", async () => {
  const read = await readDocumentText(
    stubEngine(["first page\nwords", "   ", "second page"]),
    [
      { bytes: new Uint8Array([1]), ext: "png" },
      { bytes: new Uint8Array([2]), ext: "png" },
      { bytes: new Uint8Array([3]), ext: "png" },
    ],
  );
  assert.equal(read.text, `first page\nwords${OCR_PAGE_SEPARATOR}second page`);
  assert.equal(read.readPages, 2);
  assert.equal(read.blankPages, 1);
});

test("the build ships no engine, and asking it for text is refused, not faked", async () => {
  const engine = activeOcrEngine();
  assert.equal(isOcrAvailable(engine), false);
  assert.equal(engine, NO_OCR_ENGINE);
  assert.deepEqual(engine.langs, []);
  await assert.rejects(
    () => engine.recognize({ bytes: new Uint8Array([1]), ext: "png" }),
    OcrUnavailableError,
  );
  // The pipeline propagates the refusal: a half-read document is not a read one.
  await assert.rejects(
    () =>
      readDocumentText(engine, [{ bytes: new Uint8Array([1]), ext: "png" }]),
    OcrUnavailableError,
  );
});

test("page text is written as page text alone — no other column, no stamp", async () => {
  const driver = createMockDriver({
    results: [[{ ocr_text: "receipt 4500" }]],
  });
  const repo = createDocumentTextRepo(driver);
  assert.equal(await repo.read(4), "receipt 4500");
  const read = first(driver.callsTo("query"), "read");
  assert.equal(read.args[0], "SELECT ocr_text FROM notes WHERE id = ?");
  assert.deepEqual(read.args[1], [4]);

  await repo.write(4, "receipt 4500");
  const write = first(driver.callsTo("execute"), "write");
  assert.equal(write.args[0], "UPDATE notes SET ocr_text = ? WHERE id = ?");
  assert.deepEqual(write.args[1], ["receipt 4500", 4]);
  // Reading a page is not an edit: `updated_at` must not move, or every OCR
  // run would reorder the notes list and re-stamp the note for sync.
  assert.doesNotMatch(write.args[0] as string, /updated_at/);

  await repo.clear(4);
  assert.equal(
    driver.callsTo("execute")[1]?.args[0],
    "UPDATE notes SET ocr_text = '' WHERE id = ?",
  );
});

test("a missing note reads as no text rather than an empty reading", async () => {
  const driver = createMockDriver({ results: [[]] });
  assert.equal(await createDocumentTextRepo(driver).read(99), null);
});

test("character and word accuracy are 1 exactly when the text matches", () => {
  assert.equal(editDistance("", ""), 0);
  assert.equal(characterAccuracy("", ""), 1);
  assert.equal(editDistance("kitten", "sitting"), 3);
  assert.equal(characterAccuracy("total 4500", "total 4500"), 1);
  assert.equal(wordAccuracy("total 4500 kyat", "total 4500 kyat"), 1);
  // One wrong digit in a total is a wrong total: 10 of 10 characters, 1 wrong.
  assert.equal(characterAccuracy("total 4500", "total 4580"), 0.9);
  // One dropped word of four.
  assert.equal(wordAccuracy("total 4500 kyat cash", "total 4500 cash"), 0.75);
  assert.equal(percent(0.9), "90.0%");
});

test("a Burmese sample is recorded as measured, not assumed perfect", () => {
  // The batch must prove Burmese before claiming it; this pins the arithmetic
  // the report uses on a Burmese sample whose last syllable came back wrong.
  const truth = "စုစုပေါင်း ၄၅၀၀ ကျပ်";
  const hypothesis = "စုစုပေါင်း ၄၅၀၀ ကြတ်";
  const row = accuracyRow({ name: "receipt-myanmar.png", truth, hypothesis });
  assert.ok(row.characters > 0 && row.characters < 1);
  assert.ok(row.words > 0 && row.words < 1);
  assert.equal(
    accuracyRow({ name: "same", truth, hypothesis: truth }).words,
    1,
  );
});

test("the report table formats rows and omits samples nobody measured", () => {
  const table = accuracyTable([
    { name: "receipt-en.png", characters: 0.987, words: 1 },
    { name: "receipt-my.png", characters: 0.612, words: 0.5 },
  ]);
  assert.equal(
    table,
    [
      "| sample | characters | words |",
      "| --- | --- | --- |",
      "| receipt-en.png | 98.7% | 100.0% |",
      "| receipt-my.png | 61.2% | 50.0% |",
    ].join("\n"),
  );
  assert.equal(
    accuracyTable([]),
    "| sample | characters | words |\n| --- | --- | --- |",
  );
});

// Highlighting is a display contract with two promises: the span that the
// search matched is marked, and a mark never splits a grapheme cluster. Both
// are testable without a DOM, so they are tested here on the strings that
// actually broke search (Burmese syllables and mid-compound fragments).

import { strict as assert } from "node:assert";
import { test } from "node:test";
import { highlightSpans, highlightText } from "./highlight.ts";

/** The marked pieces, in order. */
function marked(text: string, terms: readonly string[]): string[] {
  return highlightText(text, terms)
    .filter((segment) => segment.match)
    .map((segment) => segment.text);
}

test("a Latin word is marked where it appears", () => {
  assert.deepEqual(marked("Buy milk and milk tea", ["milk"]), ["milk", "milk"]);
  assert.deepEqual(marked("Buy milk", ["MILK"]), ["milk"]);
});

test("a term only marks whole words, not pieces of a longer word", () => {
  assert.deepEqual(marked("category cat", ["cat"]), ["cat"]);
  assert.deepEqual(marked("concatenate", ["cat"]), []);
});

test("a term found through the search fold is still marked", () => {
  // The LIKE/FTS paths fold `café` to `cafe`, so a search for `cafe` must mark
  // the accented spelling it found.
  assert.deepEqual(marked("Café order", ["cafe"]), ["Café"]);
});

test("a Burmese word is marked as one whole cluster", () => {
  const text = "မြို့ ဈေး";
  assert.deepEqual(marked(text, ["မြို့"]), ["မြို့"]);
  assert.deepEqual(highlightSpans(text, ["မြို့"]), [{ start: 0, end: 5 }]);
});

test("a Burmese fragment inside a compound is not marked", () => {
  // `မြို့` is a suffix of `ရန်ကုန်မြို့`; the tokenizer keeps the compound as
  // one token, so highlighting must not pull the suffix out of it.
  assert.deepEqual(marked("ရန်ကုန်မြို့", ["မြို့"]), []);
  assert.deepEqual(highlightSpans("ရန်ကုန်မြို့", ["မြို့"]), []);
});

test("a Burmese match never ends in the middle of a cluster", () => {
  const source = "မြန်မာ စာ";
  const segments = highlightText(source, ["မြန်မာ"]);
  assert.deepEqual(
    segments.map((segment) => segment.text).join(""),
    source,
    "the segments cover the source exactly",
  );
  assert.deepEqual(
    segments.filter((segment) => segment.match).map((segment) => segment.text),
    ["မြန်မာ"],
  );
  // The marked span is a whole number of clusters: re-segmenting it and
  // joining the pieces must give it back unchanged.
  const markedText = segments.find((segment) => segment.match)?.text ?? "";
  assert.equal(
    [
      ...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(
        markedText,
      ),
    ]
      .map((piece) => piece.segment)
      .join(""),
    markedText,
  );
});

test("Myanmar numerals and mixed text are marked", () => {
  assert.deepEqual(marked("၂၀၂၆ ခုနှစ်", ["၂၀၂၆"]), ["၂၀၂၆"]);
  assert.deepEqual(marked("note မြို့", ["မြို့"]), ["မြို့"]);
});

test("punctuation-only terms mark nothing, and the text survives", () => {
  assert.deepEqual(marked("hello", ["---"]), []);
  assert.deepEqual(highlightText("hello", ["---"]), [
    { text: "hello", match: false },
  ]);
});

test("overlapping terms merge into one mark", () => {
  assert.deepEqual(marked("မြန်မာ", ["မြ", "မြန်မာ"]), ["မြန်မာ"]);
});

test("a term that matches the whole text marks all of it", () => {
  assert.deepEqual(highlightText("hello", ["hello"]), [
    { text: "hello", match: true },
  ]);
});

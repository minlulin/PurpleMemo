// Editor shortcuts (Session 3): the chord map and the text edits, pinned
// without a DOM. The guards around them (typing, dialogs, page scope)
// are pinned by source in `app-shortcuts.test.ts`, the same split the
// list keys use.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  editorKeyAction,
  insertEditorWikiLink,
  wrapEditorSelection,
} from "./editorKeyboard.ts";

const plain = {
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
};
const ctrl = { ...plain, ctrlKey: true };
const cmd = { ...plain, metaKey: true };
const ctrlShift = { ...ctrl, shiftKey: true };
const cmdShift = { ...cmd, shiftKey: true };

test("Ctrl and Cmd both fire every editor chord (||, never &&)", () => {
  for (const mod of [ctrl, cmd]) {
    assert.equal(editorKeyAction("s", mod), "save");
    assert.equal(editorKeyAction("p", mod), "preview");
    assert.equal(editorKeyAction("b", mod), "bold");
    assert.equal(editorKeyAction("i", mod), "italic");
  }
  assert.equal(editorKeyAction("l", ctrlShift), "link");
  assert.equal(editorKeyAction("l", cmdShift), "link");
  // Shift reports the capital letter; the chord is the same.
  assert.equal(editorKeyAction("L", ctrlShift), "link");
});

test("Shift is exact: the shell's shifted neighbours fall through", () => {
  // Ctrl+Shift+S is sync and Ctrl+Shift+B is backup in the shell; the
  // editor must not claim them on their way past, even while typing.
  assert.equal(editorKeyAction("s", ctrlShift), null);
  assert.equal(editorKeyAction("b", ctrlShift), null);
  assert.equal(editorKeyAction("p", ctrlShift), null);
  assert.equal(editorKeyAction("i", ctrlShift), null);
  // Ctrl+L alone is the shell's lock; only the shifted form is a link.
  assert.equal(editorKeyAction("l", ctrl), null);
  assert.equal(editorKeyAction("l", cmd), null);
});

test("no modifier, or Alt riding along, is not an editor chord", () => {
  assert.equal(editorKeyAction("s", plain), null);
  assert.equal(editorKeyAction("b", plain), null);
  assert.equal(editorKeyAction("s", { ...ctrl, altKey: true }), null);
  assert.equal(editorKeyAction("l", { ...ctrlShift, altKey: true }), null);
  assert.equal(editorKeyAction("x", ctrl), null);
});

test("bold and italic wrap the selection and keep it selected", () => {
  assert.deepEqual(wrapEditorSelection("make this bold", 5, 9, "**"), {
    text: "make **this** bold",
    selectionStart: 7,
    selectionEnd: 11,
  });
  assert.deepEqual(wrapEditorSelection("make this slanted", 5, 9, "*"), {
    text: "make *this* slanted",
    selectionStart: 6,
    selectionEnd: 10,
  });
  // A selection spanning lines wraps as one piece of text.
  assert.deepEqual(wrapEditorSelection("one\ntwo", 0, 7, "**"), {
    text: "**one\ntwo**",
    selectionStart: 2,
    selectionEnd: 9,
  });
});

test("with no selection the marker pair lands with the cursor between", () => {
  assert.deepEqual(wrapEditorSelection("word ", 5, 5, "**"), {
    text: "word ****",
    selectionStart: 7,
    selectionEnd: 7,
  });
  assert.deepEqual(wrapEditorSelection("", 0, 0, "*"), {
    text: "**",
    selectionStart: 1,
    selectionEnd: 1,
  });
});

test("the link chord inserts brackets with the cursor inside", () => {
  assert.deepEqual(insertEditorWikiLink("see ", 4, 4), {
    text: "see [[]]",
    selectionStart: 6,
    selectionEnd: 6,
  });
  // A selection becomes the linked name, still selected.
  assert.deepEqual(insertEditorWikiLink("see the plan today", 8, 12), {
    text: "see the [[plan]] today",
    selectionStart: 10,
    selectionEnd: 14,
  });
});

test("a missing or stale range can never slice the text apart", () => {
  // No range reported: the edit lands at the end of the text.
  assert.deepEqual(insertEditorWikiLink("abc", null, null), {
    text: "abc[[]]",
    selectionStart: 5,
    selectionEnd: 5,
  });
  // Out-of-bounds and reversed ranges clamp into order.
  assert.deepEqual(wrapEditorSelection("abc", 99, -1, "**"), {
    text: "**abc**",
    selectionStart: 2,
    selectionEnd: 5,
  });
});

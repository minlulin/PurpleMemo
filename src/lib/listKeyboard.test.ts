import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  isTypingTarget,
  listKeyAction,
  moveListCursor,
  reconcileListCursor,
} from "./listKeyboard.ts";

const NO_MODS = {
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
};

test("arrows and j/k both move, Enter opens, Space toggles, Delete deletes", () => {
  assert.equal(listKeyAction("ArrowDown", NO_MODS), "down");
  assert.equal(listKeyAction("j", NO_MODS), "down");
  assert.equal(listKeyAction("ArrowUp", NO_MODS), "up");
  assert.equal(listKeyAction("k", NO_MODS), "up");
  assert.equal(listKeyAction("Enter", NO_MODS), "open");
  assert.equal(listKeyAction(" ", NO_MODS), "toggle");
  assert.equal(listKeyAction("Delete", NO_MODS), "delete");
  assert.equal(listKeyAction("x", NO_MODS), null);
  assert.equal(listKeyAction("Escape", NO_MODS), null);
});

test("no modifier may ride along — Shift+Delete and Ctrl+J do nothing", () => {
  // Shift+Delete is the permanent-delete chord elsewhere; this app's
  // Delete always asks and moves to Trash, so the shifted form is inert.
  assert.equal(listKeyAction("Delete", { ...NO_MODS, shiftKey: true }), null);
  // Shift+J is a capital letter, not a move.
  assert.equal(listKeyAction("J", { ...NO_MODS, shiftKey: true }), null);
  assert.equal(listKeyAction("j", { ...NO_MODS, ctrlKey: true }), null);
  assert.equal(listKeyAction("j", { ...NO_MODS, metaKey: true }), null);
  assert.equal(listKeyAction("Enter", { ...NO_MODS, altKey: true }), null);
  assert.equal(listKeyAction(" ", { ...NO_MODS, ctrlKey: true }), null);
});

test("the typing guard names the same four field shapes as the shell", () => {
  assert.equal(isTypingTarget("INPUT", false), true);
  assert.equal(isTypingTarget("TEXTAREA", false), true);
  assert.equal(isTypingTarget("SELECT", false), true);
  assert.equal(isTypingTarget("DIV", true), true);
  assert.equal(isTypingTarget("DIV", false), false);
  assert.equal(isTypingTarget("BUTTON", false), false);
  assert.equal(isTypingTarget(undefined, undefined), false);
});

test("the first move lands on the nearest end; ends clamp, never wrap", () => {
  const ids = [10, 20, 30];
  assert.equal(moveListCursor(ids, null, 1), 10);
  assert.equal(moveListCursor(ids, null, -1), 30);
  assert.equal(moveListCursor(ids, 10, 1), 20);
  assert.equal(moveListCursor(ids, 20, -1), 10);
  assert.equal(moveListCursor(ids, 30, 1), 30, "no wrap past the last row");
  assert.equal(moveListCursor(ids, 10, -1), 10, "no wrap past the first row");
  // A cursor whose row left the list starts again from the nearest end.
  assert.equal(moveListCursor(ids, 99, 1), 10);
  assert.equal(moveListCursor(ids, 99, -1), 30);
  assert.equal(moveListCursor([], null, 1), null);
});

test("the cursor keeps its place by index when its row leaves the list", () => {
  // Deleted from the middle: the next row takes the cursor.
  assert.equal(reconcileListCursor([10, 30], 20, [10, 20, 30]), 30);
  // Deleted from the end: the cursor steps back one.
  assert.equal(reconcileListCursor([10, 20], 30, [10, 20, 30]), 20);
  // Still present, or never set: untouched.
  assert.equal(reconcileListCursor([10, 20], 20, [10, 20, 30]), 20);
  assert.equal(reconcileListCursor([10, 20], null, [10, 20]), null);
  // Nothing left, or a cursor from some other list: cleared.
  assert.equal(reconcileListCursor([], 20, [10, 20]), null);
  assert.equal(reconcileListCursor([10, 20], 99, [10, 20]), null);
});

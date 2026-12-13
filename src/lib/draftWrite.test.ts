import { strict as assert } from "node:assert";
import { test } from "node:test";
import { draftWriteFailed, resetDraftWriteNotice } from "./draftWrite.ts";

test("a failed draft write is reported once per session", () => {
  resetDraftWriteNotice();
  let calls = 0;
  const notify = () => {
    calls += 1;
  };
  draftWriteFailed(notify);
  draftWriteFailed(notify);
  draftWriteFailed(notify);
  assert.equal(calls, 1);
});

test("a new session reports again", () => {
  resetDraftWriteNotice();
  let calls = 0;
  draftWriteFailed(() => {
    calls += 1;
  });
  resetDraftWriteNotice();
  draftWriteFailed(() => {
    calls += 1;
  });
  assert.equal(calls, 2);
});

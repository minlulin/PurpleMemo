// "The day changed, redraw the panel": the phone's one-way request from the
// pairing card to whoever holds today's plan.
//
// The test is the contract the two screens rely on — one call, every subscriber,
// and a subscriber that throws costing nobody else its refresh.

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { onWidgetRefreshNeeded, requestWidgetRefresh } from "./widgetEvents.ts";

test("a request reaches every subscriber once, and an unsubscribed one never", () => {
  const calls: string[] = [];
  const stopA = onWidgetRefreshNeeded(() => calls.push("a"));
  const stopB = onWidgetRefreshNeeded(() => calls.push("b"));
  requestWidgetRefresh();
  assert.deepEqual(calls, ["a", "b"]);
  stopA();
  requestWidgetRefresh();
  assert.deepEqual(calls, ["a", "b", "b"]);
  stopB();
  requestWidgetRefresh();
  assert.deepEqual(calls, ["a", "b", "b"], "nothing is listening now");
});

test("one throwing subscriber does not stop the others", () => {
  const calls: string[] = [];
  const stopBad = onWidgetRefreshNeeded(() => {
    throw new Error("no plan to publish");
  });
  const stopGood = onWidgetRefreshNeeded(() => calls.push("good"));
  assert.doesNotThrow(() => requestWidgetRefresh());
  assert.deepEqual(calls, ["good"]);
  stopBad();
  stopGood();
});

test("unsubscribing twice is harmless, and no listener survives it", () => {
  const calls: number[] = [];
  const stop = onWidgetRefreshNeeded(() => calls.push(1));
  stop();
  stop();
  requestWidgetRefresh();
  assert.deepEqual(calls, []);
});

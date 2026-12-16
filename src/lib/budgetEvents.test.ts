import { strict as assert } from "node:assert";
import { test } from "node:test";
import { notifyBudgetChanged, onBudgetChanged } from "./budgetEvents.ts";

test("budget listeners hear a change and can unsubscribe", () => {
  let calls = 0;
  const stop = onBudgetChanged(() => {
    calls += 1;
  });
  notifyBudgetChanged();
  assert.equal(calls, 1);
  stop();
  notifyBudgetChanged();
  assert.equal(calls, 1);
});

test("a throwing listener does not stop the others", () => {
  const calls: string[] = [];
  const stopBad = onBudgetChanged(() => {
    throw new Error("bad listener");
  });
  const stopGood = onBudgetChanged(() => calls.push("good"));
  assert.doesNotThrow(() => notifyBudgetChanged());
  assert.deepEqual(calls, ["good"]);
  stopBad();
  stopGood();
});

import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  applyPayment,
  assertWholeCents,
  formatMMK,
  fromCents,
  isPartialAmount,
  MAX_AMOUNT_CENTS,
  outstandingCents,
  parseMMK,
} from "./money.ts";

test("assertWholeCents refuses a value that is not a whole number", () => {
  assert.doesNotThrow(() => assertWholeCents(0, "amount"));
  assert.doesNotThrow(() => assertWholeCents(-5, "amount"));
  assert.throws(
    () => assertWholeCents(12.5, "amount"),
    /whole number of cents/,
  );
  assert.throws(
    () => assertWholeCents(Number.MAX_SAFE_INTEGER + 2, "amount"),
    /whole number of cents/,
  );
});

test("fromCents converts cents back to major units", () => {
  assert.equal(fromCents(1250), 12.5);
  assert.equal(fromCents(1999), 19.99);
});

test("formatMMK shows major units with separators + 2 decimals", () => {
  assert.equal(formatMMK(1_250_000), "12,500.00");
  assert.equal(formatMMK(12_500_000), "125,000.00");
  assert.equal(formatMMK(5), "0.05");
  assert.equal(formatMMK(0), "0.00");
});

test("outstandingCents is never negative (cash basis)", () => {
  assert.equal(outstandingCents(10_000, 3_000), 7_000);
  assert.equal(
    outstandingCents(3_000, 5_000),
    0,
    "overpayment must not go negative",
  );
  assert.equal(outstandingCents(3_000, 0), 3_000);
});

test("applyPayment never overpays and reports what counted", () => {
  assert.deepEqual(applyPayment(10_000, 3_000, 4_000), {
    newPaidCents: 7_000,
    appliedCents: 4_000,
  });
  assert.deepEqual(applyPayment(10_000, 9_000, 5_000), {
    newPaidCents: 10_000,
    appliedCents: 1_000,
    // The extra 4,000 never counts — promises/unpaid are never income.
  });
  assert.deepEqual(applyPayment(10_000, 10_000, 1_000), {
    newPaidCents: 10_000,
    appliedCents: 0,
  });
});

test("parseMMK parses user amount input to integer cents (edge)", () => {
  assert.equal(parseMMK("1234.56"), 123456);
  assert.equal(parseMMK("1234"), 123400);
  assert.equal(parseMMK("1,234.56"), 123456);
  assert.equal(parseMMK("  50  "), 5000);
  assert.equal(parseMMK("0.05"), 5);
  assert.equal(parseMMK("12.3"), 1230);
  assert.equal(parseMMK(""), null);
  assert.equal(parseMMK("    "), null);
  assert.equal(parseMMK("abc"), null);
  assert.equal(parseMMK("-5"), null);
  assert.equal(parseMMK("1.2.3"), null);
  assert.equal(parseMMK("1.505"), null);
});

test("parseMMK rejects misplaced or malformed thousands separators", () => {
  // The regression: removing every comma before validating turned "1,,2" into
  // 1,200.00 while the form's own partial check called the same text invalid —
  // a paste could multiply an amount by a hundred.
  assert.equal(parseMMK("1,,2"), null);
  assert.equal(isPartialAmount("1,,2"), false);
  for (const raw of [
    ",5",
    "1,2,3",
    "1,2345",
    "1,234,56",
    "1234,567",
    "1,234,",
    "12,34.56",
    "1,23,456",
    "1 234",
    "1,234.5.6",
  ]) {
    assert.equal(parseMMK(raw), null, raw);
  }

  // Correct grouping is still accepted, with or without a fraction.
  assert.equal(parseMMK("1,234"), 123_400);
  assert.equal(parseMMK("12,345"), 1_234_500);
  assert.equal(parseMMK("1,234,567"), 123_456_700);
  assert.equal(parseMMK("1,234,567.89"), 123_456_789);
});

test("parseMMK is exact and bounded: cents are always safe integers (A3)", () => {
  // The ceiling itself is representable and exact, and so is everything under
  // it — including values where `Number(x) * 100` used to drift.
  assert.ok(Number.isSafeInteger(MAX_AMOUNT_CENTS));
  assert.equal(parseMMK("10000000000000"), MAX_AMOUNT_CENTS);
  assert.equal(parseMMK("10000000000000.00"), MAX_AMOUNT_CENTS);
  assert.equal(parseMMK("9999999999999.99"), 999_999_999_999_999);
  assert.equal(parseMMK("1234567890.12"), 123_456_789_012);

  // One cent over the ceiling is refused — the same `null` the UI already
  // renders as its normal invalid-amount error, not a new error path.
  assert.equal(parseMMK("10000000000000.01"), null);
  assert.equal(parseMMK("99999999999999999999"), null);

  // The regression this exists for: this input used to return
  // 900719925474099200 — an unsafe integer that `db.rs` bound as SQLite REAL.
  assert.equal(parseMMK("9007199254740993"), null);

  // The contract, stated as a property: whatever this function returns is a
  // safe integer, so no caller can forward a float to the database.
  for (const raw of [
    "0",
    "0.01",
    "1",
    "1,234.56",
    "9999999999999.99",
    "10000000000000",
    "9007199254740991",
    "9007199254740993",
    "12345678901234567",
    "99999999999999999999",
  ]) {
    const cents = parseMMK(raw);
    assert.ok(
      cents === null || Number.isSafeInteger(cents),
      `${raw} produced a non-safe integer: ${cents}`,
    );
  }
});

test("isPartialAmount lets a half-typed amount through (no error mid-edit)", () => {
  // Everything parseMMK rejects only because it is unfinished.
  assert.equal(isPartialAmount(""), true);
  assert.equal(isPartialAmount("12"), true);
  assert.equal(isPartialAmount("12."), true);
  assert.equal(isPartialAmount("12.5"), true);
  assert.equal(isPartialAmount("12.55"), true);
  assert.equal(isPartialAmount("1,234."), true);
  assert.equal(isPartialAmount("1,"), true);
  assert.equal(isPartialAmount("1,2"), true);
  assert.equal(isPartialAmount("1,23"), true);
  assert.equal(isPartialAmount("1,234,5"), true);
  assert.equal(isPartialAmount(".5"), true);
  assert.equal(isPartialAmount("  7 "), true);

  // Genuinely wrong input is not "still typing". The same grammar decides this
  // as `parseMMK`, so a separator the parser refuses is never called partial.
  assert.equal(isPartialAmount("abc"), false);
  assert.equal(isPartialAmount("1.2.3"), false);
  assert.equal(isPartialAmount("1.234"), false);
  assert.equal(isPartialAmount("-5"), false);
  assert.equal(isPartialAmount("1,,2"), false);
  assert.equal(isPartialAmount(",5"), false);
  assert.equal(isPartialAmount("1,2,3"), false);
  assert.equal(isPartialAmount("1,2345"), false);
  assert.equal(isPartialAmount("5."), true);
});

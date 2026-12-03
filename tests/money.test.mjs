import test from "node:test";
import assert from "node:assert/strict";
import { add, compare, MAX_AMOUNT, MoneyError, parseAmount, parsePositiveAmount, percentOf, subtract, toMinorUnits } from "../src/lib/money.js";

function code(fn) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof MoneyError, "expected MoneyError, received " + error.name);
    return error.code;
  }
  assert.fail("expected the call to be rejected");
}

test("amounts parse exactly and normalize to two decimal places", () => {
  assert.equal(parseAmount("48000"), "48000.00");
  assert.equal(parseAmount("48000.5"), "48000.50");
  assert.equal(parseAmount("48000.50"), "48000.50");
  assert.equal(parseAmount(20500.5), "20500.50");
  assert.equal(parseAmount("0"), "0.00");
  assert.equal(parseAmount(MAX_AMOUNT), MAX_AMOUNT);
});

test("malformed and non-finite amounts are rejected instead of coerced", () => {
  for (const value of ["", " 5", "5 ", "01", "1.", ".5", "-5", "+5", "1,000", "1.005", "1e3", "0x10", null, undefined, {}, []]) {
    assert.equal(code(() => parseAmount(value)), "INVALID_AMOUNT", "accepted " + String(value));
  }
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e21]) {
    assert.equal(code(() => parseAmount(value)), "INVALID_AMOUNT", "accepted " + String(value));
  }
  assert.equal(code(() => parseAmount("10000000000")), "AMOUNT_TOO_LARGE");
  assert.equal(code(() => parseAmount("9999999999.991")), "INVALID_AMOUNT");
  assert.equal(code(() => parsePositiveAmount("0")), "INVALID_AMOUNT");
  assert.equal(parsePositiveAmount("0.01"), "0.01");
});

test("addition and subtraction stay exact where floating point drifts", () => {
  assert.equal(add("0.1", "0.2"), "0.30");
  assert.equal(add("100.05", "200.95"), "301.00");
  assert.equal(add("9999999999.98", "0.01"), "9999999999.99");
  assert.equal(code(() => add("9999999999.99", "0.01")), "AMOUNT_TOO_LARGE");
  assert.equal(subtract("100.00", "33.33"), "66.67");
  assert.equal(subtract("0.30", "0.10"), "0.20");
  assert.equal(subtract("1.00", "1.00"), "0.00");
  assert.equal(code(() => subtract("1.00", "2.00")), "NEGATIVE_RESULT");
});

test("comparison ignores representation and orders values numerically", () => {
  assert.equal(compare("100.5", "100.50"), 0);
  assert.equal(compare("0.01", "0.02"), -1);
  assert.equal(compare("2", "1.99"), 1);
  assert.equal(compare("0", "0.00"), 0);
});

test("percentage rounding is half up at paise and rates are bounded", () => {
  assert.equal(percentOf("1000", "10"), "100.00");
  assert.equal(percentOf("20500.50", 10), "2050.05");
  assert.equal(percentOf("0.05", "10"), "0.01");
  assert.equal(percentOf("0.04", "10"), "0.00");
  assert.equal(percentOf("100", "0"), "0.00");
  assert.equal(percentOf("100", "100"), "100.00");
  for (const rate of ["101", "-1", "10.555", "1e1", ""]) {
    assert.equal(code(() => percentOf("100", rate)), "INVALID_RATE", "accepted " + rate);
  }
});

test("minor units are exact integers", () => {
  assert.equal(toMinorUnits("48000.50"), 4800050n);
  assert.equal(toMinorUnits("0.01"), 1n);
  assert.equal(toMinorUnits(MAX_AMOUNT), 999999999999n);
});

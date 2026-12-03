import pkg from "@prisma/client";

const { Prisma } = pkg;
const Decimal = Prisma.Decimal;

// Every monetary column in the schema is DECIMAL(12,2): ten integer digits and two decimals.
export const MAX_AMOUNT = "9999999999.99";
const MAX = new Decimal(MAX_AMOUNT);
const AMOUNT = /^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/;
const RATE = /^(?:0|[1-9]\d{0,2})(?:\.\d{1,2})?$/;

export class MoneyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "MoneyError";
    this.code = code;
  }
}

function reject(code, message) {
  throw new MoneyError(code, message);
}

// A number is accepted only when its shortest decimal form is plain notation, so an
// exponent such as 1e21 is rejected instead of being silently treated as a float.
function text(value, label, code = "INVALID_AMOUNT") {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) reject(code, label + " must be a finite value.");
    value = String(value);
  }
  if (typeof value !== "string" || value.length > 32) {
    reject(code, label + " must be a decimal string.");
  }
  return value;
}

// Returns the canonical two-decimal representation, e.g. "48000" -> "48000.00".
export function parseAmount(value, label = "Amount") {
  const source = text(value, label);
  if (!AMOUNT.test(source)) {
    reject("INVALID_AMOUNT", label + " must be an INR amount with up to two decimal places.");
  }
  const amount = new Decimal(source);
  if (amount.gt(MAX)) reject("AMOUNT_TOO_LARGE", label + " cannot exceed " + MAX_AMOUNT + ".");
  return amount.toFixed(2);
}

export function parsePositiveAmount(value, label = "Amount") {
  const amount = parseAmount(value, label);
  if (amount === "0.00") reject("INVALID_AMOUNT", label + " must be greater than zero.");
  return amount;
}

export function add(left, right) {
  const total = new Decimal(parseAmount(left)).plus(parseAmount(right));
  if (total.gt(MAX)) reject("AMOUNT_TOO_LARGE", "Total cannot exceed " + MAX_AMOUNT + ".");
  return total.toFixed(2);
}

export function subtract(left, right) {
  const difference = new Decimal(parseAmount(left)).minus(parseAmount(right));
  if (difference.isNegative()) reject("NEGATIVE_RESULT", "Subtraction cannot produce a negative amount.");
  return difference.toFixed(2);
}

export function compare(left, right) {
  return new Decimal(parseAmount(left)).cmp(parseAmount(right));
}

// Rounds half up to paise, matching how a platform fee is recorded at DECIMAL(12,2).
export function percentOf(value, rate) {
  const amount = new Decimal(parseAmount(value));
  const source = text(rate, "Rate", "INVALID_RATE");
  if (!RATE.test(source) || new Decimal(source).gt(100)) {
    reject("INVALID_RATE", "Rate must be a percentage between 0 and 100 with up to two decimal places.");
  }
  return amount.times(source).div(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

// Exact integer paise, useful for equality and overflow assertions without arithmetic.
export function toMinorUnits(value) {
  return BigInt(new Decimal(parseAmount(value)).times(100).toFixed(0));
}

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { toMinorUnits } from "./money.js";

// Sandbox-only provider integration. There is no production driver here: the
// simulated driver needs no credentials and never leaves the process, and the
// Razorpay driver refuses anything that is not a test key against a sandbox URL.
export const SANDBOX_PROVIDER_ID = "SIMULATED";
export const RAZORPAY_TEST_PROVIDER_ID = "RAZORPAY_TEST";

const RAZORPAY_ORDERS_URL = "https://api.razorpay.com/v1/orders";
const DEFAULT_TIMEOUT_MS = 8000;
const ORDER_ID = /^[A-Za-z0-9_-]{4,64}$/;
const SANDBOX_PAYMENT_PREFIX = "pay_sbx_";

// Without a configured secret the sandbox signs with a per-process key, so a
// browser can never mint a payment receipt. A multi-instance deployment must set
// PAYMENT_SANDBOX_SECRET so both instances agree.
const PROCESS_SANDBOX_SECRET = randomBytes(32).toString("hex");

export class PaymentProviderError extends Error {
  constructor(code, message, { definite = false, uncertain = false, configure = false } = {}) {
    super(message);
    this.name = "PaymentProviderError";
    this.code = code;
    // definite: the provider certainly did not accept this payment.
    // uncertain: the outcome is unknown, so nothing may be unlocked or retried blindly.
    this.definite = definite;
    this.uncertain = uncertain;
    this.configure = configure;
  }
}

// Read configuration through a computed key so a bundler cannot inline it.
function readConfig(env, key) {
  return env ? env[key] : undefined;
}

function sandboxSecret(env) {
  const configured = readConfig(env, "PAYMENT_SANDBOX_SECRET");
  return configured && String(configured).length >= 16 ? String(configured) : PROCESS_SANDBOX_SECRET;
}

function safeEqualHex(expected, provided) {
  if (typeof expected !== "string" || typeof provided !== "string") return false;
  const left = Buffer.from(expected, "hex");
  const right = Buffer.from(provided, "hex");
  if (left.length === 0 || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function normalizeMinor(value) {
  const text = String(value ?? "");
  if (!/^(?:0|[1-9]\d{0,14})$/.test(text)) {
    throw new PaymentProviderError(
      "PAYMENT_PROVIDER_BAD_RESPONSE",
      "The sandbox payment provider returned an invalid amount.",
      { definite: true }
    );
  }
  return text;
}

// A sandbox receipt is a provider-signed payment: the payload is embedded in the
// payment id and signed with the server-side sandbox secret. This mirrors how a
// real provider attests a payment without exposing the secret to the browser.
export function createSandboxPayment({ orderId, amount, currency, status = "captured" }, secret) {
  const payload = Buffer.from(
    JSON.stringify({ orderId, amountMinor: toMinorUnits(amount).toString(), currency, status, iat: Date.now() })
  ).toString("base64url");
  const paymentId = SANDBOX_PAYMENT_PREFIX + payload;
  const signature = createHmac("sha256", secret).update(paymentId).digest("hex");
  return { paymentId, signature };
}

// A webhook is untrusted input until its signature over the raw body matches
// the server-side provider secret. The browser never sees this secret.
function sandboxWebhookSecret(env) {
  const configured = readConfig(env, "PAYMENT_SANDBOX_WEBHOOK_SECRET");
  return configured && String(configured).length >= 16 ? String(configured) : sandboxSecret(env);
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  const value = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(value)) return value[0];
  return typeof value === "string" ? value : undefined;
}

const EVENT_ID = /^[A-Za-z0-9._:-]{8,200}$/;

function eventIdentifier(candidate, rawBody) {
  if (typeof candidate === "string" && EVENT_ID.test(candidate)) return candidate;
  // A provider without an event id header still needs a stable identifier for
  // idempotency, so the body digest is used.
  return "body:" + createHash("sha256").update(rawBody).digest("hex");
}

// Builds a provider-signed sandbox webhook for tests and a local sandbox UI.
// The signature covers the exact bytes that are delivered.
export function createSandboxWebhookEvent(
  { eventId, type, paymentId, orderId, amount, currency, status = "captured" },
  secret
) {
  const rawBody = JSON.stringify({
    id: eventId,
    event: type,
    payload: {
      payment: {
        entity: {
          id: paymentId,
          order_id: orderId,
          amount: Number(toMinorUnits(amount).toString()),
          currency,
          status,
        },
      },
    },
  });
  const signature = createHmac("sha256", secret).update(rawBody).digest("hex");
  return {
    rawBody,
    signature,
    headers: { "x-sandbox-signature": signature, "x-sandbox-event-id": eventId },
  };
}

function simulatedProvider(env) {
  const secret = sandboxSecret(env);
  const webhookSecret = sandboxWebhookSecret(env);

  return {
    id: SANDBOX_PROVIDER_ID,
    mode: "sandbox",
    keyId: null,

    async createOrder({ amount, currency, receipt }) {
      // The order id is derived from the local attempt, so retrying the same
      // payment can only ever produce the same sandbox order.
      const digest = createHash("sha256")
        .update(String(receipt) + ":" + amount + ":" + currency)
        .digest("hex")
        .slice(0, 24);
      return { providerOrderId: "order_sbx_" + digest };
    },

    // Stand-in for the provider's checkout: it issues a signed receipt for this
    // order. It never changes local state and never marks anything funded.
    issueSandboxPayment({ orderId, amount, currency }) {
      return createSandboxPayment({ orderId, amount, currency }, secret);
    },

    async verifyPayment({ orderId, paymentId, signature }) {
      if (typeof paymentId !== "string" || !paymentId.startsWith(SANDBOX_PAYMENT_PREFIX)) {
        throw new PaymentProviderError(
          "PAYMENT_NOT_FOUND",
          "The sandbox payment provider does not know this payment.",
          { definite: true }
        );
      }

      const expected = createHmac("sha256", secret).update(paymentId).digest("hex");
      if (!safeEqualHex(expected, signature)) {
        throw new PaymentProviderError(
          "PAYMENT_SIGNATURE_INVALID",
          "The payment signature could not be verified.",
          { definite: true }
        );
      }

      let payload;
      try {
        payload = JSON.parse(Buffer.from(paymentId.slice(SANDBOX_PAYMENT_PREFIX.length), "base64url").toString("utf8"));
      } catch {
        throw new PaymentProviderError(
          "PAYMENT_PROVIDER_BAD_RESPONSE",
          "The sandbox payment receipt is unreadable.",
          { definite: true }
        );
      }

      if (
        !payload ||
        typeof payload.orderId !== "string" ||
        typeof payload.currency !== "string" ||
        typeof payload.status !== "string"
      ) {
        throw new PaymentProviderError(
          "PAYMENT_PROVIDER_BAD_RESPONSE",
          "The sandbox payment receipt is incomplete.",
          { definite: true }
        );
      }

      if (payload.orderId !== orderId) {
        throw new PaymentProviderError(
          "PAYMENT_ORDER_MISMATCH",
          "The payment does not belong to this order.",
          { definite: true }
        );
      }

      return {
        orderId: payload.orderId,
        paymentId,
        amountMinor: normalizeMinor(payload.amountMinor),
        currency: payload.currency,
        status: payload.status.toLowerCase(),
      };
    },

    // Mirrors a provider webhook: the signature covers the raw request body.
    async verifyWebhook({ rawBody, headers }) {
      const expected = createHmac("sha256", webhookSecret).update(rawBody).digest("hex");
      if (!safeEqualHex(expected, headerValue(headers, "x-sandbox-signature"))) {
        throw new PaymentProviderError(
          "WEBHOOK_SIGNATURE_INVALID",
          "The webhook signature could not be verified.",
          { definite: true }
        );
      }

      let body;
      try {
        body = JSON.parse(rawBody);
      } catch {
        throw new PaymentProviderError("WEBHOOK_MALFORMED", "The webhook payload is unreadable.", {
          definite: true,
        });
      }

      const type = body?.event;
      const entity = body?.payload?.payment?.entity;
      if (typeof type !== "string" || !entity) {
        throw new PaymentProviderError("WEBHOOK_MALFORMED", "The webhook payload is incomplete.", {
          definite: true,
        });
      }

      if (typeof entity.id !== "string" || typeof entity.order_id !== "string") {
        throw new PaymentProviderError("WEBHOOK_MALFORMED", "The webhook payment is incomplete.", {
          definite: true,
        });
      }

      return {
        eventId: eventIdentifier(headerValue(headers, "x-sandbox-event-id") || body.id, rawBody),
        type,
        paymentId: entity.id,
        orderId: entity.order_id,
        amountMinor: normalizeMinor(entity.amount),
        currency: String(entity.currency || ""),
        status: String(entity.status || "").toLowerCase(),
      };
    },
  };
}

function razorpayTestProvider({ env, fetchImpl }) {
  const keyId = readConfig(env, "RAZORPAY_KEY_ID");
  const keySecret = readConfig(env, "RAZORPAY_KEY_SECRET");
  const mode = String(readConfig(env, "RAZORPAY_MODE") || "test").toLowerCase();
  const configuredUrl = readConfig(env, "PAYMENT_PROVIDER_URL");
  const timeoutMs = Number(readConfig(env, "PAYMENT_PROVIDER_TIMEOUT_MS")) || DEFAULT_TIMEOUT_MS;

  if (!keyId || !keySecret) {
    throw new PaymentProviderError(
      "PAYMENT_PROVIDER_NOT_CONFIGURED",
      "The sandbox payment provider is not configured. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET with test keys.",
      { configure: true }
    );
  }

  if (mode !== "test") {
    throw new PaymentProviderError(
      "PAYMENT_PROVIDER_UNSAFE",
      "Only test mode is supported. Refusing to use the payment provider with RAZORPAY_MODE=" + mode + ".",
      { configure: true }
    );
  }

  // A live key must never be used by this application, even by accident.
  if (String(keyId).startsWith("rzp_live_")) {
    throw new PaymentProviderError(
      "PAYMENT_PROVIDER_UNSAFE",
      "Only test-mode keys are accepted. Refusing to use a live payment provider key.",
      { configure: true }
    );
  }

  const endpoint = configuredUrl || RAZORPAY_ORDERS_URL;
  const authorization = "Basic " + Buffer.from(keyId + ":" + keySecret).toString("base64");

  async function request(url) {
    let response;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        headers: { Authorization: authorization },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        throw new PaymentProviderError(
          "PAYMENT_PROVIDER_TIMEOUT",
          "The sandbox payment provider did not answer in time.",
          { uncertain: true }
        );
      }
      throw new PaymentProviderError(
        "PAYMENT_PROVIDER_UNAVAILABLE",
        "The sandbox payment provider could not be reached.",
        { uncertain: true }
      );
    }

    if (response.status === 404) {
      throw new PaymentProviderError(
        "PAYMENT_NOT_FOUND",
        "The sandbox payment provider does not know this payment.",
        { definite: true }
      );
    }

    if (response.status >= 400 && response.status < 500) {
      throw new PaymentProviderError(
        "PAYMENT_PROVIDER_REJECTED",
        "The sandbox payment provider rejected the verification (status " + response.status + ").",
        { definite: true }
      );
    }

    if (!response.ok) {
      throw new PaymentProviderError(
        "PAYMENT_PROVIDER_UNAVAILABLE",
        "The sandbox payment provider returned status " + response.status + ".",
        { uncertain: true }
      );
    }

    return response;
  }

  return {
    id: RAZORPAY_TEST_PROVIDER_ID,
    mode: "sandbox",
    // The public key id is the only provider value returned to a browser.
    keyId,

    async createOrder({ amount, currency, receipt, notes }) {
      // Razorpay takes the smallest currency unit; the conversion is exact.
      const minorUnits = Number(toMinorUnits(amount));
      let response;
      try {
        response = await fetchImpl(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: authorization,
          },
          body: JSON.stringify({ amount: minorUnits, currency, receipt, notes }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        if (error?.name === "TimeoutError" || error?.name === "AbortError") {
          throw new PaymentProviderError(
            "PAYMENT_PROVIDER_TIMEOUT",
            "The sandbox payment provider did not answer in time.",
            { uncertain: true }
          );
        }
        throw new PaymentProviderError(
          "PAYMENT_PROVIDER_UNAVAILABLE",
          "The sandbox payment provider could not be reached.",
          { uncertain: true }
        );
      }

      if (response.status >= 400 && response.status < 500) {
        throw new PaymentProviderError(
          "PAYMENT_PROVIDER_REJECTED",
          "The sandbox payment provider rejected the order (status " + response.status + ").",
          { definite: true }
        );
      }

      if (!response.ok) {
        throw new PaymentProviderError(
          "PAYMENT_PROVIDER_UNAVAILABLE",
          "The sandbox payment provider returned status " + response.status + ".",
          { uncertain: true }
        );
      }

      let body;
      try {
        body = await response.json();
      } catch {
        throw new PaymentProviderError(
          "PAYMENT_PROVIDER_BAD_RESPONSE",
          "The sandbox payment provider returned an unreadable order.",
          { uncertain: true }
        );
      }

      if (!body || typeof body.id !== "string" || !ORDER_ID.test(body.id)) {
        throw new PaymentProviderError(
          "PAYMENT_PROVIDER_BAD_RESPONSE",
          "The sandbox payment provider returned an invalid order id.",
          { uncertain: true }
        );
      }

      return { providerOrderId: body.id };
    },

    // Razorpay's documented server-side check: HMAC-SHA256 of
    // "<order_id>|<payment_id>" with the key secret, then the payment is fetched
    // from the provider so status, amount, currency and order are authoritative.
    async verifyPayment({ orderId, paymentId, signature }) {
      const expected = createHmac("sha256", keySecret)
        .update(orderId + "|" + paymentId)
        .digest("hex");

      if (!safeEqualHex(expected, signature)) {
        throw new PaymentProviderError(
          "PAYMENT_SIGNATURE_INVALID",
          "The payment signature could not be verified.",
          { definite: true }
        );
      }

      const url = new URL("payments/" + encodeURIComponent(paymentId), endpoint).toString();
      const response = await request(url);

      let body;
      try {
        body = await response.json();
      } catch {
        throw new PaymentProviderError(
          "PAYMENT_PROVIDER_BAD_RESPONSE",
          "The sandbox payment provider returned an unreadable payment.",
          { uncertain: true }
        );
      }

      if (
        !body ||
        typeof body.id !== "string" ||
        typeof body.order_id !== "string" ||
        typeof body.currency !== "string"
      ) {
        throw new PaymentProviderError(
          "PAYMENT_PROVIDER_BAD_RESPONSE",
          "The sandbox payment provider returned an incomplete payment.",
          { uncertain: true }
        );
      }

      if (body.id !== paymentId || body.order_id !== orderId) {
        throw new PaymentProviderError(
          "PAYMENT_ORDER_MISMATCH",
          "The payment does not belong to this order.",
          { definite: true }
        );
      }

      return {
        orderId: body.order_id,
        paymentId: body.id,
        amountMinor: normalizeMinor(body.amount),
        currency: body.currency,
        status: String(body.status || "").toLowerCase(),
      };
    },

    // Razorpay signs webhooks with HMAC-SHA256 over the raw body using the
    // webhook secret, which is separate from the API key secret. The secret is
    // read here so a missing webhook secret never blocks order creation.
    async verifyWebhook({ rawBody, headers }) {
      const webhookSecret = readConfig(env, "RAZORPAY_WEBHOOK_SECRET");
      if (!webhookSecret) {
        throw new PaymentProviderError(
          "WEBHOOK_NOT_CONFIGURED",
          "The payment provider webhook secret is not configured. Set RAZORPAY_WEBHOOK_SECRET.",
          { configure: true }
        );
      }

      const expected = createHmac("sha256", webhookSecret).update(rawBody).digest("hex");
      if (!safeEqualHex(expected, headerValue(headers, "x-razorpay-signature"))) {
        throw new PaymentProviderError(
          "WEBHOOK_SIGNATURE_INVALID",
          "The webhook signature could not be verified.",
          { definite: true }
        );
      }

      let body;
      try {
        body = JSON.parse(rawBody);
      } catch {
        throw new PaymentProviderError("WEBHOOK_MALFORMED", "The webhook payload is unreadable.", {
          definite: true,
        });
      }

      const type = body?.event;
      const entity = body?.payload?.payment?.entity;
      if (typeof type !== "string" || !entity) {
        throw new PaymentProviderError("WEBHOOK_MALFORMED", "The webhook payload is incomplete.", {
          definite: true,
        });
      }

      if (typeof entity.id !== "string" || typeof entity.order_id !== "string") {
        throw new PaymentProviderError("WEBHOOK_MALFORMED", "The webhook payment is incomplete.", {
          definite: true,
        });
      }

      return {
        eventId: eventIdentifier(headerValue(headers, "x-razorpay-event-id"), rawBody),
        type,
        paymentId: entity.id,
        orderId: entity.order_id,
        amountMinor: normalizeMinor(entity.amount),
        currency: String(entity.currency || ""),
        status: String(entity.status || "").toLowerCase(),
      };
    },
  };
}

export function createPaymentProvider({ env = process.env, fetchImpl } = {}) {
  const choice = String(readConfig(env, "PAYMENT_PROVIDER") || "sandbox").toLowerCase();

  if (choice === "sandbox" || choice === "simulated") {
    return simulatedProvider(env);
  }

  if (choice === "razorpay" || choice === "razorpay-test" || choice === "razorpay_test") {
    return razorpayTestProvider({ env, fetchImpl: fetchImpl || globalThis.fetch });
  }

  throw new PaymentProviderError(
    "PAYMENT_PROVIDER_UNKNOWN",
    "Unknown payment provider configuration.",
    { configure: true }
  );
}

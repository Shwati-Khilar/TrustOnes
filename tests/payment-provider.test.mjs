import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  PaymentProviderError,
  RAZORPAY_TEST_PROVIDER_ID,
  SANDBOX_PROVIDER_ID,
  createPaymentProvider,
  createSandboxPayment,
} from "../src/lib/payment-provider.js";

const secret = "test_secret_value";

function razorpayEnv(overrides = {}) {
  return {
    PAYMENT_PROVIDER: "razorpay",
    RAZORPAY_KEY_ID: "rzp_test_fixture",
    RAZORPAY_KEY_SECRET: secret,
    RAZORPAY_MODE: "test",
    ...overrides,
  };
}

function recorded(response) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return response;
  };
  return { calls, fetchImpl };
}

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function providerError(fn) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof PaymentProviderError, "expected PaymentProviderError, received " + error?.name);
    return error;
  }
  assert.fail("expected the provider to throw");
}

async function providerErrorAsync(promise) {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof PaymentProviderError, "expected PaymentProviderError, received " + error?.name);
    return error;
  }
  assert.fail("expected the provider call to reject");
}

test("the default sandbox provider needs no credentials and never touches the network", async () => {
  const provider = createPaymentProvider({ env: {} });
  assert.equal(provider.id, SANDBOX_PROVIDER_ID);
  assert.equal(provider.mode, "sandbox");
  assert.equal(provider.keyId, null);

  const first = await provider.createOrder({ amount: "1000.00", currency: "INR", receipt: "pay_1" });
  const again = await provider.createOrder({ amount: "1000.00", currency: "INR", receipt: "pay_1" });
  const other = await provider.createOrder({ amount: "1000.00", currency: "INR", receipt: "pay_2" });

  assert.match(first.providerOrderId, /^order_sbx_[a-f0-9]{24}$/);
  assert.equal(first.providerOrderId, again.providerOrderId);
  assert.notEqual(first.providerOrderId, other.providerOrderId);
});

test("an unconfigured provider is reported instead of inventing credentials", () => {
  const error = providerError(() =>
    createPaymentProvider({ env: { PAYMENT_PROVIDER: "razorpay" }, fetchImpl: async () => jsonResponse(200, { id: "order_x" }) })
  );
  assert.equal(error.code, "PAYMENT_PROVIDER_NOT_CONFIGURED");
  assert.equal(error.configure, true);
});

test("live or non-test provider configuration is refused before any request", () => {
  for (const env of [
    razorpayEnv({ RAZORPAY_KEY_ID: "rzp_live_fixture" }),
    razorpayEnv({ RAZORPAY_MODE: "live" }),
  ]) {
    const { calls, fetchImpl } = recorded(jsonResponse(200, { id: "order_never" }));
    const error = providerError(() => createPaymentProvider({ env, fetchImpl }));
    assert.equal(error.code, "PAYMENT_PROVIDER_UNSAFE");
    assert.equal(calls.length, 0);
  }
});

test("an unknown provider selection is a configuration error", () => {
  const error = providerError(() => createPaymentProvider({ env: { PAYMENT_PROVIDER: "paypal" } }));
  assert.equal(error.code, "PAYMENT_PROVIDER_UNKNOWN");
});

test("the test driver sends the exact minor-unit amount with test credentials", async () => {
  const { calls, fetchImpl } = recorded(jsonResponse(200, { id: "order_test_1" }));
  const provider = createPaymentProvider({ env: razorpayEnv(), fetchImpl });
  assert.equal(provider.id, RAZORPAY_TEST_PROVIDER_ID);
  assert.equal(provider.keyId, "rzp_test_fixture");

  const result = await provider.createOrder({
    amount: "4.35",
    currency: "INR",
    receipt: "pay_1",
    notes: { milestoneId: "m1", projectId: "p1" },
  });

  assert.deepEqual(result, { providerOrderId: "order_test_1" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.razorpay.com/v1/orders");
  assert.equal(calls[0].init.method, "POST");
  assert.match(calls[0].init.headers.Authorization, /^Basic /);
  assert.equal(
    Buffer.from(calls[0].init.headers.Authorization.slice(6), "base64").toString("utf8"),
    "rzp_test_fixture:" + secret
  );
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    amount: 435,
    currency: "INR",
    receipt: "pay_1",
    notes: { milestoneId: "m1", projectId: "p1" },
  });
  // The secret is never part of what the provider returns to the application.
  assert.ok(!JSON.stringify(result).includes(secret));
});

test("the largest supported amount converts to exact minor units", async () => {
  const { calls, fetchImpl } = recorded(jsonResponse(200, { id: "order_test_max" }));
  const provider = createPaymentProvider({ env: razorpayEnv(), fetchImpl });
  await provider.createOrder({ amount: "9999999999.99", currency: "INR", receipt: "pay_max" });
  assert.equal(JSON.parse(calls[0].init.body).amount, 999999999999);
});

test("a sandbox URL override keeps the driver local", async () => {
  const { calls, fetchImpl } = recorded(jsonResponse(200, { id: "order_local" }));
  const provider = createPaymentProvider({
    env: razorpayEnv({ PAYMENT_PROVIDER_URL: "http://127.0.0.1:9999/orders" }),
    fetchImpl,
  });
  await provider.createOrder({ amount: "10.00", currency: "INR", receipt: "pay_local" });
  assert.equal(calls[0].url, "http://127.0.0.1:9999/orders");
});

test("provider failures are classified so a retry cannot duplicate an order", async () => {
  const rejected = await providerErrorAsync(
    createPaymentProvider({ env: razorpayEnv(), fetchImpl: async () => jsonResponse(400, { error: { description: "bad" } }) })
      .createOrder({ amount: "10.00", currency: "INR", receipt: "pay_1" })
  );
  assert.equal(rejected.code, "PAYMENT_PROVIDER_REJECTED");
  assert.equal(rejected.definite, true);
  assert.equal(rejected.uncertain, false);

  const failed = await providerErrorAsync(
    createPaymentProvider({ env: razorpayEnv(), fetchImpl: async () => jsonResponse(500, {}) })
      .createOrder({ amount: "10.00", currency: "INR", receipt: "pay_1" })
  );
  assert.equal(failed.code, "PAYMENT_PROVIDER_UNAVAILABLE");
  assert.equal(failed.definite, false);
  assert.equal(failed.uncertain, true);
});

test("timeouts and connection errors stay uncertain", async () => {
  const timeout = await providerErrorAsync(
    createPaymentProvider({
      env: razorpayEnv(),
      fetchImpl: async () => {
        throw Object.assign(new Error("The operation was aborted"), { name: "TimeoutError" });
      },
    }).createOrder({ amount: "10.00", currency: "INR", receipt: "pay_1" })
  );
  assert.equal(timeout.code, "PAYMENT_PROVIDER_TIMEOUT");
  assert.equal(timeout.uncertain, true);

  const offline = await providerErrorAsync(
    createPaymentProvider({
      env: razorpayEnv(),
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
    }).createOrder({ amount: "10.00", currency: "INR", receipt: "pay_1" })
  );
  assert.equal(offline.code, "PAYMENT_PROVIDER_UNAVAILABLE");
  assert.equal(offline.uncertain, true);
});

test("an unreadable or incomplete order response is uncertain", async () => {
  const noId = await providerErrorAsync(
    createPaymentProvider({ env: razorpayEnv(), fetchImpl: async () => jsonResponse(200, {}) })
      .createOrder({ amount: "10.00", currency: "INR", receipt: "pay_1" })
  );
  assert.equal(noId.code, "PAYMENT_PROVIDER_BAD_RESPONSE");
  assert.equal(noId.uncertain, true);

  const unreadable = await providerErrorAsync(
    createPaymentProvider({
      env: razorpayEnv(),
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("bad json"); } }),
    }).createOrder({ amount: "10.00", currency: "INR", receipt: "pay_1" })
  );
  assert.equal(unreadable.code, "PAYMENT_PROVIDER_BAD_RESPONSE");
  assert.equal(unreadable.uncertain, true);
});

const sandboxSecret = "unit-test-sandbox-secret";

function sandbox() {
  return createPaymentProvider({ env: { PAYMENT_SANDBOX_SECRET: sandboxSecret } });
}

test("a sandbox receipt verifies only with the same secret and order", async () => {
  const provider = sandbox();
  const receipt = provider.issueSandboxPayment({ orderId: "order_unit_1", amount: "4.35", currency: "INR" });

  assert.deepEqual(
    await provider.verifyPayment({ orderId: "order_unit_1", paymentId: receipt.paymentId, signature: receipt.signature }),
    { orderId: "order_unit_1", paymentId: receipt.paymentId, amountMinor: "435", currency: "INR", status: "captured" }
  );

  const otherSecret = createPaymentProvider({ env: { PAYMENT_SANDBOX_SECRET: "a-different-sandbox-secret" } });
  const foreign = await providerErrorAsync(
    otherSecret.verifyPayment({ orderId: "order_unit_1", paymentId: receipt.paymentId, signature: receipt.signature })
  );
  assert.equal(foreign.code, "PAYMENT_SIGNATURE_INVALID");
  assert.equal(foreign.definite, true);

  const forged = await providerErrorAsync(
    provider.verifyPayment({ orderId: "order_unit_1", paymentId: receipt.paymentId, signature: "0".repeat(64) })
  );
  assert.equal(forged.code, "PAYMENT_SIGNATURE_INVALID");

  const wrongOrder = await providerErrorAsync(
    provider.verifyPayment({ orderId: "order_unit_2", paymentId: receipt.paymentId, signature: receipt.signature })
  );
  assert.equal(wrongOrder.code, "PAYMENT_ORDER_MISMATCH");

  const unknown = await providerErrorAsync(
    provider.verifyPayment({ orderId: "order_unit_1", paymentId: "pay_sbx_unknown", signature: receipt.signature })
  );
  assert.equal(unknown.code, "PAYMENT_SIGNATURE_INVALID");
});

test("a sandbox receipt preserves its signed status and minor units", async () => {
  const provider = sandbox();
  for (const status of ["failed", "pending", "authorized"]) {
    const receipt = createSandboxPayment(
      { orderId: "order_unit_3", amount: "10.00", currency: "INR", status },
      sandboxSecret
    );
    const verified = await provider.verifyPayment({
      orderId: "order_unit_3",
      paymentId: receipt.paymentId,
      signature: receipt.signature,
    });
    assert.equal(verified.status, status);
    assert.equal(verified.amountMinor, "1000");
  }
});

test("razorpay verification checks the signature and then the provider payment", async () => {
  const orderId = "order_test_verify";
  const paymentId = "pay_test_verify";
  const signature = createHmac("sha256", secret).update(orderId + "|" + paymentId).digest("hex");
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return jsonResponse(200, {
      id: paymentId,
      order_id: orderId,
      amount: 435,
      currency: "INR",
      status: "captured",
    });
  };

  const provider = createPaymentProvider({ env: razorpayEnv(), fetchImpl });
  const verified = await provider.verifyPayment({ orderId, paymentId, signature });

  assert.deepEqual(verified, { orderId, paymentId, amountMinor: "435", currency: "INR", status: "captured" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.razorpay.com/v1/payments/" + paymentId);
  assert.equal(calls[0].init.method, "GET");
  assert.match(calls[0].init.headers.Authorization, /^Basic /);
});

test("razorpay verification rejects a bad signature without asking the provider", async () => {
  const { calls, fetchImpl } = recorded(jsonResponse(200, {}));
  const provider = createPaymentProvider({ env: razorpayEnv(), fetchImpl });

  const error = await providerErrorAsync(
    provider.verifyPayment({ orderId: "order_a", paymentId: "pay_a", signature: "0".repeat(64) })
  );
  assert.equal(error.code, "PAYMENT_SIGNATURE_INVALID");
  assert.equal(error.definite, true);
  assert.equal(calls.length, 0);
});

test("razorpay verification classifies unknown, mismatched, failed and unavailable payments", async () => {
  const orderId = "order_test_verify";
  const paymentId = "pay_test_verify";
  const signature = createHmac("sha256", secret).update(orderId + "|" + paymentId).digest("hex");

  const missing = await providerErrorAsync(
    createPaymentProvider({ env: razorpayEnv(), fetchImpl: async () => jsonResponse(404, {}) })
      .verifyPayment({ orderId, paymentId, signature })
  );
  assert.equal(missing.code, "PAYMENT_NOT_FOUND");
  assert.equal(missing.definite, true);

  const mismatched = await providerErrorAsync(
    createPaymentProvider({
      env: razorpayEnv(),
      fetchImpl: async () => jsonResponse(200, {
        id: paymentId, order_id: "order_other", amount: 435, currency: "INR", status: "captured",
      }),
    }).verifyPayment({ orderId, paymentId, signature })
  );
  assert.equal(mismatched.code, "PAYMENT_ORDER_MISMATCH");

  const failed = await createPaymentProvider({
    env: razorpayEnv(),
    fetchImpl: async () => jsonResponse(200, {
      id: paymentId, order_id: orderId, amount: 435, currency: "INR", status: "failed",
    }),
  }).verifyPayment({ orderId, paymentId, signature });
  assert.equal(failed.status, "failed");

  const outage = await providerErrorAsync(
    createPaymentProvider({ env: razorpayEnv(), fetchImpl: async () => jsonResponse(500, {}) })
      .verifyPayment({ orderId, paymentId, signature })
  );
  assert.equal(outage.code, "PAYMENT_PROVIDER_UNAVAILABLE");
  assert.equal(outage.uncertain, true);
});

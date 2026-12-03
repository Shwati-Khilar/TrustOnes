import { createSandboxPayment } from "../src/lib/payment-provider.js";

// Shared setup for suites that need a genuinely funded milestone now that the
// legacy direct-funding endpoint is retired (S4.7A). The fixture server must be
// started with PAYMENT_SANDBOX_SECRET set to the same value.
export const SANDBOX_SECRET = "s47-sandbox-funding-secret";

export function mintSandboxReceipt(orderId, amount, { secret = SANDBOX_SECRET, currency = "INR" } = {}) {
  return {
    orderId,
    ...createSandboxPayment({ orderId, amount, currency, status: "captured" }, secret),
  };
}

export async function startSandboxOrder(session, projectId, milestoneId) {
  const response = await session.request(
    "/api/projects/" + projectId + "/milestones/" + milestoneId + "/payment",
    { method: "POST", headers: { "Content-Type": "application/json" } }
  );
  const body = await response.json().catch(() => ({}));
  if (response.status !== 201 && response.status !== 200) {
    throw new Error("sandbox order failed: " + response.status + " " + JSON.stringify(body));
  }
  return body.checkout.orderId;
}

// Order -> provider-signed sandbox receipt -> server-side verification. Returns the
// verification body so a caller can assert on the confirmed funding.
export async function fundMilestoneWithVerifiedPayment(session, projectId, milestoneId, amount, options = {}) {
  const orderId = await startSandboxOrder(session, projectId, milestoneId);
  const receipt = mintSandboxReceipt(orderId, amount, options);

  const response = await session.request(
    "/api/projects/" + projectId + "/milestones/" + milestoneId + "/payment/verify",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(receipt),
    }
  );
  const body = await response.json().catch(() => ({}));

  if (response.status !== 200) {
    throw new Error("payment verification failed: " + response.status + " " + JSON.stringify(body));
  }

  return { ...body, orderId, receipt };
}

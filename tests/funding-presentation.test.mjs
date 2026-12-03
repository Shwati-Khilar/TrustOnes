import assert from "node:assert/strict";
import test from "node:test";
import {
  fundingStage,
  fundingStageCopy,
  fundingView,
  fundingErrorCopy,
} from "../src/lib/funding-presentation.js";

const milestone = (status, funding) => ({ status, funding });

test("an unfunded milestone awaits funding and can start", () => {
  const view = fundingView(milestone("PENDING", null));
  assert.equal(fundingStage(milestone("PENDING", null)), "AWAITING_FUNDING");
  assert.equal(view.label, "Awaiting funding");
  assert.equal(view.canStart, true);
  assert.equal(view.canResume, false);
  assert.equal(view.workUnlocked, false);
  assert.equal(view.canSubmit, false);
  assert.match(view.detail, /fund/i);
});

test("a funding record without an order stays pending, not initiated", () => {
  const view = fundingView(
    milestone("PENDING", {
      status: "PAYMENT_PENDING",
      payments: [{ status: "CREATED", hasProviderOrder: false }],
    })
  );
  assert.equal(view.stage, "PAYMENT_PENDING");
  assert.equal(view.label, "Payment pending");
  assert.equal(view.canStart, false);
  assert.equal(view.canResume, false);
  assert.equal(view.workUnlocked, false);
  assert.match(view.detail, /reconcil/i);
});

test("a recorded sandbox order is payment initiated and can resume", () => {
  const view = fundingView(
    milestone("PENDING", {
      status: "PAYMENT_PENDING",
      payments: [{ status: "CREATED", hasProviderOrder: true }],
    })
  );
  assert.equal(view.stage, "PAYMENT_INITIATED");
  assert.equal(view.label, "Payment initiated");
  assert.equal(view.canResume, true);
  assert.equal(view.canStart, false);
  assert.equal(view.workUnlocked, false);
});

test("a failed attempt offers a fresh start", () => {
  const view = fundingView(
    milestone("PENDING", {
      status: "PAYMENT_PENDING",
      payments: [{ status: "FAILED", hasProviderOrder: false }],
    })
  );
  assert.equal(view.stage, "PAYMENT_FAILED");
  assert.equal(view.label, "Payment failed");
  assert.equal(view.canStart, true);
  assert.equal(view.canResume, false);
  assert.match(view.detail, /nothing was charged/i);
});

test("verified funding unlocks work and submission", () => {
  const funded = fundingView(
    milestone("IN_PROGRESS", {
      status: "FUNDED_LOCKED",
      payments: [{ status: "VERIFIED", hasProviderOrder: true }],
    })
  );
  assert.equal(funded.stage, "FUNDED");
  assert.equal(funded.label, "Funded");
  assert.equal(funded.workUnlocked, true);
  assert.equal(funded.canSubmit, true);
  assert.equal(funded.canStart, false);
  assert.equal(funded.canResume, false);

  const submitted = fundingView(
    milestone("SUBMITTED", { status: "UNDER_REVIEW", payments: [] })
  );
  assert.equal(submitted.workUnlocked, true, "reviewed funding keeps work unlocked");
});

test("funded escrow alone does not unlock a milestone that has not started", () => {
  const view = fundingView(
    milestone("PENDING", { status: "FUNDED_LOCKED", payments: [] })
  );
  assert.equal(view.stage, "FUNDED");
  assert.equal(view.workUnlocked, false);
  assert.equal(view.canSubmit, false);
});

test("a revision request keeps a funded milestone submittable", () => {
  const view = fundingView(
    milestone("REJECTED", { status: "REVISION_REQUESTED", payments: [] })
  );
  assert.equal(view.stage, "FUNDED");
  assert.equal(view.workUnlocked, true);
  assert.equal(view.canSubmit, true);
  assert.equal(fundingStageCopy(view.stage).label, "Funded");
});

test("every funding stage has presentation copy", () => {
  for (const stage of [
    "AWAITING_FUNDING",
    "PAYMENT_PENDING",
    "PAYMENT_INITIATED",
    "PAYMENT_FAILED",
    "FUNDED",
  ]) {
    const copy = fundingStageCopy(stage);
    assert.ok(copy.label.length > 0, stage + " label");
    assert.ok(copy.detail.length > 0, stage + " detail");
    assert.match(copy.tone, /border-/);
  }
});

test("funding failures become visible, actionable messages", () => {
  const already = fundingErrorCopy({ status: 409, code: "ALREADY_FUNDED", message: "" });
  assert.equal(already.retryable, false);
  assert.match(already.message, /already funded/i);

  const reconcile = fundingErrorCopy({
    status: 409,
    code: "PAYMENT_RECONCILIATION_REQUIRED",
  });
  assert.equal(reconcile.retryable, false);
  assert.match(reconcile.message, /reconcil/i);

  const conflict = fundingErrorCopy({ status: 409, code: "PAYMENT_CONFLICT" });
  assert.equal(conflict.retryable, true);

  const network = fundingErrorCopy({ network: true, status: 0 });
  assert.equal(network.retryable, true);
  assert.match(network.message, /nothing was charged/i);

  const unavailable = fundingErrorCopy({ status: 503, code: "PAYMENT_STATUS_UNKNOWN" });
  assert.ok(unavailable.message.length > 0);

  // The server's own message is kept when it adds information.
  const custom = fundingErrorCopy({
    status: 502,
    code: "PAYMENT_PROVIDER_REJECTED",
    message: "The sandbox provider rejected the order. Nothing was charged; retry the payment.",
  });
  assert.match(custom.message, /Nothing was charged/);

  // No refusal ever produces an empty message.
  for (const result of [
    {},
    { status: 400 },
    { status: 500 },
    { status: 409, code: "UNKNOWN_CODE" },
  ]) {
    const copy = fundingErrorCopy(result);
    assert.ok(copy.title.length > 0);
    assert.ok(copy.message.length > 0);
  }
});

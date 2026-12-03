import { toMinorUnits } from "./money";
import { failFunding, moneyText } from "./funding-eligibility";

// The one place that turns a provider-verified payment into locked funding. Both
// the client verification endpoint and provider webhooks call this inside a
// transaction that already holds `lockProject`, so the two paths can never
// independently create a second funding record for the same attempt.
export async function settleVerifiedPayment(tx, {
  projectId,
  milestoneId,
  orderId,
  paymentId,
  amountMinor,
  currency,
  webhookEventId = null,
}) {
  const payment = await tx.paymentTransaction.findFirst({
    where: {
      providerOrderId: orderId,
      funding: { milestoneId, milestone: { projectId } },
    },
    include: { funding: true },
  });

  if (!payment) {
    failFunding(409, "PAYMENT_ATTEMPT_NOT_FOUND", "No payment attempt matches this order.");
  }

  // Replay: this exact payment already funded the milestone.
  if (payment.status === "VERIFIED") {
    if (payment.providerPaymentId === paymentId) {
      return { replayed: true, payment, funding: payment.funding };
    }
    failFunding(
      409,
      "ALREADY_VERIFIED",
      "This milestone's payment was already verified with a different provider payment."
    );
  }

  if (payment.status !== "CREATED") {
    failFunding(409, "PAYMENT_ATTEMPT_NOT_OPEN", "This payment attempt is no longer open.");
  }

  if (payment.providerPaymentId && payment.providerPaymentId !== paymentId) {
    failFunding(
      409,
      "PAYMENT_ALREADY_USED",
      "This payment attempt is already associated with another provider payment."
    );
  }

  if (String(toMinorUnits(moneyText(payment.amount))) !== String(amountMinor)) {
    failFunding(409, "PAYMENT_AMOUNT_MISMATCH", "The paid amount does not match this milestone.");
  }

  if (payment.currency !== currency) {
    failFunding(409, "PAYMENT_CURRENCY_MISMATCH", "The paid currency does not match this milestone.");
  }

  const funding = payment.funding;
  if (funding.status !== "PAYMENT_PENDING") {
    failFunding(409, "ALREADY_FUNDED", "Milestone has already been funded.");
  }

  // One provider payment may only ever settle one attempt.
  const used = await tx.paymentTransaction.findFirst({
    where: { providerPaymentId: paymentId, id: { not: payment.id } },
    select: { id: true },
  });
  if (used) {
    failFunding(
      409,
      "PAYMENT_ALREADY_USED",
      "This provider payment is already recorded against another payment attempt."
    );
  }

  const marked = await tx.paymentTransaction.updateMany({
    where: { id: payment.id, status: "CREATED" },
    data: {
      status: "VERIFIED",
      providerPaymentId: paymentId,
      verifiedAt: new Date(),
      ...(webhookEventId ? { rawWebhookEventId: webhookEventId } : {}),
    },
  });
  if (marked.count !== 1) {
    failFunding(409, "PAYMENT_CONFLICT", "The payment attempt changed while it was verified.");
  }

  const funded = await tx.milestoneFunding.updateMany({
    where: { id: funding.id, status: "PAYMENT_PENDING" },
    data: { status: "FUNDED_LOCKED", fundedAt: new Date() },
  });
  if (funded.count !== 1) {
    failFunding(409, "PAYMENT_CONFLICT", "The funding record changed while it was verified.");
  }

  const moved = await tx.milestone.updateMany({
    where: { id: milestoneId, projectId, status: "PENDING" },
    data: { status: "IN_PROGRESS" },
  });
  if (moved.count !== 1) {
    failFunding(409, "PAYMENT_CONFLICT", "The milestone changed while it was being funded.");
  }

  const stored = await tx.paymentTransaction.findUniqueOrThrow({
    where: { id: payment.id },
    include: { funding: true },
  });

  return { replayed: false, payment: stored, funding: stored.funding };
}

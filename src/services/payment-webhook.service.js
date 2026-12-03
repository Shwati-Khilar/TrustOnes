import { prisma } from "@/lib/prisma";
import { AccountInputError } from "@/lib/account-api";
import { toMinorUnits } from "@/lib/money";
import { lockProject } from "@/lib/project-lock";
import { PaymentProviderError, createPaymentProvider } from "@/lib/payment-provider";
import {
  assertFreelancerAvailable,
  assertMilestonePending,
  assertPlanEligibility,
  assertProjectFundable,
  failFunding,
  moneyText,
} from "@/lib/funding-eligibility";
import { settleVerifiedPayment } from "@/lib/payment-settlement";

// Only the events that can settle an S4 sandbox funding are handled. Payout,
// refund, release and dispute events are deliberately ignored, not implemented.
const CAPTURED_EVENT = "payment.captured";
const FAILED_EVENT = "payment.failed";
const MAX_BODY_BYTES = 100000;

function reply(status, code, message, extra = {}) {
  return { success: status < 400, status, code, message, ...extra };
}

function isEventType(value) {
  return typeof value === "string" && /^[a-z0-9_.]{3,80}$/.test(value);
}

export async function handlePaymentWebhook(rawBody, headers) {
  try {
    if (typeof rawBody !== "string" || rawBody.length === 0) {
      return reply(400, "WEBHOOK_MALFORMED", "The webhook body is empty.");
    }
    if (rawBody.length > MAX_BODY_BYTES) {
      return reply(413, "WEBHOOK_TOO_LARGE", "The webhook body is too large.");
    }

    let provider;
    try {
      provider = createPaymentProvider();
    } catch (error) {
      if (!(error instanceof PaymentProviderError)) throw error;
      return reply(503, error.code, error.message);
    }

    if (typeof provider.verifyWebhook !== "function") {
      return reply(
        503,
        "WEBHOOK_NOT_CONFIGURED",
        "The configured payment provider does not support webhooks."
      );
    }

    // Signature verification happens before any parsing or database work, so an
    // unauthenticated event can never create a record.
    let event;
    try {
      event = await provider.verifyWebhook({ rawBody, headers });
    } catch (error) {
      if (!(error instanceof PaymentProviderError)) throw error;
      if (error.uncertain || error.configure) return reply(503, error.code, error.message);
      const status =
        error.code === "WEBHOOK_SIGNATURE_INVALID" || error.code === "WEBHOOK_MALFORMED" ? 400 : 409;
      return reply(status, error.code, error.message);
    }

    if (!isEventType(event.type)) {
      return reply(400, "WEBHOOK_MALFORMED", "The webhook event type is invalid.");
    }

    // Awaited so a refusal inside the settlement transaction is reported as a
    // webhook response, never as an unhandled route rejection.
    if (event.type === CAPTURED_EVENT) return await captured(event);
    if (event.type === FAILED_EVENT) return await failed(event);

    return reply(200, "WEBHOOK_IGNORED", "This event type is not handled.");
  } catch (error) {
    // Every validation and lifecycle refusal is a deliberate, expected outcome.
    // The shape check also covers a class that a bundler duplicated into another
    // chunk, where `instanceof` no longer matches but the fields are intact.
    if (error instanceof AccountInputError || typeof error?.fundingCode === "string") {
      return reply(error.status || 409, error.fundingCode || "WEBHOOK_CONFLICT", error.message);
    }
    // A uniqueness refusal (the same order, payment or event recorded twice) is a
    // conflict, not a server failure: the provider may retry the delivery.
    if (error?.code === "P2002" || error?.code === "P2034") {
      return reply(409, "WEBHOOK_CONFLICT", "The webhook could not be applied. Please retry.");
    }
    console.error("PAYMENT_WEBHOOK_FAILED", { name: error?.name, code: error?.code });
    return reply(500, "WEBHOOK_FAILED", "The webhook could not be processed.");
  }
}

async function captured(event) {
  if (!event.orderId || !event.paymentId) {
    return reply(400, "WEBHOOK_MALFORMED", "The webhook is missing payment identifiers.");
  }

  // A captured event for a payment the provider has not settled is not applied.
  if (event.status !== "captured") {
    return reply(200, "WEBHOOK_IGNORED", "This payment is not captured.");
  }

  const located = await prisma.paymentTransaction.findFirst({
    where: { providerOrderId: event.orderId },
    select: {
      id: true,
      funding: { select: { milestoneId: true, milestone: { select: { projectId: true } } } },
    },
  });

  if (!located?.funding?.milestone) {
    return reply(200, "WEBHOOK_IGNORED", "No local payment attempt matches this order.");
  }

  const projectId = located.funding.milestone.projectId;
  const milestoneId = located.funding.milestoneId;

  const outcome = await prisma.$transaction(async (tx) => {
    const project = await lockProject(tx, projectId);

    const payment = await tx.paymentTransaction.findFirst({
      where: { id: located.id, funding: { milestoneId } },
      include: { funding: true },
    });

    if (!payment) {
      failFunding(409, "PAYMENT_ATTEMPT_NOT_FOUND", "No local payment attempt matches this order.");
    }

    // A duplicate delivery, or a webhook that lost the race to the client
    // verification endpoint, is an idempotent success.
    if (payment.status === "VERIFIED") {
      if (payment.providerPaymentId === event.paymentId) return { replayed: true };
      failFunding(
        409,
        "ALREADY_VERIFIED",
        "This milestone's payment was already verified with a different provider payment."
      );
    }

    if (payment.status !== "CREATED") {
      failFunding(409, "PAYMENT_ATTEMPT_NOT_OPEN", "This payment attempt is no longer open.");
    }

    const milestone = await tx.milestone.findFirst({
      where: { id: milestoneId, projectId },
      select: { id: true, status: true, planItemId: true, amount: true },
    });
    if (!milestone) failFunding(404, "MILESTONE_NOT_FOUND", "Milestone not found.");

    // A webhook funds an already agreed milestone through the same eligibility
    // rules the client verification endpoint uses.
    assertProjectFundable(project);
    await assertFreelancerAvailable(tx, project);
    assertMilestonePending(milestone);
    await assertPlanEligibility(tx, projectId, milestone);

    return settleVerifiedPayment(tx, {
      projectId,
      milestoneId,
      orderId: event.orderId,
      paymentId: event.paymentId,
      amountMinor: event.amountMinor,
      currency: event.currency,
      webhookEventId: event.eventId,
    });
  });

  console.info("PAYMENT_WEBHOOK_SETTLED", {
    eventId: event.eventId,
    replayed: outcome.replayed,
  });

  return reply(
    200,
    outcome.replayed ? "PAYMENT_ALREADY_VERIFIED" : "PAYMENT_VERIFIED",
    outcome.replayed ? "This payment was already verified." : "The payment was verified.",
    { replayed: outcome.replayed }
  );
}

async function failed(event) {
  if (!event.orderId) {
    return reply(400, "WEBHOOK_MALFORMED", "The webhook is missing an order identifier.");
  }

  const located = await prisma.paymentTransaction.findFirst({
    where: { providerOrderId: event.orderId },
    select: { id: true, status: true, amount: true, currency: true },
  });

  if (!located) {
    return reply(200, "WEBHOOK_IGNORED", "No local payment attempt matches this order.");
  }

  // A failure event must never undo a settled payment, and a started checkout
  // must not be closed by a stale or conflicting event.
  if (located.status === "VERIFIED" || located.status === "AUTHORIZED" || located.status === "CAPTURED") {
    return reply(200, "WEBHOOK_IGNORED", "This payment is already settled.");
  }
  if (located.status === "FAILED" || located.status === "CANCELLED") {
    return reply(200, "PAYMENT_ALREADY_FAILED", "This payment was already recorded as failed.");
  }
  if (located.status !== "CREATED") {
    return reply(200, "WEBHOOK_IGNORED", "This payment attempt is not open.");
  }

  const expectedMinor = String(toMinorUnits(moneyText(located.amount)));
  if (event.amountMinor && String(event.amountMinor) !== expectedMinor) {
    return reply(200, "WEBHOOK_IGNORED", "The event does not match this payment attempt.");
  }
  if (event.currency && event.currency !== located.currency) {
    return reply(200, "WEBHOOK_IGNORED", "The event does not match this payment attempt.");
  }

  const moved = await prisma.paymentTransaction.updateMany({
    where: { id: located.id, status: "CREATED" },
    data: { status: "FAILED" },
  });

  if (moved.count !== 1) {
    return reply(200, "PAYMENT_ALREADY_FAILED", "This payment was already recorded as failed.");
  }

  return reply(200, "PAYMENT_FAILED", "The payment attempt was recorded as failed.");
}

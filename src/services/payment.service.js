import { prisma } from "@/lib/prisma";
import { AccountInputError } from "@/lib/account-api";
import { lockProject } from "@/lib/project-lock";
import {
  FUNDING_CURRENCY,
  LIVE_PAYMENT_STATUSES,
  assertFundingClient,
  assertFreelancerAvailable,
  assertIdempotencyKey,
  assertMilestonePending,
  assertPlanEligibility,
  assertProjectFundable,
  failFunding,
  fundingAmounts,
  isFundedFundingStatus,
  moneyText,
} from "@/lib/funding-eligibility";
import { PaymentProviderError, createPaymentProvider } from "@/lib/payment-provider";

// Sandbox payment initiation. An order is created for an eligible milestone and
// recorded against a local PaymentTransaction, but nothing is unlocked: the
// milestone only leaves PENDING once a payment is verified (a later phase).
function failure(status, code, message, extra = {}) {
  return { success: false, status, code, message, ...extra };
}

function checkoutResponse({ provider, payment, milestone, reused }) {
  const sameProvider = payment.provider === provider.id;

  return {
    success: true,
    status: reused ? 200 : 201,
    code: reused ? "PAYMENT_ORDER_REUSED" : "PAYMENT_ORDER_CREATED",
    message: reused
      ? "A sandbox payment order already exists for this milestone."
      : "Sandbox payment order created. Work stays locked until the payment is verified.",
    reused,

    // Only what a sandbox checkout needs. No secrets, no internal ids and no
    // participant details beyond the milestone the client already owns.
    checkout: {
      provider: payment.provider,
      mode: provider.mode,
      orderId: payment.providerOrderId,
      amount: moneyText(payment.amount),
      currency: payment.currency,
      keyId: sameProvider ? provider.keyId ?? null : null,
    },
    payment: {
      status: payment.status,
      provider: payment.provider,
    },
    milestone: {
      id: milestone.id,
      title: milestone.title,
      status: milestone.status,
      amount: moneyText(milestone.amount),
    },
  };
}

async function markPaymentFailed(paymentId, projectId) {
  try {
    await prisma.$transaction(async (tx) => {
      await lockProject(tx, projectId);
      await tx.paymentTransaction.updateMany({
        where: { id: paymentId, status: "CREATED" },
        data: { status: "FAILED" },
      });
    });
  } catch (error) {
    // Leaving the attempt claimed is safe: it blocks new orders instead of
    // allowing a duplicate one.
    console.error("PAYMENT_MARK_FAILED_ERROR", error);
  }
}

export async function initiateMilestonePayment(clientId, projectId, milestoneId, options = {}) {
  try {
    assertIdempotencyKey(options.idempotencyKey);

    if (typeof projectId !== "string" || !projectId || typeof milestoneId !== "string" || !milestoneId) {
      return failure(404, "MILESTONE_NOT_FOUND", "Milestone not found.");
    }

    // Resolve the provider before writing anything. A missing sandbox
    // configuration must not leave a pending attempt behind.
    let provider;
    try {
      provider = createPaymentProvider();
    } catch (error) {
      if (error instanceof PaymentProviderError) {
        return failure(503, error.code, error.message);
      }
      throw error;
    }

    // Step 1: claim the single live payment attempt for this milestone.
    // The project lock serializes this with every other funding, order and plan
    // change, so two initiations cannot both create an attempt.
    const claim = await prisma.$transaction(async (tx) => {
      const project = await lockProject(tx, projectId);
      assertFundingClient(project, clientId);

      const milestone = await tx.milestone.findFirst({
        where: { id: milestoneId, projectId },
        include: {
          funding: {
            include: {
              payments: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
            },
          },
        },
      });

      if (!milestone) {
        failFunding(404, "MILESTONE_NOT_FOUND", "Milestone not found.");
      }

      // An already funded milestone is reported as such before any lifecycle or
      // plan check, so a retry never looks like a generic status error.
      if (milestone.funding && isFundedFundingStatus(milestone.funding.status)) {
        failFunding(409, "ALREADY_FUNDED", "Milestone has already been funded.");
      }

      assertProjectFundable(project);
      const freelancer = await assertFreelancerAvailable(tx, project);
      assertMilestonePending(milestone);
      await assertPlanEligibility(tx, projectId, milestone);
      const amounts = fundingAmounts(milestone);

      const funding = milestone.funding;

      if (funding) {
        if (isFundedFundingStatus(funding.status)) {
          failFunding(409, "ALREADY_FUNDED", "Milestone has already been funded.");
        }

        if (funding.status !== "PAYMENT_PENDING") {
          failFunding(
            409,
            "PAYMENT_STATE_UNSUPPORTED",
            "This milestone's funding state cannot start a new payment."
          );
        }

        const live = funding.payments.find((payment) => LIVE_PAYMENT_STATUSES.includes(payment.status));

        if (live) {
          if (!live.providerOrderId) {
            // The previous provider call had an unknown outcome. Refusing here is
            // what stops a second order being created for the same money.
            failFunding(
              409,
              "PAYMENT_RECONCILIATION_REQUIRED",
              "A previous sandbox order request has an unknown outcome. Do not retry blindly; the attempt must be reconciled first."
            );
          }
          return { reused: true, payment: live, milestone, amounts };
        }
      }

      const pendingFunding =
        funding ||
        (await tx.milestoneFunding.create({
          data: {
            milestoneId,
            clientId,
            freelancerId: freelancer.id,
            amount: amounts.amount,
            platformFee: amounts.platformFee,
            freelancerReceivable: amounts.freelancerReceivable,
            // Escrow stays explicitly pending: no money is locked by an order.
            status: "PAYMENT_PENDING",
          },
        }));

      const payment = await tx.paymentTransaction.create({
        data: {
          milestoneFundingId: pendingFunding.id,
          clientId,
          provider: provider.id,
          amount: amounts.amount,
          currency: FUNDING_CURRENCY,
          status: "CREATED",
        },
      });

      return { reused: false, payment, milestone, amounts };
    });

    if (claim.reused) {
      return checkoutResponse({ provider, payment: claim.payment, milestone: claim.milestone, reused: true });
    }

    // Step 2: call the provider outside the transaction. No database lock is held
    // across network I/O, and the attempt row already prevents a duplicate.
    let order;
    try {
      order = await provider.createOrder({
        amount: moneyText(claim.payment.amount),
        currency: claim.payment.currency,
        receipt: claim.payment.id,
        notes: { milestoneId, projectId },
      });
    } catch (error) {
      if (!(error instanceof PaymentProviderError)) throw error;

      if (error.configure) {
        return failure(503, error.code, error.message);
      }

      if (error.definite) {
        // The provider certainly did not create an order, so the attempt can be
        // closed and a later initiation may start a fresh one.
        await markPaymentFailed(claim.payment.id, projectId);
        return failure(
          502,
          "PAYMENT_PROVIDER_REJECTED",
          "The sandbox payment provider rejected the order. Nothing was charged; retry the payment.",
          { retryable: true }
        );
      }

      // Unknown outcome (timeout, 5xx, unreadable response): keep the attempt
      // claimed so no second order can be created for the same milestone.
      return failure(
        503,
        "PAYMENT_STATUS_UNKNOWN",
        "The sandbox payment provider did not confirm the order. The attempt is held for reconciliation instead of retrying blindly.",
        { requiresReconciliation: true }
      );
    }

    // Step 3: attach the provider order id to the existing attempt.
    const stored = await prisma.$transaction(async (tx) => {
      await lockProject(tx, projectId);
      const updated = await tx.paymentTransaction.updateMany({
        where: { id: claim.payment.id, status: "CREATED", providerOrderId: null },
        data: { providerOrderId: order.providerOrderId },
      });

      const payment = await tx.paymentTransaction.findUnique({ where: { id: claim.payment.id } });
      if (!payment) {
        failFunding(404, "PAYMENT_NOT_FOUND", "Payment attempt not found.");
      }

      if (updated.count !== 1 && payment.providerOrderId !== order.providerOrderId) {
        failFunding(
          409,
          "PAYMENT_CONFLICT",
          "The payment attempt changed while the order was being created."
        );
      }

      return payment;
    });

    return checkoutResponse({ provider, payment: stored, milestone: claim.milestone, reused: false });
  } catch (error) {
    if (error instanceof AccountInputError) {
      return failure(error.status, error.fundingCode || "PAYMENT_REJECTED", error.message);
    }

    const conflictCodes = new Set(["P2002", "P2034", "P2028", "40001", "40P01"]);
    if (conflictCodes.has(error.code) || /deadlock|could not serialize/i.test(error.message || "")) {
      return failure(
        409,
        "PAYMENT_CONFLICT",
        "A payment is already being initiated for this milestone. Refresh and try again."
      );
    }

    if (error.code === "P2025") {
      return failure(404, "MILESTONE_NOT_FOUND", "Milestone not found.");
    }

    console.error("INITIATE_PAYMENT_SERVICE_ERROR", error);
    return failure(500, "PAYMENT_FAILED", "Unable to initiate the sandbox payment.");
  }
}

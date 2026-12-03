import { prisma } from "@/lib/prisma";
import { AccountInputError } from "@/lib/account-api";
import { toMinorUnits } from "@/lib/money";
import { lockProject } from "@/lib/project-lock";
import {
  LIVE_PAYMENT_STATUSES,
  assertFundingClient,
  assertFreelancerAvailable,
  assertMilestonePending,
  assertPlanEligibility,
  assertProjectFundable,
  failFunding,
  isFundedFundingStatus,
  moneyText,
} from "@/lib/funding-eligibility";
import { PaymentProviderError, createPaymentProvider } from "@/lib/payment-provider";
import { settleVerifiedPayment } from "@/lib/payment-settlement";

// Server-side verification of a sandbox payment. A browser callback is never
// trusted: the provider must attest the payment, and only then does the funding
// record move from PAYMENT_PENDING to FUNDED_LOCKED.
const ORDER_ID = /^order_[A-Za-z0-9_-]{4,120}$/;
const SIGNATURE = /^[a-fA-F0-9]{64}$/;
const ALLOWED_FIELDS = new Set(["orderId", "paymentId", "signature"]);

function failure(status, code, message, extra = {}) {
  return { success: false, status, code, message, ...extra };
}

function parseVerificationInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    failFunding(400, "PAYMENT_INPUT_INVALID", "Provide the provider order id, payment id and signature.");
  }

  for (const key of Object.keys(input)) {
    if (!ALLOWED_FIELDS.has(key)) {
      failFunding(400, "PAYMENT_INPUT_INVALID", "Unexpected verification field.");
    }
  }

  const orderId = typeof input.orderId === "string" ? input.orderId.trim() : "";
  const paymentId = typeof input.paymentId === "string" ? input.paymentId.trim() : "";
  const signature = typeof input.signature === "string" ? input.signature.trim() : "";

  if (!ORDER_ID.test(orderId)) {
    failFunding(400, "PAYMENT_INPUT_INVALID", "Provide a valid provider order id.");
  }
  if (paymentId.length < 8 || paymentId.length > 4096) {
    failFunding(400, "PAYMENT_INPUT_INVALID", "Provide a valid provider payment id.");
  }
  if (!SIGNATURE.test(signature)) {
    failFunding(400, "PAYMENT_INPUT_INVALID", "Provide a valid provider signature.");
  }

  return { orderId, paymentId, signature };
}

function paymentView(payment) {
  return {
    status: payment.status,
    provider: payment.provider,
    providerPaymentId: payment.providerPaymentId,
    amount: moneyText(payment.amount),
    currency: payment.currency,
    verifiedAt: payment.verifiedAt ? payment.verifiedAt.toISOString() : null,
  };
}

function fundingView(funding) {
  return {
    status: funding.status,
    amount: moneyText(funding.amount),
    fundedAt: funding.fundedAt ? funding.fundedAt.toISOString() : null,
  };
}

function milestoneView(milestone) {
  return {
    id: milestone.id,
    title: milestone.title,
    status: milestone.status,
    amount: moneyText(milestone.amount),
  };
}

function verifiedResult(result, replayed) {
  return {
    success: true,
    status: 200,
    code: replayed ? "PAYMENT_ALREADY_VERIFIED" : "PAYMENT_VERIFIED",
    message: replayed
      ? "This sandbox payment was already verified."
      : "Sandbox payment verified. The milestone is now funded and unlocked.",
    replayed,
    payment: paymentView(result.payment),
    funding: fundingView(result.funding),
    // The successful verification unlocks work, so the milestone is reported as
    // started without re-reading it after the transaction.
    milestone: milestoneView({ ...result.milestone, status: "IN_PROGRESS" }),
  };
}

export async function verifyMilestonePayment(clientId, projectId, milestoneId, input) {
  try {
    const verification = parseVerificationInput(input);

    if (typeof projectId !== "string" || !projectId || typeof milestoneId !== "string" || !milestoneId) {
      return failure(404, "MILESTONE_NOT_FOUND", "Milestone not found.");
    }

    let provider;
    try {
      provider = createPaymentProvider();
    } catch (error) {
      if (error instanceof PaymentProviderError) {
        return failure(503, error.code, error.message);
      }
      throw error;
    }

    // Step 1: locate the local attempt and refuse anything that cannot lead to a
    // single, first-time funding transition. Read under the project lock so the
    // attempt cannot change between validation and persistence.
    const attempt = await prisma.$transaction(async (tx) => {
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

      const funding = milestone.funding;
      if (!funding) {
        failFunding(
          409,
          "NO_PAYMENT_TO_VERIFY",
          "No sandbox payment has been started for this milestone."
        );
      }

      // A repeated verification of the same payment is an idempotent read, even
      // though the milestone is no longer pending.
      const alreadyVerified = funding.payments.find((payment) => payment.status === "VERIFIED");
      if (alreadyVerified) {
        if (alreadyVerified.providerPaymentId === verification.paymentId) {
          return { replayed: true, payment: alreadyVerified, funding, milestone };
        }
        failFunding(
          409,
          "ALREADY_VERIFIED",
          "This milestone's payment was already verified with a different provider payment."
        );
      }

      if (isFundedFundingStatus(funding.status)) {
        failFunding(409, "ALREADY_FUNDED", "Milestone has already been funded.");
      }

      if (funding.status !== "PAYMENT_PENDING") {
        failFunding(
          409,
          "PAYMENT_STATE_UNSUPPORTED",
          "This milestone's funding state cannot verify a payment."
        );
      }

      const live = funding.payments.find((payment) => LIVE_PAYMENT_STATUSES.includes(payment.status));

      if (!live || !live.providerOrderId) {
        failFunding(
          409,
          "PAYMENT_RECONCILIATION_REQUIRED",
          "This milestone has no confirmed sandbox order to verify."
        );
      }

      if (live.providerOrderId !== verification.orderId) {
        failFunding(
          409,
          "PAYMENT_ORDER_MISMATCH",
          "This order does not belong to the milestone's payment attempt."
        );
      }

      if (live.providerPaymentId && live.providerPaymentId !== verification.paymentId) {
        failFunding(
          409,
          "PAYMENT_ALREADY_USED",
          "This payment attempt is already associated with another provider payment."
        );
      }

      // Work is only unlocked for a milestone that may still be worked on.
      assertProjectFundable(project);
      await assertFreelancerAvailable(tx, project);
      assertMilestonePending(milestone);
      await assertPlanEligibility(tx, projectId, milestone);

      const used = await tx.paymentTransaction.findFirst({
        where: { providerPaymentId: verification.paymentId, id: { not: live.id } },
        select: { id: true },
      });
      if (used) {
        failFunding(
          409,
          "PAYMENT_ALREADY_USED",
          "This provider payment is already recorded against another payment attempt."
        );
      }

      return { replayed: false, payment: live, funding, milestone };
    });

    if (attempt.replayed) {
      return verifiedResult(attempt, true);
    }

    // Step 2: ask the provider. Nothing is written until it confirms the payment.
    let receipt;
    try {
      receipt = await provider.verifyPayment(verification);
    } catch (error) {
      if (!(error instanceof PaymentProviderError)) throw error;

      if (error.uncertain || error.configure) {
        return failure(503, error.code, error.message, { requiresReconciliation: true });
      }

      const status = error.code === "PAYMENT_SIGNATURE_INVALID" ? 400 : 409;
      return failure(status, error.code, error.message);
    }

    if (
      !receipt ||
      receipt.orderId !== verification.orderId ||
      receipt.paymentId !== verification.paymentId
    ) {
      return failure(409, "PAYMENT_ORDER_MISMATCH", "The provider payment does not match this order.");
    }

    if (receipt.status !== "captured") {
      return failure(
        409,
        "PAYMENT_NOT_CAPTURED",
        "The sandbox provider has not captured this payment."
      );
    }

    const expectedMinor = toMinorUnits(moneyText(attempt.payment.amount)).toString();
    if (String(receipt.amountMinor) !== expectedMinor) {
      return failure(409, "PAYMENT_AMOUNT_MISMATCH", "The paid amount does not match this milestone.");
    }

    if (receipt.currency !== attempt.payment.currency) {
      return failure(409, "PAYMENT_CURRENCY_MISMATCH", "The paid currency does not match this milestone.");
    }

    // Step 3: one transaction moves payment, escrow and milestone together via the
    // same settlement path the webhook uses, so the two can never double fund.
    const result = await prisma.$transaction(async (tx) => {
      await lockProject(tx, projectId);

      const settled = await settleVerifiedPayment(tx, {
        projectId,
        milestoneId,
        orderId: verification.orderId,
        paymentId: verification.paymentId,
        amountMinor: receipt.amountMinor,
        currency: receipt.currency,
      });

      return { ...settled, milestone: attempt.milestone };
    });

    return verifiedResult(result, result.replayed);
  } catch (error) {
    if (error instanceof AccountInputError) {
      return failure(error.status, error.fundingCode || "PAYMENT_REJECTED", error.message);
    }

    const conflictCodes = new Set(["P2002", "P2034", "P2028", "40001", "40P01"]);
    if (conflictCodes.has(error.code) || /deadlock|could not serialize/i.test(error.message || "")) {
      return failure(
        409,
        "PAYMENT_CONFLICT",
        "This payment is already being verified. Refresh and try again."
      );
    }

    if (error.code === "P2025") {
      return failure(404, "MILESTONE_NOT_FOUND", "Milestone not found.");
    }

    console.error("VERIFY_PAYMENT_SERVICE_ERROR", error);
    return failure(500, "PAYMENT_VERIFICATION_FAILED", "Unable to verify the sandbox payment.");
  }
}

// Sandbox-only stand-in for the provider checkout: it issues a signed receipt for
// the order that already exists locally. It authorises nothing by itself.
export async function issueSandboxPayment(clientId, projectId, milestoneId) {
  try {
    if (typeof projectId !== "string" || !projectId || typeof milestoneId !== "string" || !milestoneId) {
      return failure(404, "MILESTONE_NOT_FOUND", "Milestone not found.");
    }

    let provider;
    try {
      provider = createPaymentProvider();
    } catch (error) {
      if (error instanceof PaymentProviderError) {
        return failure(503, error.code, error.message);
      }
      throw error;
    }

    if (typeof provider.issueSandboxPayment !== "function") {
      return failure(
        409,
        "SANDBOX_SIMULATION_UNAVAILABLE",
        "The configured payment provider does not support sandbox simulation."
      );
    }

    const context = await prisma.$transaction(async (tx) => {
      const project = await lockProject(tx, projectId);
      assertFundingClient(project, clientId);

      const milestone = await tx.milestone.findFirst({
        where: { id: milestoneId, projectId },
        include: {
          funding: {
            include: { payments: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } },
          },
        },
      });

      if (!milestone) {
        failFunding(404, "MILESTONE_NOT_FOUND", "Milestone not found.");
      }

      const funding = milestone.funding;
      if (!funding) {
        failFunding(409, "NO_PAYMENT_TO_VERIFY", "Start a sandbox payment before simulating it.");
      }
      if (isFundedFundingStatus(funding.status)) {
        failFunding(409, "ALREADY_FUNDED", "Milestone has already been funded.");
      }
      if (funding.status !== "PAYMENT_PENDING") {
        failFunding(409, "PAYMENT_STATE_UNSUPPORTED", "This milestone's funding state cannot be simulated.");
      }

      const live = funding.payments.find((payment) => LIVE_PAYMENT_STATUSES.includes(payment.status));
      if (!live || !live.providerOrderId) {
        failFunding(
          409,
          "PAYMENT_RECONCILIATION_REQUIRED",
          "This milestone has no confirmed sandbox order to simulate."
        );
      }

      assertProjectFundable(project);
      assertMilestonePending(milestone);
      await assertPlanEligibility(tx, projectId, milestone);

      return {
        orderId: live.providerOrderId,
        amount: moneyText(live.amount),
        currency: live.currency,
      };
    });

    const receipt = provider.issueSandboxPayment(context);

    return {
      success: true,
      status: 200,
      code: "SANDBOX_PAYMENT_ISSUED",
      message: "Sandbox payment issued. Verify it to fund the milestone.",
      sandbox: {
        orderId: context.orderId,
        paymentId: receipt.paymentId,
        signature: receipt.signature,
      },
      amount: context.amount,
      currency: context.currency,
    };
  } catch (error) {
    if (error instanceof AccountInputError) {
      return failure(error.status, error.fundingCode || "PAYMENT_REJECTED", error.message);
    }

    console.error("SANDBOX_PAYMENT_SERVICE_ERROR", error);
    return failure(500, "SANDBOX_PAYMENT_FAILED", "Unable to issue the sandbox payment.");
  }
}

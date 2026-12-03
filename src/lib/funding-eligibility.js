import { AccountInputError } from "./account-api";
import { add, compare, parsePositiveAmount, percentOf, subtract } from "./money";

// Sandbox funding policy. The rate and currency are server constants so a browser
// can never influence what is charged.
export const PLATFORM_FEE_RATE = "10";
export const FUNDING_CURRENCY = "INR";

// Funding states that already represent locked money. Nothing in this set may be
// funded or re-ordered, and retries may only replay the original record.
export const FUNDED_FUNDING_STATUSES = [
  "FUNDED_LOCKED",
  "UNDER_REVIEW",
  "REVISION_REQUESTED",
  "RELEASED",
  "PARTIALLY_RELEASED",
  "REFUND_PENDING",
  "REFUNDED",
  "DISPUTED",
];

// Payment attempts that still occupy the milestone's single live attempt.
export const LIVE_PAYMENT_STATUSES = ["CREATED", "AUTHORIZED", "CAPTURED"];

export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

export function failFunding(status, code, message) {
  const error = new AccountInputError(message, status);
  error.fundingCode = code;
  throw error;
}

export function moneyText(value) {
  return value.toFixed(2);
}

export function isFundedFundingStatus(status) {
  return FUNDED_FUNDING_STATUSES.includes(status);
}

// Every check below reads the stored rows only. No amount, id or party is ever
// taken from the request body.
export function assertFundingClient(project, clientId) {
  if (project.clientId !== clientId) {
    failFunding(403, "FORBIDDEN", "You are not allowed to fund this milestone.");
  }
}

export function assertProjectFundable(project) {
  if (project.status !== "ACTIVE") {
    failFunding(400, "PROJECT_NOT_ACTIVE", "Project must be active.");
  }
}

export async function assertFreelancerAvailable(tx, project) {
  if (!project.freelancerId) {
    failFunding(409, "NO_FREELANCER_ASSIGNED", "No freelancer has been assigned.");
  }

  const freelancer = await tx.user.findUnique({
    where: { id: project.freelancerId },
    select: { id: true, role: true, status: true },
  });

  if (!freelancer || freelancer.role !== "FREELANCER" || freelancer.status !== "ACTIVE") {
    failFunding(
      409,
      "FREELANCER_NOT_AVAILABLE",
      "The assigned freelancer is not available to receive funding."
    );
  }

  return freelancer;
}

export function assertMilestonePending(milestone) {
  if (milestone.status !== "PENDING") {
    failFunding(409, "INVALID_MILESTONE_STATUS", "Only a pending milestone can be funded.");
  }
}

// The Stage 3 agreement decides which milestones may be funded. A milestone that
// came from a plan version has to belong to the version acknowledged right now,
// and a legacy manual milestone may not sneak past an acknowledged plan.
export async function assertPlanEligibility(tx, projectId, milestone) {
  const acknowledged = await tx.milestonePlanVersion.findFirst({
    where: { projectId, status: "ACKNOWLEDGED" },
    orderBy: { version: "desc" },
    select: { id: true, version: true },
  });

  if (!milestone.planItemId) {
    if (acknowledged) {
      failFunding(
        409,
        "LEGACY_MILESTONE_NOT_IN_PLAN",
        "This project's agreed terms come from acknowledged plan v" +
          acknowledged.version +
          ". Only milestones from that plan can be funded."
      );
    }
    return;
  }

  const item = await tx.milestonePlanItem.findUnique({
    where: { id: milestone.planItemId },
    select: {
      id: true,
      amount: true,
      versionId: true,
      version: { select: { projectId: true, status: true, version: true } },
    },
  });

  if (!item || item.version.projectId !== projectId) {
    failFunding(
      409,
      "PLAN_LINK_INVALID",
      "This milestone is not linked to a milestone plan of this project."
    );
  }

  if (!acknowledged || item.versionId !== acknowledged.id || item.version.status !== "ACKNOWLEDGED") {
    failFunding(
      409,
      "MILESTONE_NOT_IN_AGREED_PLAN",
      "This milestone belongs to a milestone plan version that is not the acknowledged agreement."
    );
  }

  // The database freezes both amounts, so this can only trip on a corrupted row.
  if (compare(moneyText(item.amount), moneyText(milestone.amount)) !== 0) {
    failFunding(
      409,
      "PLAN_AMOUNT_MISMATCH",
      "The milestone amount no longer matches its agreed plan item."
    );
  }
}

// Every amount is derived from the stored milestone with the exact decimal helpers.
export function fundingAmounts(milestone) {
  try {
    const amount = parsePositiveAmount(moneyText(milestone.amount), "Milestone amount");
    const platformFee = percentOf(amount, PLATFORM_FEE_RATE);
    const freelancerReceivable = subtract(amount, platformFee);

    // Fee plus receivable must reconstruct the client's charge to the paisa.
    if (compare(add(platformFee, freelancerReceivable), amount) !== 0) {
      throw new Error("The platform fee does not balance the milestone amount.");
    }

    return { amount, platformFee, freelancerReceivable };
  } catch (error) {
    failFunding(400, "INVALID_AMOUNT", error.message);
  }
}

export function assertIdempotencyKey(value) {
  if (value === undefined || value === null) return undefined;
  const key = String(value);
  if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
    failFunding(
      400,
      "INVALID_IDEMPOTENCY_KEY",
      "The Idempotency-Key header must be 8 to 128 characters of letters, numbers or . _ : -"
    );
  }
  return key;
}

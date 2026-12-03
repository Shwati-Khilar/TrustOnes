import { prisma } from "@/lib/prisma";
import { AccountInputError } from "@/lib/account-api";
import { assertFundingClient } from "@/lib/funding-eligibility";

// S4.7A: the legacy direct-funding path is retired.
//
// It used to write FUNDED_LOCKED escrow, a CREATED payment and an IN_PROGRESS
// milestone with no provider order and no verification, which unlocked work
// without a payment ever being verified. The route is kept so existing callers
// receive a clear answer, but there is deliberately no write path here: this
// function only checks who is asking and then refuses.
export const DIRECT_FUNDING_RETIRED = {
  success: false,
  status: 410,
  code: "DIRECT_FUNDING_RETIRED",
  message:
    "Direct funding has been retired. Fund the milestone through the sandbox payment order and verification flow.",
};

function notFound() {
  return {
    success: false,
    status: 404,
    code: "MILESTONE_NOT_FOUND",
    message: "Milestone not found.",
  };
}

export async function fundMilestone(clientId, projectId, milestoneId) {
  try {
    if (
      typeof projectId !== "string" ||
      !projectId ||
      typeof milestoneId !== "string" ||
      !milestoneId
    ) {
      return notFound();
    }

    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { id: true, clientId: true },
    });

    if (!project) return notFound();

    // Only the owning client ever gets as far as the retirement notice; other
    // participants and strangers are refused exactly as before.
    assertFundingClient(project, clientId);

    const milestone = await prisma.milestone.findFirst({
      where: { id: milestoneId, projectId },
      select: { id: true },
    });

    if (!milestone) return notFound();

    return DIRECT_FUNDING_RETIRED;
  } catch (error) {
    if (error instanceof AccountInputError) {
      return {
        success: false,
        status: error.status,
        code: error.fundingCode || "FUNDING_REJECTED",
        message: error.message,
      };
    }

    console.error("RETIRED_DIRECT_FUNDING_ERROR", error);
    return {
      success: false,
      status: 503,
      code: "FUNDING_UNAVAILABLE",
      message: "Funding is unavailable right now. Try again.",
    };
  }
}

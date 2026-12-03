import { prisma } from "@/lib/prisma";
import { add, compare, parsePositiveAmount } from "@/lib/money";
import { AccountInputError } from "@/lib/account-api";
import { lockProject } from "@/lib/project-lock";

export async function createMilestone(userId, projectId, data) {
  const title = String(data.title || "").trim();
  const description = String(data.description || "").trim();
  const dueDate = new Date(data.dueDate);

  if (!title || !data.amount || !data.dueDate) {
    return {
      success: false,
      status: 400,
      message: "Title, amount and due date are required.",
    };
  }

  let amount;

  // Amounts are parsed as DECIMAL(12,2) strings so the allocation checks stay exact.
  try {
    amount = parsePositiveAmount(String(data.amount), "Milestone amount");
  } catch (error) {
    return {
      success: false,
      status: 400,
      message: error.message,
    };
  }

  if (Number.isNaN(dueDate.getTime())) {
    return {
      success: false,
      status: 400,
      message: "Invalid milestone due date.",
    };
  }

  if (dueDate <= new Date()) {
    return {
      success: false,
      status: 400,
      message: "Milestone due date must be in the future.",
    };
  }

  try {
    return await prisma.$transaction(async (tx) => {
      // Hold the project row for the whole allocation so a concurrent milestone write or plan
      // acknowledgement cannot read the same remaining budget and both commit.
      const project = await lockProject(tx, projectId);

      if (project.clientId !== userId) {
        return {
          success: false,
          status: 404,
          message: "Project not found.",
        };
      }

    if (project.status !== "ACTIVE") {
      return {
        success: false,
        status: 400,
        message: "Milestones can only be created for active projects.",
      };
    }

    // Once the participants acknowledged a milestone plan, that plan is the only source of
    // milestones. Manual creation stays available for legacy projects that never used one.
    const acknowledgedPlan = await tx.milestonePlanVersion.findFirst({
      where: { projectId, status: "ACKNOWLEDGED" },
      select: { version: true },
    });

    if (acknowledgedPlan) {
      return {
        success: false,
        status: 409,
        message:
          "This project has an acknowledged milestone plan (version " +
          acknowledgedPlan.version +
          "). Create a new plan version to change its milestones.",
      };
    }

    if (dueDate > project.deadline) {
      return {
        success: false,
        status: 400,
        message: "Milestone due date cannot exceed the project deadline.",
      };
    }

    const milestoneAmount = await tx.milestone.aggregate({
      where: {
        projectId,
      },

      _sum: {
        amount: true,
      },
    });

    const allocatedAmount = milestoneAmount._sum.amount
      ? milestoneAmount._sum.amount.toFixed(2)
      : "0.00";

    if (compare(add(allocatedAmount, amount), project.budget.toFixed(2)) > 0) {
      return {
        success: false,
        status: 400,
        message:
          "Total milestone amount cannot exceed the project budget.",
      };
    }

    const milestone = await tx.milestone.create({
      data: {
        title,
        description: description || null,
        amount,
        dueDate,
        projectId,
      },
    });

      return {
        success: true,
        status: 201,
        message: "Milestone created successfully.",
        milestone: {
          ...milestone,
          amount: milestone.amount.toFixed(2),
        },
      };
    });
  } catch (error) {
    if (error instanceof AccountInputError) {
      return {
        success: false,
        status: error.status,
        message: error.message,
      };
    }

    console.error("CREATE_MILESTONE_SERVICE_ERROR", error);

    return {
      success: false,
      status: 500,
      message: "Unable to create milestone.",
    };
  }
}

export async function getProjectMilestones(userId, projectId) {
  try {
    const project = await prisma.project.findFirst({
      where: {
        id: projectId,
        clientId: userId,
      },
    });

    if (!project) {
      return {
        success: false,
        status: 404,
        message: "Project not found.",
      };
    }

    const milestones = await prisma.milestone.findMany({
      where: {
        projectId,
      },
      orderBy: {
        createdAt: "asc",
      },
      include: {
        funding: {
          include: {
            // Only the states the funding UI needs; provider identifiers stay server-side.
            payments: {
              orderBy: [{ createdAt: "asc" }, { id: "asc" }],
              select: { status: true, providerOrderId: true },
            },
          },
        },
      },
    });

    return {
      success: true,
      status: 200,
      milestones: milestones.map((milestone) => ({
        ...milestone,
        amount: milestone.amount.toFixed(2),
        funding: milestone.funding
          ? {
              status: milestone.funding.status,
              amount: milestone.funding.amount.toFixed(2),
              platformFee: milestone.funding.platformFee.toFixed(2),
              freelancerReceivable: milestone.funding.freelancerReceivable.toFixed(2),
              fundedAt: milestone.funding.fundedAt
                ? milestone.funding.fundedAt.toISOString()
                : null,
              payments: milestone.funding.payments.map((payment) => ({
                status: payment.status,
                hasProviderOrder: Boolean(payment.providerOrderId),
              })),
            }
          : null,
      })),
    };
  } catch (error) {
    console.error("GET_PROJECT_MILESTONES_SERVICE_ERROR", error);

    return {
      success: false,
      status: 500,
      message: "Unable to fetch milestones.",
    };
  }
}
export async function updateMilestone(userId, projectId, milestoneId, data) {
  const title = String(data.title || "").trim();
  const description = String(data.description || "").trim();
  const dueDate = new Date(data.dueDate);

  if (!title || !data.amount || !data.dueDate) {
    return {
      success: false,
      status: 400,
      message: "Title, amount and due date are required.",
    };
  }

  let amount;

  // Amounts are parsed as DECIMAL(12,2) strings so the allocation checks stay exact.
  try {
    amount = parsePositiveAmount(String(data.amount), "Milestone amount");
  } catch (error) {
    return {
      success: false,
      status: 400,
      message: error.message,
    };
  }

  if (Number.isNaN(dueDate.getTime())) {
    return {
      success: false,
      status: 400,
      message: "Invalid milestone due date.",
    };
  }

  try {
    return await prisma.$transaction(async (tx) => {
      // Serialize this edit with every other allocation and with plan acknowledgement.
      const project = await lockProject(tx, projectId);

      const milestone = await tx.milestone.findFirst({
      where: {
        id: milestoneId,
        projectId,
        project: { clientId: userId },
      },
      include: {
        project: true,
        funding: { select: { id: true, status: true } },
        _count: { select: { submissions: true } },
      },
    });

    if (!milestone) {
      return {
        success: false,
        status: 404,
        message: "Milestone not found.",
      };
    }

    // Plan-derived milestones carry agreed terms; changing them individually would bypass the
    // acknowledged plan. Legacy milestones keep their existing edit path.
    if (milestone.planItemId) {
      return {
        success: false,
        status: 409,
        message:
          "Milestones created from an acknowledged plan cannot be edited. Create a new plan version instead.",
      };
    }

    // Lifecycle gate: only an untouched milestone still carries negotiable terms. Once money or
    // delivered work exists, an edit would rewrite an agreement that is already in flight.
    if (
      milestone.status !== "PENDING" ||
      milestone.funding ||
      milestone._count.submissions > 0
    ) {
      return {
        success: false,
        status: 409,
        message:
          "Only a pending milestone without funding or submissions can be edited.",
      };
    }

    // A manual stage that predates the acknowledged plan is still a legacy record: changing its
    // terms after acknowledgement would bypass the agreed plan, so it needs a new plan version.
    const acknowledgedPlan = await tx.milestonePlanVersion.findFirst({
      where: { projectId, status: "ACKNOWLEDGED" },
      orderBy: { version: "desc" },
      select: { version: true },
    });

    if (acknowledgedPlan) {
      return {
        success: false,
        status: 409,
        message:
          "This project's agreed terms come from acknowledged plan v" +
          acknowledgedPlan.version +
          ". Create a new plan version to change them.",
      };
    }


    if (
      project.status === "COMPLETED" ||
      project.status === "CANCELLED"
    ) {
      return {
        success: false,
        status: 400,
        message: "Project can no longer be modified.",
      };
    }

    // Dates are validated here as well as on creation: an edit must not move a stage into the
    // past or beyond the assigned project deadline. An unchanged date stays valid.
    const dateChanged = dueDate.getTime() !== milestone.dueDate.getTime();

    if (dateChanged && dueDate <= new Date()) {
      return {
        success: false,
        status: 400,
        message: "Milestone due date must be in the future.",
      };
    }

    if (dueDate > project.deadline) {
      return {
        success: false,
        status: 400,
        message: "Milestone due date cannot exceed the project deadline.",
      };
    }

    const aggregate = await tx.milestone.aggregate({
      where: {
        projectId: milestone.projectId,
        id: {
          not: milestoneId,
        },
      },
      _sum: {
        amount: true,
      },
    });

    const allocated = aggregate._sum.amount
      ? aggregate._sum.amount.toFixed(2)
      : "0.00";

    if (
      compare(add(allocated, amount), project.budget.toFixed(2)) > 0
    ) {
      return {
        success: false,
        status: 400,
        message:
          "Total milestone amount cannot exceed project budget.",
      };
    }

    const updated = await tx.milestone.update({
      where: {
        id: milestoneId,
      },
      data: {
        title,
        description: description || null,
        amount,
        dueDate,
      },
    });

      return {
        success: true,
        status: 200,
        message: "Milestone updated successfully.",
        milestone: {
          ...updated,
          amount: updated.amount.toFixed(2),
        },
      };
    });
  } catch (error) {
    if (error instanceof AccountInputError) {
      return {
        success: false,
        status: error.status,
        message: error.message,
      };
    }

    console.error("UPDATE_MILESTONE_SERVICE_ERROR", error);

    return {
      success: false,
      status: 500,
      message: "Unable to update milestone.",
    };
  }
}
export async function deleteMilestone(userId, projectId, milestoneId) {
  try {
    return await prisma.$transaction(async tx => {
      // Serialize deletion with work/funding records that reference this milestone.
      const [row] = await tx.$queryRaw`
        SELECT p.status, m."planItemId" FROM milestones m JOIN projects p ON p.id = m."projectId"
        WHERE m.id = ${milestoneId} AND p.id = ${projectId} AND p."clientId" = ${userId}
        FOR UPDATE OF m FOR SHARE OF p`;
      if (!row) return { success: false, status: 404, message: "Milestone not found." };
      if (row.planItemId) {
        return {
          success: false,
          status: 409,
          message: "Milestones created from an acknowledged plan cannot be deleted. Create a new plan version instead.",
        };
      }
      if (["COMPLETED", "CANCELLED"].includes(row.status)) {
        return { success: false, status: 400, message: "Project can no longer be modified." };
      }

      const result = await tx.milestone.deleteMany({
        where: { id: milestoneId, projectId, status: "PENDING", funding: null, submissions: { none: {} } },
      });
      if (!result.count) {
        return { success: false, status: 409, message: "Only pending milestones without funding or submissions can be deleted." };
      }
      return { success: true, status: 200, message: "Milestone deleted successfully." };
    });
  } catch (error) {
    console.error("DELETE_MILESTONE_SERVICE_ERROR", error);

    return {
      success: false,
      status: 500,
      message: "Unable to delete milestone.",
    };
  }
}
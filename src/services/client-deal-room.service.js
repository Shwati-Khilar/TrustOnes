import { prisma } from "@/lib/prisma";
import { add } from "@/lib/money";
import { formatCurrency, projectDate } from "@/lib/project-presentation";

// A client deal room is an assigned project: the client owns it and a freelancer
// has been awarded the work. Drafts and open listings stay in Projects.
const ROOM_STATUSES = ["ACTIVE", "PAUSED", "COMPLETED", "CANCELLED"];

// Plan statuses that are still being negotiated, so they never represent agreed terms.
const OPEN_PLAN_STATUSES = ["DRAFT", "AWAITING_ACKNOWLEDGEMENT", "CHANGES_REQUESTED"];

function amountText(value) {
  return value == null ? "0.00" : value.toFixed(2);
}

function sumAmounts(values) {
  return values.reduce((total, value) => add(total, amountText(value)), "0.00");
}

function milestonesOf(project) {
  return project.milestones || [];
}

function planView(plan, clientId) {
  if (!plan) return null;

  return {
    id: plan.id,
    version: plan.version,
    status: plan.status,
    authoredByClient: plan.createdById === clientId,
    acknowledgedAt: plan.acknowledgedAt ? plan.acknowledgedAt.toISOString() : null,
  };
}

// The acknowledged version is the agreement of record for both participants. A newer draft is
// reported separately so it can never be presented as the terms that were agreed.
function planState(project, clientId) {
  const versions = project.planVersions || [];
  const agreed = versions.find((plan) => plan.status === "ACKNOWLEDGED") || null;
  const open = versions.find((plan) => OPEN_PLAN_STATUSES.includes(plan.status)) || null;
  const current = agreed || open || versions[0] || null;

  return {
    current: planView(current, clientId),
    agreed: planView(agreed, clientId),
    open: planView(open, clientId),
  };
}

// Health and next action are written from the client's side of the room, so a
// submitted milestone is "needs your review" rather than "waiting client".
function getDealRoomHealth(project, clientId) {
  const milestones = milestonesOf(project);
  // Only a version that is still open drives the acknowledgement prompts.
  const plan = planState(project, clientId).open;

  if (milestones.some((milestone) => milestone.status === "SUBMITTED")) {
    return "NEEDS_YOUR_REVIEW";
  }

  if (
    plan &&
    plan.status === "AWAITING_ACKNOWLEDGEMENT" &&
    !plan.authoredByClient
  ) {
    return "PLAN_TO_ACKNOWLEDGE";
  }

  if (
    plan &&
    plan.status === "CHANGES_REQUESTED" &&
    plan.authoredByClient
  ) {
    return "PLAN_TO_REVISE";
  }

  if (milestones.some((milestone) => milestone.status === "REJECTED")) {
    return "WAITING_FREELANCER";
  }

  if (milestones.some((milestone) => milestone.status === "IN_PROGRESS")) {
    return "WORK_IN_PROGRESS";
  }

  if (project.status === "COMPLETED") return "COMPLETED";
  if (project.status === "PAUSED") return "PAUSED";
  if (project.status === "CANCELLED") return "CANCELLED";

  return "READY";
}

function getNextAction(project, clientId) {
  const milestones = milestonesOf(project);
  const state = planState(project, clientId);
  const plan = state.open;

  if (
    plan &&
    plan.status === "AWAITING_ACKNOWLEDGEMENT" &&
    !plan.authoredByClient
  ) {
    return `Review milestone plan v${plan.version}`;
  }

  if (
    plan &&
    plan.status === "CHANGES_REQUESTED" &&
    plan.authoredByClient
  ) {
    return `Revise milestone plan v${plan.version}`;
  }

  const submitted = milestones.find(
    (milestone) => milestone.status === "SUBMITTED"
  );
  if (submitted) return `Review submitted work: ${submitted.title}`;

  const inProgress = milestones.find(
    (milestone) => milestone.status === "IN_PROGRESS"
  );
  if (inProgress) return `In progress: ${inProgress.title}`;

  const rejected = milestones.find(
    (milestone) => milestone.status === "REJECTED"
  );
  if (rejected) return `Awaiting revision: ${rejected.title}`;

  const pending = milestones.find((milestone) => milestone.status === "PENDING");
  if (pending) return `Milestone pending: ${pending.title}`;

  if (project.status === "COMPLETED") return "Project completed";
  if (project.status === "PAUSED") return "Project paused";
  if (project.status === "CANCELLED") return "Project cancelled";

  if (!state.current) return "Start the milestone plan";

  return "Open deal room";
}

function calculateMilestoneSummary(milestones) {
  const total = milestones.length;
  const approvedRows = milestones.filter(
    (milestone) => milestone.status === "APPROVED"
  );
  const submittedRows = milestones.filter(
    (milestone) => milestone.status === "SUBMITTED"
  );
  const activeRows = milestones.filter(
    (milestone) =>
      milestone.status === "IN_PROGRESS" || milestone.status === "SUBMITTED"
  );

  const approvedAmount = sumAmounts(approvedRows.map((row) => row.amount));
  const activeAmount = sumAmounts(activeRows.map((row) => row.amount));

  return {
    total,
    approved: approvedRows.length,
    submitted: submittedRows.length,
    progress: total === 0 ? 0 : Math.round((approvedRows.length / total) * 100),
    approvedAmount,
    approvedAmountDisplay: formatCurrency(approvedAmount),
    activeAmount,
    activeAmountDisplay: formatCurrency(activeAmount),
  };
}

function mapDealRoom(project, clientId) {
  const milestoneSummary = calculateMilestoneSummary(milestonesOf(project));
  const plan = planState(project, clientId);
  const agreedAmount = project.acceptedOffer?.amount ?? null;

  return {
    id: project.id,
    title: project.title,
    description: project.description,
    category: project.category,
    status: project.status,

    // The project budget is the agreed amount for an accepted assignment.
    budget: amountText(project.budget),
    budgetDisplay: formatCurrency(project.budget),

    // Legacy assignments predate the accepted offer record, so no agreed value is invented.
    agreedValue: agreedAmount == null ? null : amountText(agreedAmount),
    agreedValueDisplay:
      agreedAmount == null ? null : formatCurrency(agreedAmount),

    deadline: project.deadline ? project.deadline.toISOString() : null,
    deadlineDisplay: projectDate(project.deadline),

    freelancer: project.freelancer
      ? {
          id: project.freelancer.id,
          name: project.freelancer.name,
          image: project.freelancer.image,
        }
      : null,

    plan: plan.current,
    agreedPlan: plan.agreed,
    pendingPlan: plan.open,
    milestoneSummary,
    health: getDealRoomHealth(project, clientId),
    nextAction: getNextAction(project, clientId),

    milestones: milestonesOf(project).map((milestone) => ({
      id: milestone.id,
      title: milestone.title,
      amount: amountText(milestone.amount),
      amountDisplay: formatCurrency(milestone.amount),
      dueDate: milestone.dueDate ? milestone.dueDate.toISOString() : null,
      dueDateDisplay: projectDate(milestone.dueDate),
      status: milestone.status,
      planItemId: milestone.planItemId,
    })),

    createdAt: project.createdAt.toISOString(),
    updatedAt: project.updatedAt.toISOString(),
  };
}

// Every query is scoped by the stored clientId, never by a request-supplied id.
function roomWhere(clientId) {
  return {
    clientId,
    freelancerId: {
      not: null,
    },
  };
}

export async function getClientDealRooms(clientId, filters = {}) {
  const status = String(filters.status || "ALL").toUpperCase();
  const search = String(filters.search || "").trim();

  const where = roomWhere(clientId);

  if (status !== "ALL" && ROOM_STATUSES.includes(status)) {
    where.status = status;
  }

  if (search) {
    where.OR = [
      { title: { contains: search, mode: "insensitive" } },
      { description: { contains: search, mode: "insensitive" } },
      { category: { contains: search, mode: "insensitive" } },
      {
        freelancer: {
          name: { contains: search, mode: "insensitive" },
        },
      },
    ];
  }

  const base = roomWhere(clientId);

  const [
    dealRooms,
    totalDealRooms,
    activeDealRooms,
    pausedDealRooms,
    completedDealRooms,
    submittedMilestones,
    plansToAcknowledge,
    agreedValue,
  ] = await Promise.all([
    prisma.project.findMany({
      where,
      orderBy: { updatedAt: "desc" },
      select: {
        id: true,
        title: true,
        description: true,
        category: true,
        budget: true,
        deadline: true,
        status: true,
        createdAt: true,
        updatedAt: true,

        acceptedOffer: {
          select: {
            amount: true,
          },
        },

        freelancer: {
          select: {
            id: true,
            name: true,
            image: true,
          },
        },

        planVersions: {
          orderBy: { version: "desc" },
          take: 50,
          select: {
            id: true,
            version: true,
            status: true,
            createdById: true,
            acknowledgedAt: true,
          },
        },

        milestones: {
          orderBy: { dueDate: "asc" },
          select: {
            id: true,
            title: true,
            amount: true,
            dueDate: true,
            status: true,
            planItemId: true,
          },
        },
      },
    }),

    prisma.project.count({ where: base }),
    prisma.project.count({ where: { ...base, status: "ACTIVE" } }),
    prisma.project.count({ where: { ...base, status: "PAUSED" } }),
    prisma.project.count({ where: { ...base, status: "COMPLETED" } }),

    prisma.milestone.count({
      where: {
        status: "SUBMITTED",
        project: base,
      },
    }),

    prisma.milestonePlanVersion.count({
      where: {
        status: "AWAITING_ACKNOWLEDGEMENT",
        createdById: { not: clientId },
        project: base,
      },
    }),

    // Only the client's active accepted contracts count towards agreed value.
    prisma.offerRevision.aggregate({
      where: {
        assignedProject: {
          ...base,
          status: "ACTIVE",
        },
      },
      _sum: { amount: true },
    }),
  ]);

  const agreedTotal = agreedValue._sum.amount
    ? agreedValue._sum.amount.toFixed(2)
    : "0.00";

  return {
    stats: {
      totalDealRooms,
      activeDealRooms,
      pausedDealRooms,
      completedDealRooms,
      submittedMilestones,
      plansToAcknowledge,
      agreedValue: agreedTotal,
      agreedValueDisplay: formatCurrency(agreedTotal),
    },
    dealRooms: dealRooms.map((project) => mapDealRoom(project, clientId)),
  };
}

import { prisma } from "@/lib/prisma";
import { z } from "zod";
import { AccountInputError } from "@/lib/account-api";
import { lockProject } from "@/lib/project-lock";
import { add, compare, parsePositiveAmount } from "@/lib/money";

// Statuses that occupy the single "open plan" slot for a project. The S3.1 partial
// unique index enforces the same set, so the service checks it before writing.
const OPEN_STATUSES = ["DRAFT", "AWAITING_ACKNOWLEDGEMENT", "CHANGES_REQUESTED"];

function fail(status, message) {
  throw new AccountInputError(message, status);
}

function itemLabel(index) {
  return "Plan item " + (index + 1);
}

// Project membership is always derived from the stored row, never from the request.
function participant(project, actor) {
  if (project.clientId !== actor && project.freelancerId !== actor) fail(404, "Project unavailable.");
}

async function participantProject(actor, projectId) {
  const project = await prisma.project.findFirst({
    where: { id: projectId, OR: [{ clientId: actor }, { freelancerId: actor }] },
    select: { id: true },
  });
  if (!project) fail(404, "Project unavailable.");
  return project;
}

const amount = z.union([z.string(), z.number()])
  .transform((value) => String(value))
  .superRefine((value, context) => {
    try {
      parsePositiveAmount(value, "Amount");
    } catch (error) {
      context.addIssue({ code: "custom", message: error.message });
    }
  })
  .transform((value) => parsePositiveAmount(value, "Amount"));

const itemSchema = z.strictObject({
  title: z.string().trim().min(1, "Enter a plan item title.").max(180, "Plan item title is too long."),
  description: z.string().trim().max(4000, "Plan item description is too long.").optional(),
  amount,
  dueDate: z.coerce.date({ error: "Choose a valid plan item due date." }),
  position: z.number().int().min(0, "Plan item positions start at 0.").optional(),
});

const createSchema = z.strictObject({
  items: z.array(itemSchema).min(1, "Add at least one plan item.").max(50, "A plan version can contain at most 50 items."),
  note: z.string().trim().max(4000, "Note is too long.").optional(),
});

const actionSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("SUBMIT") }),
  z.strictObject({ action: z.literal("ACKNOWLEDGE") }),
  z.strictObject({ action: z.literal("REQUEST_CHANGES"),
    reason: z.string().trim().min(1, "Describe the changes requested.").max(4000, "Change reason is too long.") }),
  z.strictObject({ action: z.literal("WITHDRAW") }),
]);

const itemSelect = {
  id: true, position: true, title: true, description: true, amount: true,
  dueDate: true, createdAt: true, updatedAt: true,
  milestone: { select: { id: true, status: true } },
};
const eventSelect = {
  id: true, action: true, note: true, actorId: true, createdAt: true,
  actor: { select: { id: true, name: true } },
};
const planSelect = {
  id: true, projectId: true, version: true, status: true, acceptedOfferId: true,
  createdById: true, submittedAt: true, acknowledgedById: true, acknowledgedAt: true,
  changeReason: true, createdAt: true, updatedAt: true,
  createdBy: { select: { id: true, name: true } },
  acknowledgedBy: { select: { id: true, name: true } },
  items: { orderBy: { position: "asc" }, select: itemSelect },
  events: { orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: eventSelect },
};

// The acknowledged version is the agreement of record. Both participants read this pointer
// from the same projection, so neither portal has to guess the agreed terms from a draft.
function agreementOf(plans) {
  const agreed = plans.filter((plan) => plan.status === "ACKNOWLEDGED").at(-1) || null;
  if (!agreed) return null;

  return {
    planVersionId: agreed.id,
    version: agreed.version,
    status: agreed.status,
    acceptedOfferId: agreed.acceptedOfferId,
    acknowledgedAt: agreed.acknowledgedAt,
    acknowledgedById: agreed.acknowledgedById,
    acknowledgedBy: agreed.acknowledgedBy,
    itemCount: agreed.items.length,
    totalAmount: agreed.items.reduce((total, item) => add(total, item.amount), "0.00"),
  };
}

function view(plan) {
  return {
    ...plan,
    items: plan.items.map((item) => ({ ...item, amount: item.amount.toFixed(2) })),
  };
}

// Amounts are summed with the shared decimal helper; due dates follow the existing
// milestone convention (future, within the assigned project deadline).
function validateItems(items, project) {
  const now = new Date();
  let total = "0.00";
  items.forEach((item, index) => {
    if (item.position !== undefined && item.position !== index) {
      fail(400, itemLabel(index) + " position must be " + index + ".");
    }
    if (item.dueDate <= now) fail(400, itemLabel(index) + " due date must be in the future.");
    if (item.dueDate > project.deadline) fail(400, itemLabel(index) + " due date cannot exceed the project deadline.");
    total = add(total, item.amount);
  });
  if (compare(total, project.budget.toString()) > 0) {
    fail(400, "The plan total cannot exceed the accepted project amount.");
  }
  return total;
}

// The acknowledged version is the plan of record: its items become the project's milestones,
// linked through planItemId. Milestones produced by an earlier acknowledged version are
// replaced only while they are still untouched (pending, unfunded, no submissions); anything
// already in flight is kept so financial and delivery history survives. The unique planItemId
// makes the insert idempotent, so a retried acknowledgement cannot duplicate milestones.
async function materializePlan(tx, project, plan) {
  const items = await tx.milestonePlanItem.findMany({
    where: { versionId: plan.id },
    orderBy: { position: "asc" },
    select: { id: true, title: true, description: true, amount: true, dueDate: true, milestone: { select: { id: true } } },
  });
  const pending = items.filter((item) => !item.milestone);
  if (pending.length === 0) return [];

  // The plan was validated when it was drafted, but acknowledgement re-checks the dates against
  // the project deadline that applies now, so an edited project cannot materialise a stage that
  // lands after delivery is due.
  for (const item of pending) {
    if (item.dueDate > project.deadline) {
      fail(409, "A plan item due date is after the project deadline. Revise the plan.");
    }
  }

  const foreignItems = await tx.milestonePlanItem.findMany({
    where: { version: { projectId: project.id }, versionId: { not: plan.id } },
    select: { id: true },
  });
  const retired = foreignItems.length
    ? await tx.milestone.findMany({
      where: { planItemId: { in: foreignItems.map((item) => item.id) } },
      select: { id: true, status: true, funding: { select: { id: true } }, submissions: { take: 1, select: { id: true } } },
    })
    : [];
  const replaceable = retired.filter((row) => row.status === "PENDING" && !row.funding && row.submissions.length === 0);
  if (replaceable.length) {
    await tx.milestone.deleteMany({ where: { id: { in: replaceable.map((row) => row.id) } } });
  }

  const allocated = await tx.milestone.aggregate({
    where: { projectId: project.id },
    _sum: { amount: true },
  });
  let total = allocated._sum.amount ? allocated._sum.amount.toFixed(2) : "0.00";
  for (const item of pending) total = add(total, item.amount.toFixed(2));
  if (compare(total, project.budget.toFixed(2)) > 0) {
    fail(409, "The acknowledged plan cannot fit the remaining project budget. Adjust the plan or close existing milestones.");
  }

  await tx.milestone.createMany({
    data: pending.map((item) => ({
      projectId: project.id,
      planItemId: item.id,
      title: item.title,
      description: item.description,
      amount: item.amount,
      dueDate: item.dueDate,
    })),
    skipDuplicates: true,
  });

  return tx.milestone.findMany({
    where: { planItemId: { in: pending.map((item) => item.id) } },
    orderBy: { dueDate: "asc" },
    select: { id: true, title: true, status: true, dueDate: true, planItemId: true, amount: true },
  });
}

export function createPlanVersion(actor, input, { projectId } = {}) {
  const data = createSchema.parse(input);
  return prisma.$transaction(async (tx) => {
    const project = await lockProject(tx, projectId);
    participant(project, actor);
    if (project.status !== "ACTIVE" || !project.freelancerId) {
      fail(409, "Milestone plans require an active project assignment.");
    }
    validateItems(data.items, project);

    // Only a version that already collected change requests may be replaced. A draft or
    // submitted plan must be withdrawn first, which keeps its full history.
    const open = await tx.milestonePlanVersion.findFirst({
      where: { projectId, status: { in: OPEN_STATUSES } },
      orderBy: { version: "desc" },
    });
    if (open) {
      if (open.status !== "CHANGES_REQUESTED") fail(409, "A milestone plan is already open for this project.");
      await tx.milestonePlanVersion.update({ where: { id: open.id }, data: { status: "SUPERSEDED" } });
      await tx.milestonePlanEvent.create({
        data: { versionId: open.id, actorId: actor, action: "SUPERSEDED", note: "Replaced by a new plan version." },
      });
    }

    const latest = await tx.milestonePlanVersion.findFirst({
      where: { projectId },
      orderBy: { version: "desc" },
      select: { version: true },
    });

    const plan = await tx.milestonePlanVersion.create({
      data: {
        projectId,
        version: (latest?.version ?? 0) + 1,
        // The accepted revision is read from the assignment, never from the request.
        acceptedOfferId: project.acceptedOfferId,
        createdById: actor,
        items: {
          create: data.items.map((item, position) => ({
            position,
            title: item.title,
            description: item.description || null,
            amount: item.amount,
            dueDate: item.dueDate,
          })),
        },
        events: { create: { actorId: actor, action: "CREATED", note: data.note || null } },
      },
      select: planSelect,
    });
    return { plan: view(plan) };
  });
}

export async function listPlanVersions(actor, _input, { projectId } = {}) {
  await participantProject(actor, projectId);
  const plans = await prisma.milestonePlanVersion.findMany({
    where: { projectId },
    orderBy: { version: "asc" },
    select: planSelect,
  });
  const projected = plans.map(view);
  return { plans: projected, agreement: agreementOf(projected) };
}

export async function getPlanVersion(actor, _input, { projectId, planVersionId } = {}) {
  await participantProject(actor, projectId);
  const plan = await prisma.milestonePlanVersion.findFirst({
    where: { id: planVersionId, projectId },
    select: planSelect,
  });
  if (!plan) fail(404, "Milestone plan unavailable.");
  return { plan: view(plan) };
}

export function actOnPlanVersion(actor, input, { projectId, planVersionId } = {}) {
  const data = actionSchema.parse(input);
  return prisma.$transaction(async (tx) => {
    const project = await lockProject(tx, projectId);
    participant(project, actor);
    const plan = await tx.milestonePlanVersion.findFirst({ where: { id: planVersionId, projectId } });
    if (!plan) fail(404, "Milestone plan unavailable.");

    const author = plan.createdById === actor;
    let next;
    let action;
    let note = null;

    if (data.action === "SUBMIT") {
      if (!author) fail(403, "Only the plan author can submit it.");
      if (plan.status !== "DRAFT") fail(409, "Only a draft plan can be submitted.");
      next = { status: "AWAITING_ACKNOWLEDGEMENT", submittedAt: new Date() };
      action = "SUBMITTED";
    } else if (data.action === "ACKNOWLEDGE") {
      if (author) fail(403, "A plan is acknowledged by the other participant.");
      // Acknowledgement creates the project's milestones, which only an active project holds.
      if (project.status !== "ACTIVE") fail(409, "Milestones can only be created for an active project.");
      if (plan.status !== "AWAITING_ACKNOWLEDGEMENT") fail(409, "Only a submitted plan can be acknowledged.");
      next = { status: "ACKNOWLEDGED", acknowledgedById: actor, acknowledgedAt: new Date() };
      action = "ACKNOWLEDGED";
    } else if (data.action === "REQUEST_CHANGES") {
      if (author) fail(403, "A plan is reviewed by the other participant.");
      if (plan.status !== "AWAITING_ACKNOWLEDGEMENT") fail(409, "Changes can only be requested on a submitted plan.");
      next = { status: "CHANGES_REQUESTED", changeReason: data.reason };
      action = "CHANGES_REQUESTED";
      note = data.reason;
    } else {
      if (!author) fail(403, "Only the plan author can withdraw it.");
      if (!OPEN_STATUSES.includes(plan.status)) fail(409, "This plan can no longer be withdrawn.");
      next = { status: "WITHDRAWN" };
      action = "WITHDRAWN";
    }

    // The status guard duplicates the database trigger for a clear conflict response.
    const changed = await tx.milestonePlanVersion.updateMany({
      where: { id: plan.id, projectId, status: plan.status },
      data: next,
    });
    if (changed.count !== 1) fail(409, "The plan changed. Refresh its history.");

    // Acknowledging a replacement retires the previously acknowledged version in the
    // same transaction, so at most one acknowledged plan remains current.
    let materialized = [];
    if (data.action === "ACKNOWLEDGE") {
      const previous = await tx.milestonePlanVersion.findMany({
        where: { projectId, status: "ACKNOWLEDGED", id: { not: plan.id } },
        select: { id: true },
      });
      for (const older of previous) {
        await tx.milestonePlanVersion.update({ where: { id: older.id }, data: { status: "SUPERSEDED" } });
        await tx.milestonePlanEvent.create({
          data: { versionId: older.id, actorId: actor, action: "SUPERSEDED", note: "Superseded by version " + plan.version + "." },
        });
      }

      // Materializing inside the acknowledgement transaction means a failure leaves the plan
      // submitted and creates no milestones, and a success cannot be observed without them.
      materialized = await materializePlan(tx, project, plan);
      if (materialized.length) {
        note = materialized.length + (materialized.length === 1 ? " milestone created from this plan." : " milestones created from this plan.");
      }
    }

    await tx.milestonePlanEvent.create({ data: { versionId: plan.id, actorId: actor, action, note } });

    const updated = await tx.milestonePlanVersion.findUniqueOrThrow({ where: { id: plan.id }, select: planSelect });
    return {
      plan: view(updated),
      materialized: materialized.map((milestone) => ({ ...milestone, amount: milestone.amount.toFixed(2) })),
    };
  });
}

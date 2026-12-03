import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { PrismaPg } from "@prisma/adapter-pg";
import prismaPackage from "@prisma/client";
import { SessionClient, startFixture } from "./auth-fixture.mjs";
import { SANDBOX_SECRET, fundMilestoneWithVerifiedPayment } from "./sandbox-funding.mjs";

// Runs against a randomly named database created by the shared fixture and dropped in
// after(). It never points at DATABASE_URL or the development database.
let fx, db, owner, worker, outsider, stranger;
const password = randomBytes(24).toString("hex");
const day = (offset) => new Date(Date.now() + 86400000 * offset).toISOString();
const data = {
  title: "Versioned plan project",
  description: "Deliver the agreed milestone plan",
  budget: "23000.50",
  category: "Development",
  skills: ["React"],
  deadline: day(30),
};
const terms = { amount: "15000.25", days: 20, scope: "Deliver the accepted scope", note: "Agreed terms" };

async function account(id, role) {
  await db.user.create({
    data: {
      id, name: id, email: id + "@example.invalid", role, status: "ACTIVE", emailVerified: true,
      passwordHash: await bcrypt.hash(password, 6),
    },
  });
  return login(id);
}

async function login(id) {
  const client = new SessionClient(fx.origin);
  await client.auth("callback/credentials", { email: id + "@example.invalid", password });
  return client;
}

async function request(session, path, method = "GET", input, status = 200) {
  const response = await session.request("/api/" + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: input === undefined ? undefined : JSON.stringify(input),
  });
  const value = await response.json();
  assert.equal(response.status, status, path + " " + JSON.stringify(value));
  return value;
}

const post = (session, path, input, status = 200) => request(session, path, "POST", input, status);
const patch = (session, path, input, status = 200) => request(session, path, "PATCH", input, status);

function items() {
  return [
    { title: "Discovery", description: "Scope and research", amount: "5000.10", dueDate: day(12) },
    { title: "Build", description: "Implement the pages", amount: "5000.10", dueDate: day(5) },
    { title: "Handover", amount: "5000.05", dueDate: day(18) },
  ];
}

async function assignment() {
  const project = (await post(owner, "projects", data, 201)).project;
  await post(owner, "projects/" + project.id + "/publish", { visibility: "PUBLIC" });
  const invitation = (await post(owner, "projects/" + project.id + "/invitations", { ...terms, freelancerId: "worker" }, 201)).data;
  await patch(worker, "negotiations/" + invitation.id, { action: "ACCEPT", version: 1 });
  return (await request(owner, "projects/" + project.id)).project;
}

const plans = (projectId) => "projects/" + projectId + "/milestone-plans";
const planPath = (projectId, planId) => plans(projectId) + "/" + planId;
const createPlan = (session, projectId, body) => post(session, plans(projectId), body, 201);

before(async () => {
  fx = await startFixture({ env: { PAYMENT_SANDBOX_SECRET: SANDBOX_SECRET } });
  db = new prismaPackage.PrismaClient({ adapter: new PrismaPg({ connectionString: fx.databaseUrl }) });
  [owner, outsider] = await Promise.all([account("owner", "CLIENT"), account("outsider", "CLIENT")]);
  [worker, stranger] = await Promise.all([account("worker", "FREELANCER"), account("stranger", "FREELANCER")]);
});

after(async () => {
  await db?.$disconnect();
  await fx?.stop();
});

test("creates an ordered draft plan tied to the accepted revision", async () => {
  const project = await assignment();
  const plan = (await createPlan(owner, project.id, { items: items(), note: "Initial plan" })).data.plan;

  assert.equal(plan.status, "DRAFT");
  assert.equal(plan.version, 1);
  assert.equal(plan.acceptedOfferId, project.acceptedOfferId);
  assert.equal(plan.createdById, "owner");
  assert.equal(plan.submittedAt, null);
  assert.equal(plan.acknowledgedById, null);
  assert.deepEqual(plan.items.map((item) => item.position), [0, 1, 2]);
  assert.deepEqual(plan.items.map((item) => item.title), ["Discovery", "Build", "Handover"]);
  assert.deepEqual(plan.items.map((item) => item.amount), ["5000.10", "5000.10", "5000.05"]);
  assert.deepEqual(plan.events.map((event) => event.action), ["CREATED"]);
  assert.equal(plan.events[0].actorId, "owner");
  assert.equal(plan.events[0].note, "Initial plan");
  assert.equal(plan.events[0].actor.name, "owner");

  // Both participants read the same projection; items stay in position order.
  const listed = (await request(worker, plans(project.id))).data.plans;
  assert.equal(listed.length, 1);
  assert.deepEqual(listed[0], plan);
  assert.deepEqual((await request(worker, planPath(project.id, plan.id))).data.plan, plan);

  // A plan is scheduling data only: it creates no milestone, funding or payment rows.
  assert.equal(await db.milestone.count({ where: { projectId: project.id } }), 0);
  assert.equal(await db.milestoneFunding.count({ where: { milestone: { projectId: project.id } } }), 0);
  assert.equal(await db.paymentTransaction.count({ where: { funding: { milestone: { projectId: project.id } } } }), 0);
});

test("rejects invalid plan input without leaving partial rows", async () => {
  const project = await assignment();
  const endpoint = plans(project.id);
  const base = items();
  const cases = [
    [{ items: [] }, "empty plan"],
    [{ items: [{ title: "No date", amount: "10" }] }, "missing due date"],
    [{ items: [{ ...base[0], dueDate: day(-1) }] }, "past due date"],
    [{ items: [{ ...base[0], dueDate: new Date(Date.parse(project.deadline) + 86400000).toISOString() }] }, "past project deadline"],
    [{ items: [{ ...base[0], amount: "0" }] }, "zero amount"],
    [{ items: [{ ...base[0], amount: "-5" }] }, "negative amount"],
    [{ items: [{ ...base[0], amount: "1.005" }] }, "three decimals"],
    [{ items: [{ ...base[0], amount: "5000.10" }, { ...base[1], amount: "5000.10" }, { ...base[2], amount: "5000.06" }] }, "above accepted amount"],
    [{ items: [{ ...base[0], position: 1 }] }, "position mismatch"],
    [{ items: base, createdById: "worker" }, "client-supplied author"],
    [{ items: [{ ...base[0], title: "x".repeat(181) }] }, "oversized title"],
    [{ items: Array.from({ length: 51 }, (_, index) => ({ ...base[0], title: "Item " + index })) }, "too many items"],
  ];
  for (const [body, label] of cases) await post(owner, endpoint, body, 400);
  await post(owner, endpoint, { items: base, unknown: true }, 400);

  assert.equal(await db.milestonePlanVersion.count({ where: { projectId: project.id } }), 0);
  assert.equal(await db.milestonePlanItem.count({ where: { version: { projectId: project.id } } }), 0);
  assert.equal(await db.milestonePlanEvent.count({ where: { version: { projectId: project.id } } }), 0);
});

test("authenticates every request and scopes plans to project participants", async () => {
  const project = await assignment();
  const plan = (await createPlan(owner, project.id, { items: items() })).data.plan;
  const anonymous = new SessionClient(fx.origin);

  await request(anonymous, plans(project.id), "GET", undefined, 401);
  await request(anonymous, planPath(project.id, plan.id), "GET", undefined, 401);
  await request(anonymous, plans(project.id), "POST", { items: items() }, 401);

  for (const other of [outsider, stranger]) {
    await request(other, plans(project.id), "GET", undefined, 404);
    await request(other, planPath(project.id, plan.id), "GET", undefined, 404);
    await request(other, plans(project.id), "POST", { items: items() }, 404);
    await request(other, planPath(project.id, plan.id), "PATCH", { action: "SUBMIT" }, 404);
  }

  // A project without an assignment cannot hold a plan.
  const draft = (await post(owner, "projects", { ...data, title: "Unassigned plan project" }, 201)).project;
  await post(owner, plans(draft.id), { items: items() }, 409);
  assert.equal(await db.milestonePlanVersion.count({ where: { projectId: draft.id } }), 0);
});

test("submit, acknowledge and change requests follow the participant turns", async () => {
  const project = await assignment();
  const plan = (await createPlan(owner, project.id, { items: items() })).data.plan;
  const endpoint = planPath(project.id, plan.id);

  await patch(worker, endpoint, { action: "ACKNOWLEDGE" }, 409);
  await patch(owner, endpoint, { action: "ACKNOWLEDGE" }, 403);
  await patch(worker, endpoint, { action: "SUBMIT" }, 403);

  const submitted = (await patch(owner, endpoint, { action: "SUBMIT" })).data.plan;
  assert.equal(submitted.status, "AWAITING_ACKNOWLEDGEMENT");
  assert.ok(submitted.submittedAt);
  assert.deepEqual(submitted.events.map((event) => event.action), ["CREATED", "SUBMITTED"]);

  await patch(owner, endpoint, { action: "ACKNOWLEDGE" }, 403);
  await patch(owner, endpoint, { action: "SUBMIT" }, 409);
  await patch(worker, endpoint, { action: "ACKNOWLEDGE", actorId: "owner" }, 400);

  const acknowledged = (await patch(worker, endpoint, { action: "ACKNOWLEDGE" })).data.plan;
  assert.equal(acknowledged.status, "ACKNOWLEDGED");
  assert.equal(acknowledged.acknowledgedById, "worker");
  assert.ok(acknowledged.acknowledgedAt);
  assert.deepEqual(acknowledged.events.map((event) => event.action), ["CREATED", "SUBMITTED", "ACKNOWLEDGED"]);
  assert.equal(acknowledged.events.at(-1).actorId, "worker");

  await patch(worker, endpoint, { action: "ACKNOWLEDGE" }, 409);
  await patch(worker, endpoint, { action: "REQUEST_CHANGES", reason: "More detail" }, 409);
  await patch(owner, endpoint, { action: "WITHDRAW" }, 409);
  await patch(worker, endpoint, { action: "WITHDRAW" }, 403);

  // Acknowledgement data is immutable at the database layer as well.
  await assert.rejects(db.milestonePlanVersion.update({ where: { id: plan.id }, data: { acknowledgedById: "owner" } }));
  await assert.rejects(db.milestonePlanEvent.update({ where: { id: acknowledged.events[0].id }, data: { note: "rewritten" } }));
});

test("change requests require a reason and a new version supersedes the old one", async () => {
  const project = await assignment();
  const v1 = (await createPlan(owner, project.id, { items: items() })).data.plan;
  await patch(owner, planPath(project.id, v1.id), { action: "SUBMIT" });

  await patch(worker, planPath(project.id, v1.id), { action: "REQUEST_CHANGES" }, 400);
  await patch(worker, planPath(project.id, v1.id), { action: "REQUEST_CHANGES", reason: "   " }, 400);
  const changed = (await patch(worker, planPath(project.id, v1.id), { action: "REQUEST_CHANGES", reason: "  Split delivery  " })).data.plan;
  assert.equal(changed.status, "CHANGES_REQUESTED");
  assert.equal(changed.changeReason, "Split delivery");
  assert.equal(changed.events.at(-1).action, "CHANGES_REQUESTED");
  assert.equal(changed.events.at(-1).note, "Split delivery");

  await patch(worker, planPath(project.id, v1.id), { action: "ACKNOWLEDGE" }, 409);
  await assert.rejects(db.milestonePlanVersion.update({ where: { id: v1.id }, data: { status: "DRAFT" } }));
  await assert.rejects(db.milestonePlanVersion.update({ where: { id: v1.id }, data: { changeReason: "rewritten" } }));

  const v2 = (await createPlan(owner, project.id, { items: items() })).data.plan;
  assert.equal(v2.version, 2);
  assert.equal((await db.milestonePlanVersion.findUniqueOrThrow({ where: { id: v1.id } })).status, "SUPERSEDED");
  const oldEvents = await db.milestonePlanEvent.findMany({ where: { versionId: v1.id }, orderBy: { createdAt: "asc" } });
  assert.deepEqual(oldEvents.map((event) => event.action), ["CREATED", "SUBMITTED", "CHANGES_REQUESTED", "SUPERSEDED"]);
  assert.equal(await db.milestonePlanItem.count({ where: { versionId: v1.id } }), 3);

  // DRAFT -> SUPERSEDED is not a valid database transition.
  await assert.rejects(db.milestonePlanVersion.update({ where: { id: v2.id }, data: { status: "SUPERSEDED" } }));

  // An acknowledged plan stays current until its replacement is acknowledged.
  const second = await assignment();
  const a = (await createPlan(owner, second.id, { items: items() })).data.plan;
  await patch(owner, planPath(second.id, a.id), { action: "SUBMIT" });
  await patch(worker, planPath(second.id, a.id), { action: "ACKNOWLEDGE" });
  const b = (await createPlan(owner, second.id, { items: items() })).data.plan;
  assert.equal(b.version, 2);
  assert.equal((await db.milestonePlanVersion.findUniqueOrThrow({ where: { id: a.id } })).status, "ACKNOWLEDGED");
  await patch(owner, planPath(second.id, b.id), { action: "SUBMIT" });
  const acknowledged = (await patch(worker, planPath(second.id, b.id), { action: "ACKNOWLEDGE" })).data.plan;
  assert.equal(acknowledged.status, "ACKNOWLEDGED");
  assert.equal((await db.milestonePlanVersion.findUniqueOrThrow({ where: { id: a.id } })).status, "SUPERSEDED");

  // The newer acknowledged version replaces the untouched milestones it superseded.
  const replaced = await db.milestone.findMany({ where: { projectId: second.id } });
  assert.equal(replaced.length, 3);
  assert.deepEqual(new Set(replaced.map((row) => row.planItemId)), new Set(acknowledged.items.map((item) => item.id)));
  const supersededEvents = await db.milestonePlanEvent.findMany({ where: { versionId: a.id }, orderBy: { createdAt: "asc" } });
  assert.deepEqual(supersededEvents.map((event) => event.action), ["CREATED", "SUBMITTED", "ACKNOWLEDGED", "SUPERSEDED"]);
});

test("withdrawing retires open versions without deleting their history", async () => {
  const project = await assignment();
  const v1 = (await createPlan(owner, project.id, { items: items() })).data.plan;
  const endpoint = planPath(project.id, v1.id);

  await patch(worker, endpoint, { action: "WITHDRAW" }, 403);
  const withdrawn = (await patch(owner, endpoint, { action: "WITHDRAW" })).data.plan;
  assert.equal(withdrawn.status, "WITHDRAWN");
  assert.deepEqual(withdrawn.events.map((event) => event.action), ["CREATED", "WITHDRAWN"]);
  assert.equal(await db.milestonePlanItem.count({ where: { versionId: v1.id } }), 3);
  await assert.rejects(db.milestonePlanVersion.delete({ where: { id: v1.id } }));

  await patch(owner, endpoint, { action: "SUBMIT" }, 409);
  const v2 = (await createPlan(owner, project.id, { items: items() })).data.plan;
  assert.equal(v2.version, 2);

  await patch(owner, planPath(project.id, v2.id), { action: "SUBMIT" });
  const submittedWithdraw = (await patch(owner, planPath(project.id, v2.id), { action: "WITHDRAW" })).data.plan;
  assert.equal(submittedWithdraw.status, "WITHDRAWN");
});

test("concurrent plan creation leaves exactly one open version", async () => {
  const project = await assignment();
  const endpoint = plans(project.id);
  const body = JSON.stringify({ items: items() });
  const send = (session) => session.request("/api/" + endpoint, {
    method: "POST", headers: { "Content-Type": "application/json" }, body,
  });

  const responses = await Promise.all([send(owner), send(worker)]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [201, 409]);

  const versions = await db.milestonePlanVersion.findMany({ where: { projectId: project.id } });
  assert.equal(versions.length, 1);
  assert.equal(versions[0].status, "DRAFT");
  assert.equal(await db.milestonePlanItem.count({ where: { versionId: versions[0].id } }), 3);
  assert.equal(await db.milestonePlanEvent.count({ where: { versionId: versions[0].id } }), 1);
});

test("legacy assignments without an accepted revision can plan and acknowledge", async () => {
  const project = (await post(owner, "projects", { ...data, title: "Legacy assignment plan" }, 201)).project;
  // Mirrors an assignment that predates S2: assigned and active, but no accepted revision.
  await db.project.update({
    where: { id: project.id },
    data: { status: "ACTIVE", freelancerId: "worker", acceptedAt: new Date(), budget: "12000.00", deadline: new Date(day(30)) },
  });
  const legacyItems = [
    { title: "Plan", amount: "3000.00", dueDate: day(5) },
    { title: "Deliver", amount: "3000.00", dueDate: day(10) },
    { title: "Close", amount: "3000.00", dueDate: day(15) },
  ];
  const plan = (await createPlan(worker, project.id, { items: legacyItems })).data.plan;
  assert.equal(plan.acceptedOfferId, null);
  assert.equal(plan.version, 1);

  await patch(worker, planPath(project.id, plan.id), { action: "SUBMIT" });
  const acknowledged = (await patch(owner, planPath(project.id, plan.id), { action: "ACKNOWLEDGE" })).data.plan;
  assert.equal(acknowledged.status, "ACKNOWLEDGED");
  assert.equal(acknowledged.acceptedOfferId, null);

  // Legacy assignments get the same materialization, still without any money movement.
  const milestones = await db.milestone.findMany({ where: { projectId: project.id } });
  assert.equal(milestones.length, 3);
  assert.ok(milestones.every((row) => row.planItemId));
  assert.equal(await db.milestoneFunding.count({ where: { milestone: { projectId: project.id } } }), 0);
  assert.equal(await db.paymentTransaction.count({ where: { funding: { milestone: { projectId: project.id } } } }), 0);
});

test("acknowledging a plan materialises ordered milestones exactly once", async () => {
  const project = await assignment();
  const plan = (await createPlan(owner, project.id, { items: items() })).data.plan;
  await patch(owner, planPath(project.id, plan.id), { action: "SUBMIT" });

  const result = (await patch(worker, planPath(project.id, plan.id), { action: "ACKNOWLEDGE" })).data;
  assert.equal(result.plan.status, "ACKNOWLEDGED");
  assert.equal(result.plan.events.at(-1).action, "ACKNOWLEDGED");
  assert.equal(result.plan.events.at(-1).note, "3 milestones created from this plan.");
  assert.equal(result.materialized.length, 3);

  const stored = await db.milestone.findMany({ where: { projectId: project.id }, orderBy: { dueDate: "asc" } });
  assert.equal(stored.length, 3);
  assert.deepEqual(stored.map((row) => row.title).sort(), ["Build", "Discovery", "Handover"]);
  assert.ok(stored.every((row) => row.status === "PENDING"));

  const byItem = new Map(stored.map((row) => [row.planItemId, row]));
  for (const item of result.plan.items) {
    const milestone = byItem.get(item.id);
    assert.ok(milestone, "item " + item.title + " is linked to a milestone");
    assert.equal(milestone.amount.toFixed(2), item.amount);
    assert.equal(milestone.description, item.description ?? null);
    assert.equal(milestone.dueDate.toISOString(), new Date(item.dueDate).toISOString());
    assert.equal(item.milestone.id, milestone.id);
    assert.equal(item.milestone.status, "PENDING");
  }

  // A retried acknowledgement is rejected and adds no duplicate milestone.
  await patch(worker, planPath(project.id, plan.id), { action: "ACKNOWLEDGE" }, 409);
  assert.equal(await db.milestone.count({ where: { projectId: project.id } }), 3);

  // Materialization is milestone-only: no escrow or payment rows are created by Phase 1.
  assert.equal(await db.milestoneFunding.count({ where: { milestone: { projectId: project.id } } }), 0);
  assert.equal(await db.paymentTransaction.count({ where: { funding: { milestone: { projectId: project.id } } } }), 0);
  assert.equal(await db.payoutTransaction.count({ where: { funding: { milestone: { projectId: project.id } } } }), 0);
  assert.equal(await db.refundTransaction.count({ where: { funding: { milestone: { projectId: project.id } } } }), 0);
});

test("an acknowledged plan blocks manual milestone changes while legacy projects stay editable", async () => {
  const project = await assignment();
  const plan = (await createPlan(owner, project.id, { items: items() })).data.plan;
  await patch(owner, planPath(project.id, plan.id), { action: "SUBMIT" });
  await patch(worker, planPath(project.id, plan.id), { action: "ACKNOWLEDGE" });

  const [linked] = await db.milestone.findMany({ where: { projectId: project.id } });
  const milestonePath = "projects/" + project.id + "/milestones";
  await post(owner, milestonePath, { title: "Manual stage", amount: 100, dueDate: day(9) }, 409);
  await request(owner, milestonePath + "/" + linked.id, "PATCH", { title: "Rewritten", amount: 10, dueDate: day(9) }, 409);
  await request(owner, milestonePath + "/" + linked.id, "DELETE", undefined, 409);

  const after = await db.milestone.findMany({ where: { projectId: project.id } });
  assert.equal(after.length, 3);
  assert.equal(after.find((row) => row.id === linked.id).title, linked.title);

  // A project that never used the plan workflow keeps the legacy manual CRUD.
  const legacy = await assignment();
  const legacyPath = "projects/" + legacy.id + "/milestones";
  const manual = (await post(owner, legacyPath, { title: "Manual stage", amount: "500.00", dueDate: day(6) }, 201)).milestone;
  await request(owner, legacyPath + "/" + manual.id, "PATCH", { title: "Renamed stage", amount: "600.00", dueDate: day(7) }, 200);
  await request(owner, legacyPath + "/" + manual.id, "DELETE", undefined, 200);
  assert.equal(await db.milestone.count({ where: { projectId: legacy.id } }), 0);
});

test("a paused project cannot acknowledge a plan into milestones", async () => {
  const project = await assignment();
  const plan = (await createPlan(owner, project.id, { items: items() })).data.plan;
  await patch(owner, planPath(project.id, plan.id), { action: "SUBMIT" });
  await db.project.update({ where: { id: project.id }, data: { status: "PAUSED" } });

  await patch(worker, planPath(project.id, plan.id), { action: "ACKNOWLEDGE" }, 409);
  assert.equal((await db.milestonePlanVersion.findUniqueOrThrow({ where: { id: plan.id } })).status, "AWAITING_ACKNOWLEDGEMENT");
  assert.equal(await db.milestone.count({ where: { projectId: project.id } }), 0);
});

test("acknowledgement is atomic when the plan cannot fit the project budget", async () => {
  const project = await assignment();
  const milestonePath = "projects/" + project.id + "/milestones";
  // The accepted assignment sets the project budget to 15000.25, so this legacy stage already
  // consumes part of it and the plan no longer fits.
  await post(owner, milestonePath, { title: "Pre-plan stage", amount: "5000.00", dueDate: day(4) }, 201);

  const plan = (await createPlan(owner, project.id, { items: items() })).data.plan;
  await patch(owner, planPath(project.id, plan.id), { action: "SUBMIT" });
  await patch(worker, planPath(project.id, plan.id), { action: "ACKNOWLEDGE" }, 409);

  const stored = await db.milestonePlanVersion.findUniqueOrThrow({ where: { id: plan.id } });
  assert.equal(stored.status, "AWAITING_ACKNOWLEDGEMENT");
  assert.equal(await db.milestone.count({ where: { projectId: project.id } }), 1);
  assert.equal(await db.milestonePlanEvent.count({ where: { versionId: plan.id, action: "ACKNOWLEDGED" } }), 0);
});

test("the acknowledged version stays the agreement of record when a newer draft is proposed", async () => {
  const project = await assignment();
  const v1 = (await createPlan(owner, project.id, { items: items() })).data.plan;
  await patch(owner, planPath(project.id, v1.id), { action: "SUBMIT" });
  await patch(worker, planPath(project.id, v1.id), { action: "ACKNOWLEDGE" });

  const ownerView = (await request(owner, plans(project.id))).data;
  const workerView = (await request(worker, plans(project.id))).data;

  // Both participants read one authoritative agreement block, item order included.
  assert.deepEqual(ownerView, workerView);
  assert.equal(ownerView.agreement.planVersionId, v1.id);
  assert.equal(ownerView.agreement.version, 1);
  assert.equal(ownerView.agreement.status, "ACKNOWLEDGED");
  assert.equal(ownerView.agreement.itemCount, 3);
  assert.equal(ownerView.agreement.totalAmount, "15000.25");
  assert.equal(ownerView.agreement.acceptedOfferId, project.acceptedOfferId);
  assert.deepEqual(
    ownerView.plans
      .find((plan) => plan.id === v1.id)
      .items.map((item) => [item.position, item.title, item.amount]),
    [[0, "Discovery", "5000.10"], [1, "Build", "5000.10"], [2, "Handover", "5000.05"]]
  );

  const milestonesBefore = await db.milestone.findMany({ where: { projectId: project.id }, orderBy: { dueDate: "asc" } });
  assert.equal(milestonesBefore.length, 3);

  // A later proposal is only a draft: it must not move the agreed terms or the milestones.
  const draft = (await createPlan(owner, project.id, {
    items: [
      { title: "Different scope", description: "Not agreed", amount: "1000.00", dueDate: day(9) },
      { title: "Another stage", amount: "2000.00", dueDate: day(11) },
    ],
  })).data.plan;
  assert.equal(draft.version, 2);
  assert.equal(draft.status, "DRAFT");

  const afterDraft = (await request(worker, plans(project.id))).data;
  assert.equal(afterDraft.agreement.planVersionId, v1.id);
  assert.equal(afterDraft.agreement.itemCount, 3);
  assert.equal(afterDraft.agreement.totalAmount, "15000.25");
  assert.deepEqual(
    afterDraft.plans.find((plan) => plan.id === v1.id).items.map((item) => item.title),
    ["Discovery", "Build", "Handover"]
  );

  const milestonesAfter = await db.milestone.findMany({ where: { projectId: project.id }, orderBy: { dueDate: "asc" } });
  assert.deepEqual(
    milestonesAfter.map((row) => [row.id, row.title, row.amount.toFixed(2), row.dueDate.toISOString()]),
    milestonesBefore.map((row) => [row.id, row.title, row.amount.toFixed(2), row.dueDate.toISOString()])
  );

  // The client deal room reports the agreed version and shows the draft as merely pending.
  const room = (await request(owner, "client/deal-rooms")).data.dealRooms.find((row) => row.id === project.id);
  assert.equal(room.plan.version, 1);
  assert.equal(room.plan.status, "ACKNOWLEDGED");
  assert.equal(room.agreedPlan.version, 1);
  assert.equal(room.pendingPlan.version, 2);
  assert.equal(room.pendingPlan.status, "DRAFT");

  // Unrelated participants cannot retrieve the agreement.
  await request(outsider, plans(project.id), "GET", undefined, 404);
});

test("agreed plan terms do not follow later project data changes", async () => {
  const project = await assignment();
  const plan = (await createPlan(owner, project.id, { items: items() })).data.plan;
  await patch(owner, planPath(project.id, plan.id), { action: "SUBMIT" });
  await patch(worker, planPath(project.id, plan.id), { action: "ACKNOWLEDGE" });

  const agreementBefore = (await request(owner, plans(project.id))).data.agreement;

  // The project row is the contract row, but the agreed terms live in the acknowledged plan.
  await db.project.update({ where: { id: project.id }, data: { budget: "90000.00", deadline: new Date(day(90)) } });

  const ownerView = (await request(owner, plans(project.id))).data;
  const workerView = (await request(worker, plans(project.id))).data;
  assert.deepEqual(ownerView, workerView);
  assert.deepEqual(ownerView.agreement, agreementBefore);

  const agreed = ownerView.plans.find((row) => row.id === plan.id);
  assert.deepEqual(agreed.items.map((item) => item.amount), ["5000.10", "5000.10", "5000.05"]);

  // Every milestone still mirrors exactly the acknowledged item it was materialised from.
  const milestones = await db.milestone.findMany({ where: { projectId: project.id } });
  const itemById = new Map(agreed.items.map((item) => [item.id, item]));
  assert.equal(milestones.length, 3);
  for (const milestone of milestones) {
    const item = itemById.get(milestone.planItemId);
    assert.ok(item, "milestone is linked to its acknowledged item");
    assert.equal(milestone.title, item.title);
    assert.equal(milestone.description ?? null, item.description ?? null);
    assert.equal(milestone.amount.toFixed(2), item.amount);
    assert.equal(milestone.dueDate.toISOString(), new Date(item.dueDate).toISOString());
  }
});

test("legacy assignments expose one agreed plan to both participants", async () => {
  const project = (await post(owner, "projects", { ...data, title: "Legacy agreement plan" }, 201)).project;
  // Mirrors an assignment that predates S2: assigned and active, but no accepted revision.
  await db.project.update({
    where: { id: project.id },
    data: { status: "ACTIVE", freelancerId: "worker", acceptedAt: new Date(), budget: "12000.00", deadline: new Date(day(30)) },
  });

  const plan = (await createPlan(worker, project.id, {
    items: [
      { title: "Plan", description: "Legacy stage", amount: "3000.00", dueDate: day(5) },
      { title: "Deliver", amount: "3000.00", dueDate: day(10) },
      { title: "Close", amount: "3000.00", dueDate: day(15) },
    ],
  })).data.plan;
  await patch(worker, planPath(project.id, plan.id), { action: "SUBMIT" });
  await patch(owner, planPath(project.id, plan.id), { action: "ACKNOWLEDGE" });

  const ownerView = (await request(owner, plans(project.id))).data;
  const workerView = (await request(worker, plans(project.id))).data;
  assert.deepEqual(ownerView, workerView);
  assert.equal(ownerView.agreement.acceptedOfferId, null);
  assert.equal(ownerView.agreement.planVersionId, plan.id);
  assert.equal(ownerView.agreement.totalAmount, "9000.00");

  const milestones = await db.milestone.findMany({ where: { projectId: project.id }, orderBy: { dueDate: "asc" } });
  assert.equal(milestones.length, 3);
  assert.ok(milestones.every((row) => row.planItemId));
  assert.deepEqual(milestones.map((row) => row.amount.toFixed(2)), ["3000.00", "3000.00", "3000.00"]);
});

test("legacy milestone CRUD validates dates, amounts, ownership and budget", async () => {
  const project = await assignment();
  const path = "projects/" + project.id + "/milestones";

  const createdDue = day(6);
  const created = (await post(owner, path, { title: "Draft stage", description: "Legacy", amount: "500.00", dueDate: createdDue }, 201)).milestone;
  assert.equal(created.amount, "500.00");

  const renamedDue = day(7);
  const updated = (await request(owner, path + "/" + created.id, "PATCH", { title: "Renamed stage", description: "Legacy", amount: "600.00", dueDate: renamedDue }, 200)).milestone;
  assert.equal(updated.title, "Renamed stage");
  assert.equal(updated.amount, "600.00");

  // Dates and amounts are validated server-side on edit as well as on creation.
  await request(owner, path + "/" + created.id, "PATCH", { title: "Past", amount: "600.00", dueDate: day(-1) }, 400);
  await request(owner, path + "/" + created.id, "PATCH", { title: "Late", amount: "600.00", dueDate: new Date(Date.parse(project.deadline) + 86400000).toISOString() }, 400);
  await request(owner, path + "/" + created.id, "PATCH", { title: "Precise", amount: "1.005", dueDate: day(8) }, 400);
  await request(owner, path + "/" + created.id, "PATCH", { title: "Zero", amount: "0", dueDate: day(8) }, 400);
  await request(owner, path + "/" + created.id, "PATCH", { title: "Over budget", amount: "999999.00", dueDate: day(8) }, 400);

  // A rejected edit leaves the stored milestone untouched.
  const stored = await db.milestone.findUniqueOrThrow({ where: { id: created.id } });
  assert.equal(stored.title, "Renamed stage");
  assert.equal(stored.amount.toFixed(2), "600.00");
  assert.equal(stored.dueDate.toISOString(), new Date(renamedDue).toISOString());

  // Only the owning client can change a milestone.
  await request(outsider, path + "/" + created.id, "PATCH", { title: "Hijack", amount: "1.00", dueDate: day(8) }, 404);
  await request(outsider, path + "/" + created.id, "DELETE", undefined, 404);
  await request(worker, path + "/" + created.id, "PATCH", { title: "Hijack", amount: "1.00", dueDate: day(8) }, 403);
  assert.equal((await db.milestone.findUniqueOrThrow({ where: { id: created.id } })).title, "Renamed stage");
});

test("funded and submitted milestones cannot be edited or deleted", async () => {
  const project = await assignment();
  const path = "projects/" + project.id + "/milestones";
  const milestone = (await post(owner, path, { title: "Funded stage", amount: "1000.00", dueDate: day(10) }, 201)).milestone;

  await fundMilestoneWithVerifiedPayment(owner, project.id, milestone.id, "1000.00");
  const funded = await db.milestone.findUniqueOrThrow({ where: { id: milestone.id }, include: { funding: true } });
  assert.equal(funded.status, "IN_PROGRESS");
  assert.equal(funded.funding.status, "FUNDED_LOCKED");

  await request(owner, path + "/" + milestone.id, "PATCH", { title: "Renamed", amount: "1000.00", dueDate: day(10) }, 409);
  await request(owner, path + "/" + milestone.id, "DELETE", undefined, 409);
  assert.equal((await db.milestone.findUniqueOrThrow({ where: { id: milestone.id } })).title, "Funded stage");
  assert.equal((await db.milestoneFunding.findUniqueOrThrow({ where: { milestoneId: milestone.id } })).status, "FUNDED_LOCKED");

  // Delivery history must survive every attempted change once work is submitted.
  await post(worker, "freelancer/milestones/" + milestone.id + "/submissions", { title: "Delivered", previewUrl: "https://example.invalid/preview" }, 201);
  assert.equal((await db.milestone.findUniqueOrThrow({ where: { id: milestone.id } })).status, "SUBMITTED");

  await request(owner, path + "/" + milestone.id, "PATCH", { title: "Renamed again", amount: "1000.00", dueDate: day(10) }, 409);
  await request(owner, path + "/" + milestone.id, "DELETE", undefined, 409);

  assert.equal(await db.milestone.count({ where: { id: milestone.id } }), 1);
  assert.equal(await db.milestoneSubmission.count({ where: { milestoneId: milestone.id } }), 1);
  assert.equal((await db.milestoneSubmission.findFirstOrThrow({ where: { milestoneId: milestone.id } })).title, "Delivered");
  assert.equal(await db.milestoneFunding.count({ where: { milestoneId: milestone.id } }), 1);
});

test("an acknowledged plan blocks legacy milestone edits while its own terms stay fixed", async () => {
  const project = await assignment();
  const path = "projects/" + project.id + "/milestones";

  const legacy = (await post(owner, path, { title: "Pre-plan stage", amount: "1000.00", dueDate: day(3) }, 201)).milestone;

  const plan = (await createPlan(owner, project.id, {
    items: [
      { title: "First", amount: "4000.00", dueDate: day(8) },
      { title: "Second", amount: "5000.00", dueDate: day(12) },
      { title: "Third", amount: "5000.25", dueDate: day(16) },
    ],
  })).data.plan;
  await patch(owner, planPath(project.id, plan.id), { action: "SUBMIT" });
  await patch(worker, planPath(project.id, plan.id), { action: "ACKNOWLEDGE" });

  const linked = await db.milestone.findFirstOrThrow({ where: { projectId: project.id, planItemId: { not: null } } });

  // A leftover manual stage cannot be renegotiated behind the acknowledged plan.
  await request(owner, path + "/" + legacy.id, "PATCH", { title: "Renamed legacy", amount: "1000.00", dueDate: day(4) }, 409);
  // Plan-derived milestones follow the plan revision workflow instead of direct edits.
  await request(owner, path + "/" + linked.id, "PATCH", { title: "Renamed plan stage", amount: "4000.00", dueDate: day(8) }, 409);
  await request(owner, path + "/" + linked.id, "DELETE", undefined, 409);

  const stored = await db.milestone.findUniqueOrThrow({ where: { id: legacy.id } });
  assert.equal(stored.title, "Pre-plan stage");
  assert.equal(await db.milestone.count({ where: { projectId: project.id } }), 4);
});

test("an allocation may equal the accepted budget but never exceed it", async () => {
  const project = await assignment();
  const path = "projects/" + project.id + "/milestones";

  await post(owner, path, { title: "First half", amount: "10000.00", dueDate: day(6) }, 201);
  await post(owner, path, { title: "Exact rest", amount: "5000.25", dueDate: day(12) }, 201);

  // One paisa over the accepted amount is rejected, as are invalid and out-of-range dates.
  await post(owner, path, { title: "One paisa more", amount: "0.01", dueDate: day(13) }, 400);
  await post(owner, path, { title: "Past", amount: "1.00", dueDate: day(-1) }, 400);
  await post(owner, path, { title: "Late", amount: "1.00", dueDate: new Date(Date.parse(project.deadline) + 86400000).toISOString() }, 400);
  await post(owner, path, { title: "Precise", amount: "1.005", dueDate: day(9) }, 400);

  const rows = await db.milestone.findMany({ where: { projectId: project.id } });
  assert.equal(rows.length, 2);
  assert.equal(rows.reduce((sum, row) => sum + Math.round(Number(row.amount) * 100), 0), 1500025);
});

test("concurrent milestone allocations cannot both spend the same budget", async () => {
  const project = await assignment();
  const path = "projects/" + project.id + "/milestones";
  const body = JSON.stringify({ title: "Parallel stage", amount: "10000.00", dueDate: day(9) });
  const send = () => owner.request("/api/" + path, { method: "POST", headers: { "Content-Type": "application/json" }, body });

  const responses = await Promise.all([send(), send()]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [201, 400]);

  const rows = await db.milestone.findMany({ where: { projectId: project.id } });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].amount.toFixed(2), "10000.00");
});

test("a manual allocation racing a plan acknowledgement cannot over-allocate", async () => {
  const project = await assignment();
  const path = "projects/" + project.id + "/milestones";

  const plan = (await createPlan(owner, project.id, {
    items: [
      { title: "Alpha", amount: "4000.00", dueDate: day(8) },
      { title: "Beta", amount: "5000.00", dueDate: day(12) },
      { title: "Gamma", amount: "5000.25", dueDate: day(16) },
    ],
  })).data.plan;
  await patch(owner, planPath(project.id, plan.id), { action: "SUBMIT" });

  const allocate = owner.request("/api/" + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "Manual", amount: "2000.00", dueDate: day(5) }) });
  const acknowledge = worker.request("/api/" + planPath(project.id, plan.id), { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "ACKNOWLEDGE" }) });
  const [allocation, acknowledgement] = await Promise.all([allocate, acknowledge]);

  const rows = await db.milestone.findMany({ where: { projectId: project.id } });
  const allocated = rows.reduce((sum, row) => sum + Math.round(Number(row.amount) * 100), 0);
  assert.ok(allocated <= 1500025, "allocated " + allocated + " paise");

  // Exactly one write wins; the loser is rejected rather than silently dropped.
  const created = allocation.status === 201;
  const acknowledged = acknowledgement.status === 200;
  assert.ok(created !== acknowledged, "exactly one allocation must succeed");

  if (acknowledged) {
    assert.equal(rows.length, 3);
    assert.ok(rows.every((row) => row.planItemId));
  } else {
    assert.equal(acknowledgement.status, 409);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, "Manual");
  }
});

test("replacing an acknowledged plan re-allocates without double counting", async () => {
  const project = await assignment();
  const first = (await createPlan(owner, project.id, {
    items: [
      { title: "V1 alpha", amount: "3000.00", dueDate: day(6) },
      { title: "V1 beta", amount: "3000.00", dueDate: day(10) },
      { title: "V1 gamma", amount: "3000.00", dueDate: day(14) },
    ],
  })).data.plan;
  await patch(owner, planPath(project.id, first.id), { action: "SUBMIT" });
  await patch(worker, planPath(project.id, first.id), { action: "ACKNOWLEDGE" });

  const second = (await createPlan(owner, project.id, {
    items: [
      { title: "V2 alpha", amount: "4000.00", dueDate: day(7) },
      { title: "V2 beta", amount: "4000.00", dueDate: day(11) },
      { title: "V2 gamma", amount: "4000.00", dueDate: day(15) },
    ],
  })).data.plan;
  await patch(owner, planPath(project.id, second.id), { action: "SUBMIT" });
  await patch(worker, planPath(project.id, second.id), { action: "ACKNOWLEDGE" });

  const rows = await db.milestone.findMany({ where: { projectId: project.id } });
  const allocated = rows.reduce((sum, row) => sum + Math.round(Number(row.amount) * 100), 0);
  assert.equal(rows.length, 3);
  assert.equal(allocated, 1200000);

  const items = await db.milestonePlanItem.findMany({ where: { versionId: second.id } });
  assert.deepEqual(new Set(rows.map((row) => row.planItemId)), new Set(items.map((item) => item.id)));
});

test("legacy milestones and a proposed plan are counted together once", async () => {
  const project = await assignment();
  const path = "projects/" + project.id + "/milestones";
  await post(owner, path, { title: "Legacy hold", amount: "5000.00", dueDate: day(4) }, 201);

  const plan = (await createPlan(owner, project.id, {
    items: [
      { title: "Planned alpha", amount: "3000.00", dueDate: day(9) },
      { title: "Planned beta", amount: "3000.00", dueDate: day(13) },
      { title: "Planned gamma", amount: "2000.25", dueDate: day(17) },
    ],
  })).data.plan;
  await patch(owner, planPath(project.id, plan.id), { action: "SUBMIT" });
  await patch(worker, planPath(project.id, plan.id), { action: "ACKNOWLEDGE" });

  const rows = await db.milestone.findMany({ where: { projectId: project.id } });
  const allocated = rows.reduce((sum, row) => sum + Math.round(Number(row.amount) * 100), 0);
  assert.equal(rows.length, 4);
  assert.equal(allocated, 1300025);
  assert.equal(rows.filter((row) => row.planItemId).length, 3);
});

test("acknowledgement re-checks plan dates against the current project deadline", async () => {
  const project = await assignment();
  const plan = (await createPlan(owner, project.id, { items: items() })).data.plan;
  await patch(owner, planPath(project.id, plan.id), { action: "SUBMIT" });

  // The deadline can change after a plan is submitted; acknowledgement must not create stages
  // that land after delivery is due.
  await db.project.update({ where: { id: project.id }, data: { deadline: new Date(day(10)) } });

  await patch(worker, planPath(project.id, plan.id), { action: "ACKNOWLEDGE" }, 409);
  assert.equal(await db.milestone.count({ where: { projectId: project.id } }), 0);
  assert.equal((await db.milestonePlanVersion.findUniqueOrThrow({ where: { id: plan.id } })).status, "AWAITING_ACKNOWLEDGEMENT");
});

test("both participants read the same milestone status and plan linkage", async () => {
  const project = await assignment();
  const plan = (await createPlan(owner, project.id, { items: items() })).data.plan;
  await patch(owner, planPath(project.id, plan.id), { action: "SUBMIT" });
  await patch(worker, planPath(project.id, plan.id), { action: "ACKNOWLEDGE" });

  // Both portals read the same rows; REJECTED is the one status the freelancer API renames
  // to REVISION_REQUESTED, so the raw value has to stay alongside the presentation value.
  const views = async () => {
    const body = await request(owner, "projects/" + project.id + "/milestones");
    const rows = body.milestones || body.data?.milestones || [];
    const room = (await request(worker, "freelancer/deal-rooms/" + project.id)).data.dealRoom;
    assert.equal(rows.length, room.milestones.length);

    for (const row of rows) {
      const mirror = room.milestones.find((item) => item.id === row.id);
      assert.ok(mirror, "freelancer view is missing milestone " + row.id);
      assert.equal(mirror.planItemId, row.planItemId, "plan linkage for " + row.title);
      assert.ok(row.planItemId, "a plan-derived milestone must stay linked to its agreed item");
      assert.equal(mirror.rawStatus, row.status, "raw status for " + row.title);
      assert.equal(Number(mirror.amount), Number(row.amount), "amount for " + row.title);
    }

    return { rows, room };
  };

  const expectStatus = (view, id, clientStatus, freelancerStatus) => {
    const row = view.rows.find((item) => item.id === id);
    const mirror = view.room.milestones.find((item) => item.id === id);
    assert.deepEqual(
      { client: row.status, freelancer: mirror.status, raw: mirror.rawStatus },
      { client: clientStatus, freelancer: freelancerStatus || clientStatus, raw: clientStatus },
      "status parity for " + row.title
    );
  };

  const initial = await views();
  const [first, second, third] = initial.rows;
  for (const row of initial.rows) expectStatus(initial, row.id, "PENDING");

  await fundMilestoneWithVerifiedPayment(owner, project.id, first.id, String(first.amount));
  expectStatus(await views(), first.id, "IN_PROGRESS");

  await post(worker, "freelancer/milestones/" + first.id + "/submissions", {
    title: "Delivered stage one",
    previewUrl: "https://example.invalid/preview",
  }, 201);
  expectStatus(await views(), first.id, "SUBMITTED");

  await db.milestone.update({ where: { id: first.id }, data: { status: "REJECTED" } });
  expectStatus(await views(), first.id, "REJECTED", "REVISION_REQUESTED");

  await fundMilestoneWithVerifiedPayment(owner, project.id, second.id, String(second.amount));
  await db.milestone.update({ where: { id: second.id }, data: { status: "APPROVED" } });

  const settled = await views();
  expectStatus(settled, first.id, "REJECTED", "REVISION_REQUESTED");
  expectStatus(settled, second.id, "APPROVED");
  expectStatus(settled, third.id, "PENDING");
});

// Unasserted request so competing calls can be started together and inspected afterwards.
const raw = (session, path, method, input) =>
  session.request("/api/" + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: input === undefined ? undefined : JSON.stringify(input),
  });

const paise = (rows) => rows.reduce((sum, row) => sum + Math.round(Number(row.amount) * 100), 0);

test("simultaneous acknowledgements materialise the acknowledged plan exactly once", async () => {
  const project = await assignment();
  const plan = (await createPlan(owner, project.id, { items: items() })).data.plan;
  await patch(owner, planPath(project.id, plan.id), { action: "SUBMIT" });

  // Two tabs, same reviewer: the second acknowledgement must lose on the status guard.
  const other = await login("worker");
  const responses = await Promise.all([
    raw(worker, planPath(project.id, plan.id), "PATCH", { action: "ACKNOWLEDGE" }),
    raw(other, planPath(project.id, plan.id), "PATCH", { action: "ACKNOWLEDGE" }),
  ]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);

  const stored = await db.milestonePlanVersion.findUniqueOrThrow({ where: { id: plan.id } });
  assert.equal(stored.status, "ACKNOWLEDGED");

  const milestones = await db.milestone.findMany({ where: { projectId: project.id } });
  assert.equal(milestones.length, 3);
  assert.equal(new Set(milestones.map((row) => row.planItemId)).size, 3);
  assert.ok(milestones.every((row) => row.planItemId));
  assert.equal(paise(milestones), 1500025);

  assert.equal(await db.milestonePlanEvent.count({ where: { versionId: plan.id, action: "ACKNOWLEDGED" } }), 1);
  assert.equal(await db.milestonePlanEvent.count({ where: { versionId: plan.id, action: "SUPERSEDED" } }), 0);

  // A retried acknowledgement after success adds nothing.
  await patch(worker, planPath(project.id, plan.id), { action: "ACKNOWLEDGE" }, 409);
  assert.equal(await db.milestone.count({ where: { projectId: project.id } }), 3);
  assert.equal(await db.milestonePlanEvent.count({ where: { versionId: plan.id, action: "ACKNOWLEDGED" } }), 1);
});

test("competing reviews of a submitted plan settle on one outcome", async () => {
  const project = await assignment();
  const plan = (await createPlan(owner, project.id, { items: items() })).data.plan;
  await patch(owner, planPath(project.id, plan.id), { action: "SUBMIT" });

  const other = await login("worker");
  const responses = await Promise.all([
    raw(worker, planPath(project.id, plan.id), "PATCH", { action: "ACKNOWLEDGE" }),
    raw(other, planPath(project.id, plan.id), "PATCH", {
      action: "REQUEST_CHANGES",
      reason: "Narrow the build stage",
    }),
  ]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);

  const stored = await db.milestonePlanVersion.findUniqueOrThrow({ where: { id: plan.id } });
  const milestones = await db.milestone.findMany({ where: { projectId: project.id } });
  const acknowledged = await db.milestonePlanEvent.count({ where: { versionId: plan.id, action: "ACKNOWLEDGED" } });
  const changed = await db.milestonePlanEvent.count({ where: { versionId: plan.id, action: "CHANGES_REQUESTED" } });

  // Exactly one review action is recorded, and the milestones agree with it.
  assert.equal(acknowledged + changed, 1);
  if (stored.status === "ACKNOWLEDGED") {
    assert.equal(changed, 0);
    assert.equal(milestones.length, 3);
    assert.equal(paise(milestones), 1500025);
  } else {
    assert.equal(stored.status, "CHANGES_REQUESTED");
    assert.equal(stored.changeReason, "Narrow the build stage");
    assert.equal(acknowledged, 0);
    assert.equal(milestones.length, 0);
  }
  assert.equal(await db.milestonePlanEvent.count({ where: { versionId: plan.id } }), 3);
});

test("concurrent revision requests create one replacement version", async () => {
  const project = await assignment();
  const first = (await createPlan(owner, project.id, { items: items() })).data.plan;
  await patch(owner, planPath(project.id, first.id), { action: "SUBMIT" });
  await patch(worker, planPath(project.id, first.id), { action: "ACKNOWLEDGE" });

  const second = (await createPlan(owner, project.id, { items: items() })).data.plan;
  await patch(owner, planPath(project.id, second.id), { action: "SUBMIT" });
  await patch(worker, planPath(project.id, second.id), { action: "REQUEST_CHANGES", reason: "Resequence the stages" });

  // Only a CHANGES_REQUESTED version may be replaced; two clients replace it at once.
  const other = await login("owner");
  const body = { items: items() };
  const responses = await Promise.all([
    raw(owner, plans(project.id), "POST", body),
    raw(other, plans(project.id), "POST", body),
  ]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [201, 409]);

  const versions = await db.milestonePlanVersion.findMany({
    where: { projectId: project.id },
    orderBy: { version: "asc" },
    select: { id: true, version: true, status: true },
  });
  assert.deepEqual(versions.map((plan) => plan.version), [1, 2, 3]);
  assert.equal(versions.filter((plan) => ["DRAFT", "AWAITING_ACKNOWLEDGEMENT", "CHANGES_REQUESTED"].includes(plan.status)).length, 1);
  assert.equal(versions[0].status, "ACKNOWLEDGED");
  assert.equal(versions[1].status, "SUPERSEDED");
  assert.equal(versions[2].status, "DRAFT");

  assert.equal(await db.milestonePlanEvent.count({ where: { versionId: second.id, action: "SUPERSEDED" } }), 1);
  const drafts = await db.milestonePlanEvent.findMany({ where: { versionId: versions[2].id, action: "CREATED" } });
  assert.equal(drafts.length, 1);

  // The acknowledged version keeps its milestones; the drafts materialise nothing.
  const milestones = await db.milestone.findMany({ where: { projectId: project.id } });
  assert.equal(milestones.length, 3);
  assert.equal(paise(milestones), 1500025);
});

test("concurrent milestone edits cannot both raise the allocation past the budget", async () => {
  const project = await assignment();
  const path = "projects/" + project.id + "/milestones";
  const left = (await post(owner, path, { title: "Left stage", amount: "5000.00", dueDate: day(8) }, 201)).milestone;
  const right = (await post(owner, path, { title: "Right stage", amount: "5000.00", dueDate: day(11) }, 201)).milestone;

  // Each edit is fine on its own (13000.00 <= 15000.25); together they would allocate 16000.00.
  const other = await login("owner");
  const edit = (session, milestone) =>
    raw(session, path + "/" + milestone.id, "PATCH", {
      title: milestone.title,
      amount: "8000.00",
      dueDate: day(9),
      description: "Raised scope",
    });
  const responses = await Promise.all([edit(owner, left), edit(other, right)]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 400]);

  const rows = await db.milestone.findMany({ where: { projectId: project.id } });
  assert.equal(rows.length, 2);
  assert.ok(paise(rows) <= 1500025, "allocated " + paise(rows) + " paise");
  assert.deepEqual(rows.map((row) => row.amount.toFixed(2)).sort(), ["5000.00", "8000.00"]);
});

test("a failed acknowledgement rolls back and a later retry materialises once", async () => {
  const project = await assignment();
  const path = "projects/" + project.id + "/milestones";
  const legacy = (await post(owner, path, { title: "Legacy stage", amount: "5000.00", dueDate: day(6) }, 201)).milestone;

  // The plan fits the budget alone but not alongside the legacy stage.
  const plan = (await createPlan(owner, project.id, { items: items() })).data.plan;
  await patch(owner, planPath(project.id, plan.id), { action: "SUBMIT" });

  const other = await login("worker");
  const responses = await Promise.all([
    raw(worker, planPath(project.id, plan.id), "PATCH", { action: "ACKNOWLEDGE" }),
    raw(other, planPath(project.id, plan.id), "PATCH", { action: "ACKNOWLEDGE" }),
  ]);
  assert.deepEqual(responses.map((response) => response.status), [409, 409]);

  const failed = await db.milestonePlanVersion.findUniqueOrThrow({ where: { id: plan.id } });
  assert.equal(failed.status, "AWAITING_ACKNOWLEDGEMENT");
  const afterFailure = await db.milestone.findMany({ where: { projectId: project.id } });
  assert.equal(afterFailure.length, 1);
  assert.equal(afterFailure[0].id, legacy.id);
  assert.equal(afterFailure[0].status, "PENDING");
  assert.equal(await db.milestonePlanEvent.count({ where: { versionId: plan.id, action: "ACKNOWLEDGED" } }), 0);
  assert.equal(await db.milestonePlanEvent.count({ where: { versionId: plan.id } }), 2);

  // Once the legacy stage is removed the same plan materialises exactly once.
  await request(owner, path + "/" + legacy.id, "DELETE", undefined, 200);
  await patch(worker, planPath(project.id, plan.id), { action: "ACKNOWLEDGE" });

  const milestones = await db.milestone.findMany({ where: { projectId: project.id } });
  assert.equal(milestones.length, 3);
  assert.equal(paise(milestones), 1500025);
  assert.ok(milestones.every((row) => row.planItemId));
  assert.equal(await db.milestonePlanEvent.count({ where: { versionId: plan.id, action: "ACKNOWLEDGED" } }), 1);
});

test("the full S3 workflow stays consistent across both portals", async () => {
  const project = await assignment();
  const clientRoom = async () =>
    (await request(owner, "client/deal-rooms")).data.dealRooms.find((room) => room.id === project.id);
  const freelancerRoom = async () =>
    (await request(worker, "freelancer/deal-rooms")).data.dealRooms.find((room) => room.id === project.id);

  // 1-2. Both participants reach the same assigned project.
  assert.equal((await request(owner, "projects/" + project.id)).project.id, project.id);
  assert.equal((await request(worker, "freelancer/deal-rooms/" + project.id)).data.dealRoom.id, project.id);
  assert.equal(await db.milestonePlanVersion.count({ where: { projectId: project.id } }), 0);

  // 3-4. The client saves a draft; the freelancer reads it, and it creates nothing yet.
  const v1 = (await createPlan(owner, project.id, { items: items(), note: "Initial plan" })).data.plan;
  assert.equal(v1.status, "DRAFT");
  const draftView = (await request(worker, plans(project.id))).data;
  assert.equal(draftView.plans.length, 1);
  assert.equal(draftView.agreement, null);
  assert.deepEqual(draftView.plans[0].items.map((item) => item.amount), ["5000.10", "5000.10", "5000.05"]);
  assert.equal((await freelancerRoom()).health, "READY");
  assert.equal(await db.milestone.count({ where: { projectId: project.id } }), 0);

  // 5-6. Submission reaches the freelancer dashboard as its outstanding task.
  await patch(owner, planPath(project.id, v1.id), { action: "SUBMIT" });
  const awaiting = await freelancerRoom();
  assert.equal(awaiting.health, "NEEDS_ATTENTION");
  assert.equal(awaiting.nextAction, "Review milestone plan v1");

  // 7-8. A change request reaches the client as its outstanding task, with the reason.
  await patch(worker, planPath(project.id, v1.id), { action: "REQUEST_CHANGES", reason: "Split the build stage" });
  assert.equal((await clientRoom()).nextAction, "Revise milestone plan v1");
  const changed = (await request(owner, planPath(project.id, v1.id))).data.plan;
  assert.equal(changed.status, "CHANGES_REQUESTED");
  assert.equal(changed.changeReason, "Split the build stage");

  // 9-10. The client revises and the freelancer acknowledges version 2.
  const v2 = (await createPlan(owner, project.id, { items: items() })).data.plan;
  assert.equal(v2.version, 2);
  await patch(owner, planPath(project.id, v2.id), { action: "SUBMIT" });
  const acknowledged = (await patch(worker, planPath(project.id, v2.id), { action: "ACKNOWLEDGE" })).data;
  assert.equal(acknowledged.plan.status, "ACKNOWLEDGED");
  assert.equal(acknowledged.materialized.length, 3);

  // 11-12. Both portals read the same agreed terms and milestone linkage.
  const agreement = (await request(owner, plans(project.id))).data.agreement;
  assert.equal(agreement.planVersionId, v2.id);
  assert.equal(agreement.version, 2);
  assert.equal(agreement.totalAmount, "15000.25");

  const clientMilestones = (await request(owner, "projects/" + project.id + "/milestones")).milestones;
  const room = (await request(worker, "freelancer/deal-rooms/" + project.id)).data.dealRoom;
  assert.equal(clientMilestones.length, 3);
  assert.equal(room.milestones.length, 3);
  for (const row of clientMilestones) {
    const mirror = room.milestones.find((item) => item.id === row.id);
    assert.ok(mirror, "freelancer view is missing " + row.title);
    assert.equal(mirror.planItemId, row.planItemId);
    assert.equal(mirror.status, row.status);
    assert.equal(mirror.rawStatus, row.status);
    assert.equal(Number(mirror.amount), Number(row.amount));
    assert.equal(mirror.dueDate, row.dueDate);
  }
  assert.equal(new Set(clientMilestones.map((row) => row.planItemId)).size, 3);
  assert.ok(!(await freelancerRoom()).nextAction.includes("milestone plan"));

  // 13-14. Plan terms stay fixed, budget and deadline still stop new allocations.
  const path = "projects/" + project.id + "/milestones";
  const first = clientMilestones[0];
  await request(owner, path + "/" + first.id, "DELETE", undefined, 409);
  await patch(owner, path + "/" + first.id, { title: first.title, amount: "1.00", dueDate: first.dueDate }, 409);
  // Agreed terms are frozen: no extra manual stage, and the project deadline still bounds
  // every draft.
  await post(owner, path, { title: "Extra stage", amount: "0.01", dueDate: day(9) }, 409);
  await post(owner, plans(project.id), { items: [{ title: "Late stage", amount: "0.01", dueDate: day(40) }] }, 400);
  // A request-supplied identity cannot ride along with a plan action.
  await patch(worker, planPath(project.id, v2.id), { action: "ACKNOWLEDGE", actorId: "owner" }, 400);

  // 15. History is identical on both sides, ordered and free of duplicates.
  const clientHistory = (await request(owner, plans(project.id))).data.plans;
  const workerHistory = (await request(worker, plans(project.id))).data.plans;
  assert.deepEqual(workerHistory, clientHistory);
  assert.deepEqual(clientHistory.map((plan) => plan.status), ["SUPERSEDED", "ACKNOWLEDGED"]);
  assert.deepEqual(clientHistory[0].events.map((event) => event.action), ["CREATED", "SUBMITTED", "CHANGES_REQUESTED", "SUPERSEDED"]);
  assert.deepEqual(clientHistory[1].events.map((event) => event.action), ["CREATED", "SUBMITTED", "ACKNOWLEDGED"]);
  assert.equal(await db.milestone.count({ where: { projectId: project.id } }), 3);
  assert.equal(await db.milestonePlanEvent.count({ where: { versionId: v2.id, action: "ACKNOWLEDGED" } }), 1);

  // A draft can never promise more than the accepted project amount.
  await post(owner, plans(project.id), { items: [{ title: "Over budget", amount: "20000.00", dueDate: day(9) }] }, 400);
  assert.equal(await db.milestonePlanVersion.count({ where: { projectId: project.id } }), 2);
});

test("legacy records survive alongside plan-derived milestones", async () => {
  const project = await assignment();
  const path = "projects/" + project.id + "/milestones";

  // A legacy stage that already carries money and delivered work.
  const funded = (await post(owner, path, { title: "Legacy funded", amount: "500.00", dueDate: day(6) }, 201)).milestone;
  await fundMilestoneWithVerifiedPayment(owner, project.id, funded.id, "500.00");
  await post(worker, "freelancer/milestones/" + funded.id + "/submissions", {
    title: "Legacy delivery",
    previewUrl: "https://example.invalid/legacy",
  }, 201);
  const spare = (await post(owner, path, { title: "Legacy spare", amount: "4000.00", dueDate: day(9) }, 201)).milestone;

  const plan = (await createPlan(owner, project.id, {
    items: [
      { title: "Plan one", amount: "5000.00", dueDate: day(11) },
      { title: "Plan two", amount: "3000.00", dueDate: day(13) },
      { title: "Plan three", amount: "2500.25", dueDate: day(15) },
    ],
  })).data.plan;
  await patch(owner, planPath(project.id, plan.id), { action: "SUBMIT" });
  await patch(worker, planPath(project.id, plan.id), { action: "ACKNOWLEDGE" });

  const rows = await db.milestone.findMany({ where: { projectId: project.id }, orderBy: { dueDate: "asc" } });
  assert.equal(rows.length, 5);
  assert.equal(rows.filter((row) => row.planItemId).length, 3);
  assert.equal(paise(rows), 1500025);

  // Existing financial and delivery records are preserved untouched by materialisation.
  const funding = await db.milestoneFunding.findUniqueOrThrow({ where: { milestoneId: funded.id } });
  assert.ok(["UNDER_REVIEW", "FUNDED_LOCKED"].includes(funding.status));
  assert.equal(await db.milestoneSubmission.count({ where: { milestoneId: funded.id } }), 1);
  assert.ok(await db.paymentTransaction.count({ where: { funding: { milestoneId: funded.id } } }) >= 1);

  // Legacy CRUD keeps its guards: untouched legacy is deletable, edits and plan stages are not.
  await patch(owner, path + "/" + spare.id, { title: "Legacy spare", amount: "4000.00", dueDate: day(9) }, 409);
  await request(owner, path + "/" + spare.id, "DELETE", undefined, 200);
  await request(owner, path + "/" + funded.id, "DELETE", undefined, 409);
  const linked = rows.find((row) => row.planItemId);
  await request(owner, path + "/" + linked.id, "DELETE", undefined, 409);

  const remaining = await db.milestone.findMany({ where: { projectId: project.id } });
  assert.equal(remaining.length, 4);
  assert.equal(paise(remaining), 1100025);
  const agreement = (await request(worker, plans(project.id))).data.agreement;
  assert.equal(agreement.planVersionId, plan.id);
  assert.equal(agreement.totalAmount, "10500.25");
});

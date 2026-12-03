import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { PrismaPg } from "@prisma/adapter-pg";
import prismaPackage from "@prisma/client";
import { SessionClient, startFixture } from "./auth-fixture.mjs";
import { SANDBOX_SECRET, fundMilestoneWithVerifiedPayment } from "./sandbox-funding.mjs";

// Runs against the randomly named disposable database created by the shared
// fixture. Sandbox provider only: no credentials, no network.
let fx, db, owner, other, worker, stranger;
const password = randomBytes(24).toString("hex");
const day = (offset) => new Date(Date.now() + 86400000 * offset).toISOString();
const data = {
  title: "Payment initiation project",
  description: "Start sandbox payments safely",
  budget: "23000.50",
  category: "Development",
  skills: ["React"],
  deadline: day(30),
};
const terms = { amount: "15000.25", days: 20, scope: "Deliver the accepted scope", note: "Agreed terms" };

async function account(id, role) {
  await db.user.create({
    data: {
      id,
      name: id,
      email: id + "@example.invalid",
      role,
      status: "ACTIVE",
      emailVerified: true,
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

const milestonePath = (project) => "projects/" + project.id + "/milestones";
const plans = (projectId) => "projects/" + projectId + "/milestone-plans";
const planPath = (projectId, planId) => plans(projectId) + "/" + planId;
const createPlan = (session, projectId, body) => post(session, plans(projectId), body, 201);

function milestone(session, project, input, status = 201) {
  return request(session, milestonePath(project), "POST", { dueDate: day(6), ...input }, status);
}

async function pay(session, projectId, milestoneId, options = {}) {
  const headers = {};
  if (options.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;
  const response = await session.request(
    "/api/projects/" + projectId + "/milestones/" + milestoneId + "/payment",
    { method: "POST", headers }
  );
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

async function assignment() {
  const project = (await post(owner, "projects", data, 201)).project;
  await post(owner, "projects/" + project.id + "/publish", { visibility: "PUBLIC" });
  const invitation = (await post(owner, "projects/" + project.id + "/invitations", { ...terms, freelancerId: "worker" }, 201)).data;
  await patch(worker, "negotiations/" + invitation.id, { action: "ACCEPT", version: 1 });
  return (await request(owner, "projects/" + project.id)).project;
}

function planItems() {
  return [
    { title: "Discovery", amount: "5000.10", dueDate: day(8) },
    { title: "Build", amount: "5000.10", dueDate: day(12) },
    { title: "Handover", amount: "5000.05", dueDate: day(16) },
  ];
}

async function acknowledgedPlan(project) {
  const plan = (await createPlan(owner, project.id, { items: planItems() })).data.plan;
  await patch(owner, planPath(project.id, plan.id), { action: "SUBMIT" });
  await patch(worker, planPath(project.id, plan.id), { action: "ACKNOWLEDGE" });
  return plan;
}

before(async () => {
  fx = await startFixture({ env: { PAYMENT_SANDBOX_SECRET: SANDBOX_SECRET } });
  db = new prismaPackage.PrismaClient({ adapter: new PrismaPg({ connectionString: fx.databaseUrl }) });
  [owner, other] = await Promise.all([account("owner", "CLIENT"), account("other", "CLIENT")]);
  [worker, stranger] = await Promise.all([account("worker", "FREELANCER"), account("stranger", "FREELANCER")]);
});

after(async () => {
  await db?.$disconnect();
  await fx?.stop();
});

test("creates a sandbox order without unlocking the milestone", async () => {
  const project = await assignment();
  const created = (await milestone(owner, project, { title: "Order stage", amount: "4.35" })).milestone;

  const { status, body } = await pay(owner, project.id, created.id);
  assert.equal(status, 201);
  assert.equal(body.success, true);
  assert.equal(body.code, "PAYMENT_ORDER_CREATED");
  assert.equal(body.reused, false);
  assert.match(body.checkout.orderId, /^order_sbx_[a-f0-9]{24}$/);
  assert.deepEqual(
    {
      amount: body.checkout.amount,
      currency: body.checkout.currency,
      provider: body.checkout.provider,
      mode: body.checkout.mode,
      keyId: body.checkout.keyId,
    },
    { amount: "4.35", currency: "INR", provider: "SIMULATED", mode: "sandbox", keyId: null }
  );
  assert.equal(body.payment.status, "CREATED");
  assert.deepEqual(
    { id: body.milestone.id, status: body.milestone.status, amount: body.milestone.amount },
    { id: created.id, status: "PENDING", amount: "4.35" }
  );

  // The response carries nothing but checkout data for this milestone.
  const serialized = JSON.stringify(body);
  for (const leaked of ["clientId", "freelancerId", "platformFee", "freelancerReceivable", "rawWebhookEventId", "secret"]) {
    assert.ok(!serialized.includes(leaked), "response leaked " + leaked);
  }

  // Escrow is pending, not locked; the milestone has not started.
  const funding = await db.milestoneFunding.findUniqueOrThrow({
    where: { milestoneId: created.id },
    include: { payments: true },
  });
  assert.equal(funding.status, "PAYMENT_PENDING");
  assert.equal(funding.amount.toFixed(2), "4.35");
  assert.equal(funding.platformFee.toFixed(2), "0.44");
  assert.equal(funding.freelancerReceivable.toFixed(2), "3.91");
  assert.equal(funding.fundedAt, null);
  assert.equal(funding.payments.length, 1);
  assert.equal(funding.payments[0].status, "CREATED");
  assert.equal(funding.payments[0].provider, "SIMULATED");
  assert.equal(funding.payments[0].providerOrderId, body.checkout.orderId);
  assert.equal(funding.payments[0].amount.toFixed(2), "4.35");
  assert.equal(funding.payments[0].currency, "INR");
  assert.equal((await db.milestone.findUniqueOrThrow({ where: { id: created.id } })).status, "PENDING");
})

test("rejects unauthorized, non-participant and mismatched requests", async () => {
  const project = await assignment();
  const stage = (await milestone(owner, project, { title: "Guarded stage", amount: "500.00" })).milestone;

  assert.equal((await new SessionClient(fx.origin).request(
    "/api/projects/" + project.id + "/milestones/" + stage.id + "/payment",
    { method: "POST" }
  )).status, 401);
  assert.equal((await pay(worker, project.id, stage.id)).status, 403);
  assert.equal((await pay(stranger, project.id, stage.id)).status, 403);
  assert.equal((await pay(other, project.id, stage.id)).status, 403);

  assert.equal((await pay(owner, "wrong-parent", stage.id)).status, 404);
  const nested = await assignment();
  const foreignMilestone = (await milestone(owner, nested, { title: "Elsewhere", amount: "100.00" })).milestone;
  const mismatched = await pay(owner, project.id, foreignMilestone.id);
  assert.equal(mismatched.status, 404);
  assert.equal(mismatched.body.code, "MILESTONE_NOT_FOUND");

  const invalidKey = await pay(owner, project.id, stage.id, { idempotencyKey: "short" });
  assert.equal(invalidKey.status, 400);
  assert.equal(invalidKey.body.code, "INVALID_IDEMPOTENCY_KEY");

  assert.equal(await db.milestoneFunding.count({ where: { milestoneId: stage.id } }), 0);
});

test("rejects ineligible milestones and unavailable freelancers", async () => {
  const project = await assignment();
  const stage = (await milestone(owner, project, { title: "Lifecycle stage", amount: "300.00" })).milestone;

  await db.project.update({ where: { id: project.id }, data: { status: "PAUSED" } });
  const paused = await pay(owner, project.id, stage.id);
  assert.equal(paused.status, 400);
  assert.equal(paused.body.code, "PROJECT_NOT_ACTIVE");
  await db.project.update({ where: { id: project.id }, data: { status: "ACTIVE" } });

  await db.milestone.update({ where: { id: stage.id }, data: { status: "SUBMITTED" } });
  const submitted = await pay(owner, project.id, stage.id);
  assert.equal(submitted.status, 409);
  assert.equal(submitted.body.code, "INVALID_MILESTONE_STATUS");

  // An active project with no freelancer cannot start a payment.
  const unassigned = (await post(owner, "projects", { ...data, title: "Unassigned order" }, 201)).project;
  await db.project.update({ where: { id: unassigned.id }, data: { status: "ACTIVE" } });
  const waiting = (await milestone(owner, unassigned, { title: "No worker", amount: "100.00" })).milestone;
  const missing = await pay(owner, unassigned.id, waiting.id);
  assert.equal(missing.status, 409);
  assert.equal(missing.body.code, "NO_FREELANCER_ASSIGNED");

  // A suspended freelancer may not receive a payment order.
  const blocked = await assignment();
  const held = (await milestone(owner, blocked, { title: "Suspended worker", amount: "200.00" })).milestone;
  await db.user.update({ where: { id: "worker" }, data: { status: "SUSPENDED" } });
  const unavailable = await pay(owner, blocked.id, held.id);
  assert.equal(unavailable.status, 409);
  assert.equal(unavailable.body.code, "FREELANCER_NOT_AVAILABLE");
  await db.user.update({ where: { id: "worker" }, data: { status: "ACTIVE" } });

  // A zero amount is refused rather than rounded.
  const zeroProject = await assignment();
  const zero = await db.milestone.create({
    data: { projectId: zeroProject.id, title: "Zero stage", amount: "0.00", dueDate: new Date(day(5)) },
  });
  const invalid = await pay(owner, zeroProject.id, zero.id);
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, "INVALID_AMOUNT");
  assert.equal(await db.paymentTransaction.count({ where: { funding: { milestoneId: zero.id } } }), 0);
});

test("only milestones of the acknowledged plan can start a payment", async () => {
  const project = await assignment();
  const plan = await acknowledgedPlan(project);
  const rows = await db.milestone.findMany({ where: { projectId: project.id }, orderBy: { dueDate: "asc" } });

  const started = await pay(owner, project.id, rows[0].id);
  assert.equal(started.status, 201);
  assert.equal(started.body.checkout.amount, "5000.10");
  assert.equal((await db.milestonePlanVersion.findUniqueOrThrow({ where: { id: plan.id } })).status, "ACKNOWLEDGED");

  const legacy = await db.milestone.create({
    data: { projectId: project.id, title: "Legacy bypass", amount: "100.00", dueDate: new Date(day(18)) },
  });
  const bypass = await pay(owner, project.id, legacy.id);
  assert.equal(bypass.status, 409);
  assert.equal(bypass.body.code, "LEGACY_MILESTONE_NOT_IN_PLAN");

  const draft = (await createPlan(owner, project.id, {
    items: [{ title: "Later scope", amount: "100.00", dueDate: day(17) }],
  })).data.plan;
  const foreign = await db.milestone.create({
    data: {
      projectId: project.id,
      planItemId: draft.items[0].id,
      title: "Draft plan stage",
      amount: "100.00",
      dueDate: new Date(day(17)),
    },
  });
  const superseded = await pay(owner, project.id, foreign.id);
  assert.equal(superseded.status, 409);
  assert.equal(superseded.body.code, "MILESTONE_NOT_IN_AGREED_PLAN");

  assert.equal(await db.milestoneFunding.count({ where: { milestone: { projectId: project.id } } }), 1);
});

test("a funded milestone cannot start another payment", async () => {
  const project = await assignment();
  const stage = (await milestone(owner, project, { title: "Funded stage", amount: "600.00" })).milestone;
  await fundMilestoneWithVerifiedPayment(owner, project.id, stage.id, "600.00");

  const result = await pay(owner, project.id, stage.id);
  assert.equal(result.status, 409);
  assert.equal(result.body.code, "ALREADY_FUNDED");
  assert.equal(await db.paymentTransaction.count({ where: { funding: { milestoneId: stage.id } } }), 1);
});

test("repeated initiation reuses the single order", async () => {
  const project = await assignment();
  const stage = (await milestone(owner, project, { title: "Repeat stage", amount: "750.00" })).milestone;

  const first = await pay(owner, project.id, stage.id);
  assert.equal(first.status, 201);

  const second = await pay(owner, project.id, stage.id, { idempotencyKey: "retry-order-1" });
  assert.equal(second.status, 200);
  assert.equal(second.body.reused, true);
  assert.equal(second.body.code, "PAYMENT_ORDER_REUSED");
  assert.equal(second.body.checkout.orderId, first.body.checkout.orderId);

  const third = await pay(owner, project.id, stage.id);
  assert.equal(third.status, 200);
  assert.equal(third.body.checkout.orderId, first.body.checkout.orderId);

  const funding = await db.milestoneFunding.findUniqueOrThrow({
    where: { milestoneId: stage.id },
    include: { payments: true },
  });
  assert.equal(funding.status, "PAYMENT_PENDING");
  assert.equal(funding.payments.length, 1);
  assert.equal((await db.milestone.findUniqueOrThrow({ where: { id: stage.id } })).status, "PENDING");
});

test("concurrent initiation creates exactly one order", async () => {
  const project = await assignment();
  const stage = (await milestone(owner, project, { title: "Concurrent order", amount: "800.00" })).milestone;
  const secondTab = await login("owner");

  const results = await Promise.all([
    pay(owner, project.id, stage.id),
    pay(secondTab, project.id, stage.id),
  ]);

  const orderIds = new Set(
    results.filter((row) => row.body.checkout?.orderId).map((row) => row.body.checkout.orderId)
  );
  assert.equal(orderIds.size, 1, "both callers must see the same sandbox order");
  assert.ok(results.some((row) => row.status === 201));
  assert.ok(results.every((row) => [200, 201, 409].includes(row.status)));
  if (results.some((row) => row.status === 409)) {
    assert.equal(results.find((row) => row.status === 409).body.code, "PAYMENT_RECONCILIATION_REQUIRED");
  }

  const funding = await db.milestoneFunding.findUniqueOrThrow({
    where: { milestoneId: stage.id },
    include: { payments: true },
  });
  assert.equal(funding.payments.length, 1);
  assert.ok(funding.payments[0].providerOrderId);
  assert.equal((await db.milestone.findUniqueOrThrow({ where: { id: stage.id } })).status, "PENDING");
});

test("a pending order blocks direct funding and any work submission", async () => {
  const project = await assignment();
  const stage = (await milestone(owner, project, { title: "Locked until paid", amount: "900.00" })).milestone;

  assert.equal((await pay(owner, project.id, stage.id)).status, 201);

  // The retired direct-funding endpoint cannot race the pending order either.
  const direct = await owner.request(
    "/api/projects/" + project.id + "/milestones/" + stage.id + "/fund",
    { method: "POST" }
  );
  assert.equal(direct.status, 410);
  assert.equal((await direct.json()).code, "DIRECT_FUNDING_RETIRED");

  // The freelancer cannot submit: an order is not a verified payment.
  const submit = await worker.request("/api/freelancer/milestones/" + stage.id + "/submissions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "Premature delivery", previewUrl: "https://example.invalid/premature" }),
  });
  assert.ok(!submit.ok, "submission must be refused before verification");
  assert.equal((await db.milestoneSubmission.count({ where: { milestoneId: stage.id } })), 0);
  assert.equal((await db.milestone.findUniqueOrThrow({ where: { id: stage.id } })).status, "PENDING");

  const funding = await db.milestoneFunding.findUniqueOrThrow({ where: { milestoneId: stage.id } });
  assert.equal(funding.status, "PAYMENT_PENDING");
  assert.equal(funding.fundedAt, null);
});

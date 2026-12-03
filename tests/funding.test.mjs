import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { PrismaPg } from "@prisma/adapter-pg";
import prismaPackage from "@prisma/client";
import { SessionClient, startFixture } from "./auth-fixture.mjs";
import { SANDBOX_SECRET, fundMilestoneWithVerifiedPayment } from "./sandbox-funding.mjs";

// S4.7A: the legacy direct-funding endpoint is retired. These tests prove the old
// path can never write funding or unlock work again, and that the verified sandbox
// payment lifecycle is the only way a milestone leaves PENDING.
//
// Runs against the randomly named disposable database created by the shared
// fixture. It never points at DATABASE_URL or the development database.
let fx, db, owner, other, worker, stranger;
const password = randomBytes(24).toString("hex");
const day = (offset) => new Date(Date.now() + 86400000 * offset).toISOString();
const data = {
  title: "Retired direct funding project",
  description: "Prove direct funding cannot unlock work",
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

async function assignment() {
  const project = (await post(owner, "projects", data, 201)).project;
  await post(owner, "projects/" + project.id + "/publish", { visibility: "PUBLIC" });
  const invitation = (await post(owner, "projects/" + project.id + "/invitations", { ...terms, freelancerId: "worker" }, 201)).data;
  await patch(worker, "negotiations/" + invitation.id, { action: "ACCEPT", version: 1 });
  return (await request(owner, "projects/" + project.id)).project;
}

async function stage(project, amount, title) {
  return (await request(owner, milestonePath(project), "POST", { title, amount, dueDate: day(6) }, 201)).milestone;
}

// Unasserted call to the retired endpoint so status and body can be inspected.
async function direct(session, projectId, milestoneId) {
  const response = await session.request(
    "/api/projects/" + projectId + "/milestones/" + milestoneId + "/fund",
    { method: "POST" }
  );
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

const fundingOf = (milestoneId) =>
  db.milestoneFunding.findUnique({ where: { milestoneId }, include: { payments: true } });
const fundingCount = (projectId) =>
  db.milestoneFunding.count({ where: { milestone: { projectId } } });
const paymentCount = (projectId) =>
  db.paymentTransaction.count({ where: { funding: { milestone: { projectId } } } });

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

test("direct unverified funding is refused and writes nothing", async () => {
  const project = await assignment();
  const created = await stage(project, "1000.00", "Direct stage");

  // A tampered body changes nothing: the route ignores every field now.
  const result = await direct(owner, project.id, created.id);
  assert.equal(result.status, 410);
  assert.equal(result.body.success, false);
  assert.equal(result.body.code, "DIRECT_FUNDING_RETIRED");

  // No escrow, no payment attempt, no milestone transition.
  assert.equal(await fundingCount(project.id), 0);
  assert.equal(await paymentCount(project.id), 0);
  assert.equal((await db.milestone.findUniqueOrThrow({ where: { id: created.id } })).status, "PENDING");

  // And the freelancer still cannot submit work without verified funding.
  const submit = await worker.request("/api/freelancer/milestones/" + created.id + "/submissions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "Unfunded delivery", previewUrl: "https://example.invalid/unfunded" }),
  });
  assert.ok(submit.status >= 400, "submission must stay blocked without verified funding");
  assert.equal(await db.milestoneSubmission.count({ where: { milestoneId: created.id } }), 0);
});

test("the retired endpoint keeps its authentication and ownership checks", async () => {
  const project = await assignment();
  const created = await stage(project, "500.00", "Guarded stage");
  const anonymous = new SessionClient(fx.origin);

  assert.equal((await direct(anonymous, project.id, created.id)).status, 401);
  assert.equal((await direct(worker, project.id, created.id)).status, 403);
  assert.equal((await direct(stranger, project.id, created.id)).status, 403);

  const foreign = await direct(other, project.id, created.id);
  assert.equal(foreign.status, 403);
  assert.equal(foreign.body.code, "FORBIDDEN");

  // A milestone from another project, or an unknown parent, is not found.
  const nested = await assignment();
  const foreignMilestone = await stage(nested, "100.00", "Other project");
  assert.equal((await direct(owner, project.id, foreignMilestone.id)).status, 404);
  assert.equal((await direct(owner, "wrong-parent", created.id)).status, 404);

  assert.equal(await fundingCount(project.id), 0);
  assert.equal(await paymentCount(project.id), 0);
});

test("a retired attempt cannot change a milestone funded by verified payment", async () => {
  const project = await assignment();
  const created = await stage(project, "640.00", "Verified stage");
  const funded = await fundMilestoneWithVerifiedPayment(owner, project.id, created.id, "640.00");

  const before = await fundingOf(created.id);
  assert.equal(before.status, "FUNDED_LOCKED");
  assert.equal(before.payments.length, 1);
  assert.equal(before.payments[0].status, "VERIFIED");

  const retried = await direct(owner, project.id, created.id);
  assert.equal(retried.status, 410);
  assert.equal(retried.body.code, "DIRECT_FUNDING_RETIRED");

  const after = await fundingOf(created.id);
  assert.equal(after.id, before.id);
  assert.equal(after.status, before.status);
  assert.equal(after.amount.toFixed(2), before.amount.toFixed(2));
  assert.equal(after.payments.length, 1);
  assert.equal(after.payments[0].id, before.payments[0].id);
  assert.equal(after.payments[0].providerPaymentId, funded.receipt.paymentId);
  assert.equal(await paymentCount(project.id), 1);
  assert.equal((await db.milestone.findUniqueOrThrow({ where: { id: created.id } })).status, "IN_PROGRESS");
});

test("verified sandbox payment is the only way to unlock work", async () => {
  const project = await assignment();
  const created = await stage(project, "4.35", "Only verified stage");

  const funded = await fundMilestoneWithVerifiedPayment(owner, project.id, created.id, "4.35");
  assert.equal(funded.code, "PAYMENT_VERIFIED");

  const funding = await fundingOf(created.id);
  assert.equal(funding.status, "FUNDED_LOCKED");
  assert.ok(funding.fundedAt);
  // Amounts are still derived server-side from the stored milestone.
  assert.equal(funding.amount.toFixed(2), "4.35");
  assert.equal(funding.platformFee.toFixed(2), "0.44");
  assert.equal(funding.freelancerReceivable.toFixed(2), "3.91");
  assert.equal(funding.payments.length, 1);
  assert.equal(funding.payments[0].status, "VERIFIED");
  assert.equal(funding.payments[0].currency, "INR");
  assert.equal(funding.payments[0].providerPaymentId, funded.receipt.paymentId);
  assert.equal((await db.milestone.findUniqueOrThrow({ where: { id: created.id } })).status, "IN_PROGRESS");

  // Work is now allowed, because the payment was independently verified.
  await post(worker, "freelancer/milestones/" + created.id + "/submissions", {
    title: "Verified delivery",
    previewUrl: "https://example.invalid/verified",
  }, 201);
  assert.equal(await db.milestoneSubmission.count({ where: { milestoneId: created.id } }), 1);
});

test("a retired attempt cannot race a pending sandbox order", async () => {
  const project = await assignment();
  const created = await stage(project, "900.00", "Pending order stage");

  const order = await owner.request(
    "/api/projects/" + project.id + "/milestones/" + created.id + "/payment",
    { method: "POST" }
  );
  assert.equal(order.status, 201);

  const retired = await direct(owner, project.id, created.id);
  assert.equal(retired.status, 410);

  // The order is the only attempt: no extra payment row, no funding change, no unlock.
  const funding = await fundingOf(created.id);
  assert.equal(funding.status, "PAYMENT_PENDING");
  assert.equal(funding.fundedAt, null);
  assert.equal(funding.payments.length, 1);
  assert.equal(funding.payments[0].status, "CREATED");
  assert.ok(funding.payments[0].providerOrderId);
  assert.equal(await paymentCount(project.id), 1);
  assert.equal((await db.milestone.findUniqueOrThrow({ where: { id: created.id } })).status, "PENDING");
});

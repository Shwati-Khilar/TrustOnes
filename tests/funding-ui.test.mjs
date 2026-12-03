import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { PrismaPg } from "@prisma/adapter-pg";
import prismaPackage from "@prisma/client";
import { createSandboxPayment } from "../src/lib/payment-provider.js";
import { fundingView } from "../src/lib/funding-presentation.js";
import { SessionClient, startFixture } from "./auth-fixture.mjs";

// Runs against the disposable database built by the shared fixture. The sandbox
// secret is fixed for this process so the test can mint a provider receipt.
const SANDBOX_SECRET = "funding-ui-sandbox-secret";
let fx, db, owner, worker;
const password = randomBytes(24).toString("hex");
const day = (offset) => new Date(Date.now() + 86400000 * offset).toISOString();
const data = {
  title: "Funding UI project",
  description: "Check the sandbox funding surfaces",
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

async function stage(project, amount = "15000.25", title = "Funding stage") {
  return (await request(owner, milestonePath(project), "POST", { title, amount, dueDate: day(6) }, 201)).milestone;
}

async function startOrder(project, milestoneId) {
  const created = (await post(owner, milestonePath(project).replace("/milestones", "") + "/milestones/" + milestoneId + "/payment", undefined, 201));
  return created.checkout.orderId;
}

async function listedMilestone(session, project, id) {
  const body = await request(session, milestonePath(project));
  return body.milestones.find((row) => row.id === id);
}

async function verify(project, milestoneId, receipt) {
  const created = (await post(owner, milestonePath(project) + "/" + milestoneId + "/payment/verify", receipt, 200));
  return created;
}

function mint(orderId, amount = "15000.25") {
  return { orderId, ...createSandboxPayment({ orderId, amount, currency: "INR", status: "captured" }, SANDBOX_SECRET) };
}

async function freelancerRow(id) {
  const body = await request(worker, "freelancer/milestones");
  return body.data.milestones.find((row) => row.id === id);
}

async function submit(id, payload) {
  const response = await worker.request("/api/freelancer/milestones/" + id + "/submissions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

before(async () => {
  fx = await startFixture({ env: { PAYMENT_SANDBOX_SECRET: SANDBOX_SECRET } });
  db = new prismaPackage.PrismaClient({ adapter: new PrismaPg({ connectionString: fx.databaseUrl }) });
  [owner, worker] = await Promise.all([account("owner", "CLIENT"), account("worker", "FREELANCER")]);
});

after(async () => {
  await db?.$disconnect();
  await fx?.stop();
});

test("client milestones report the sandbox funding stage without provider internals", async () => {
  const project = await assignment();
  const created = await stage(project);

  let listed = await listedMilestone(owner, project, created.id);
  assert.equal(listed.funding, null);
  assert.equal(fundingView(listed).stage, "AWAITING_FUNDING");
  assert.equal(fundingView(listed).canStart, true);

  const orderId = await startOrder(project, created.id);
  listed = await listedMilestone(owner, project, created.id);
  assert.equal(listed.funding.status, "PAYMENT_PENDING");
  assert.equal(listed.funding.payments.length, 1);
  assert.equal(listed.funding.payments[0].status, "CREATED");
  assert.equal(listed.funding.payments[0].hasProviderOrder, true);

  // The UI gets the state it needs, never the provider order id or provider secret.
  const serialized = JSON.stringify(listed);
  assert.ok(!serialized.includes(orderId), "the provider order id must not reach the browser");
  assert.ok(!serialized.includes("providerOrderId"));
  assert.ok(!serialized.includes("providerPaymentId"));

  const view = fundingView(listed);
  assert.equal(view.stage, "PAYMENT_INITIATED");
  assert.equal(view.canResume, true);

  const verified = await verify(project, created.id, mint(orderId));
  assert.equal(verified.funding.status, "FUNDED_LOCKED");
  assert.equal(verified.milestone.status, "IN_PROGRESS");

  listed = await listedMilestone(owner, project, created.id);
  assert.equal(listed.funding.status, "FUNDED_LOCKED");
  assert.equal(listed.status, "IN_PROGRESS");
  assert.equal(fundingView(listed).label, "Funded");
  assert.equal(fundingView(listed).canStart, false);
});

test("freelancer work eligibility follows the trusted funding state", async () => {
  const project = await assignment();
  const created = await stage(project, "8000.00", "Eligibility stage");

  let row = await freelancerRow(created.id);
  assert.equal(row.fundingState, "AWAITING_FUNDING");
  assert.equal(row.workEligible, false);
  assert.equal(row.workUnlocked, false);
  assert.match(row.nextAction, /funding/i);
  assert.match(row.fundingDetail, /fund/i);

  // The backend refuses work while no funded escrow exists.
  const blocked = await submit(created.id, {
    title: "Work before funding",
    previewUrl: "https://example.invalid/prefunding",
  });
  assert.ok(blocked.status >= 400, JSON.stringify(blocked.body));
  assert.equal(
    await db.milestoneSubmission.count({ where: { milestoneId: created.id } }),
    0
  );

  // Started but unverified funding keeps work blocked.
  const orderId = await startOrder(project, created.id);
  row = await freelancerRow(created.id);
  assert.equal(row.fundingState, "PAYMENT_INITIATED");
  assert.equal(row.workEligible, false);
  assert.match(row.nextAction, /funding/i);

  await verify(project, created.id, mint(orderId, "8000.00"));
  row = await freelancerRow(created.id);
  assert.equal(row.fundingState, "FUNDED");
  assert.equal(row.fundingLabel, "Funded");
  assert.equal(row.workUnlocked, true);
  assert.equal(row.workEligible, true);
  assert.equal(row.nextAction, "Submit completed work");

  const allowed = await submit(created.id, {
    title: "Work after verified funding",
    previewUrl: "https://example.invalid/funded",
  });
  assert.equal(allowed.status, 201, JSON.stringify(allowed.body));
  assert.equal(
    await db.milestoneSubmission.count({ where: { milestoneId: created.id } }),
    1
  );
});

test("a milestone funded from an agreed plan credits funding after acknowledgement", async () => {
  const project = await assignment();
  const plan = (await post(owner, "projects/" + project.id + "/milestone-plans", {
    items: [{ title: "Planned stage", description: "From the plan", amount: "6000.00", dueDate: day(9) }],
  }, 201)).data.plan;
  await patch(owner, "projects/" + project.id + "/milestone-plans/" + plan.id, { action: "SUBMIT" });
  await patch(worker, "projects/" + project.id + "/milestone-plans/" + plan.id, { action: "ACKNOWLEDGE" });

  const staged = (await request(owner, milestonePath(project))).milestones;
  const planned = staged.find((row) => row.planItemId);
  assert.ok(planned, "the acknowledged plan should materialize a milestone");

  const before = await freelancerRow(planned.id);
  assert.equal(before.workEligible, false);

  const orderId = (await post(owner, milestonePath(project) + "/" + planned.id + "/payment", undefined, 201)).checkout.orderId;
  await verify(project, planned.id, mint(orderId, "6000.00"));

  const afterFunding = await freelancerRow(planned.id);
  assert.equal(afterFunding.fundingState, "FUNDED");
  assert.equal(afterFunding.workEligible, true);
});

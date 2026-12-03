import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { PrismaPg } from "@prisma/adapter-pg";
import prismaPackage from "@prisma/client";
import { createSandboxPayment } from "../src/lib/payment-provider.js";
import { SessionClient, startFixture } from "./auth-fixture.mjs";

// Runs against the randomly named disposable database created by the shared
// fixture. The sandbox secret is fixed for this process so the tests can mint
// provider-signed receipts with payloads a malicious client might try to forge.
const SANDBOX_SECRET = "verification-suite-sandbox-secret";
let fx, db, owner, other, worker, stranger;
const password = randomBytes(24).toString("hex");
const day = (offset) => new Date(Date.now() + 86400000 * offset).toISOString();
const data = {
  title: "Payment verification project",
  description: "Verify sandbox payments safely",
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

async function stage(project, amount = "4.35", title = "Verification stage") {
  return (await request(owner, milestonePath(project), "POST", { title, amount, dueDate: day(6) }, 201)).milestone;
}

async function startOrder(session, projectId, milestoneId) {
  const response = await session.request(
    "/api/projects/" + projectId + "/milestones/" + milestoneId + "/payment",
    { method: "POST" }
  );
  const body = await response.json();
  assert.equal(response.status, 201, JSON.stringify(body));
  return body.checkout.orderId;
}

async function sandboxReceipt(session, projectId, milestoneId) {
  const response = await session.request(
    "/api/projects/" + projectId + "/milestones/" + milestoneId + "/payment/sandbox",
    { method: "POST" }
  );
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

async function verify(session, projectId, milestoneId, body) {
  const response = await session.request(
    "/api/projects/" + projectId + "/milestones/" + milestoneId + "/payment/verify",
    {
      method: "POST",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }
  );
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

function mint(orderId, overrides = {}) {
  const receipt = createSandboxPayment(
    { orderId, amount: "4.35", currency: "INR", status: "captured", ...overrides },
    SANDBOX_SECRET
  );
  return { orderId, ...receipt };
}

const fundingOf = (milestoneId) =>
  db.milestoneFunding.findUnique({ where: { milestoneId }, include: { payments: true } });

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

test("verifies a captured sandbox payment and unlocks the milestone", async () => {
  const project = await assignment();
  const created = await stage(project);
  const orderId = await startOrder(owner, project.id, created.id);

  const receipt = await sandboxReceipt(owner, project.id, created.id);
  assert.equal(receipt.status, 200);
  assert.equal(receipt.body.code, "SANDBOX_PAYMENT_ISSUED");
  assert.equal(receipt.body.sandbox.orderId, orderId);
  assert.match(receipt.body.sandbox.paymentId, /^pay_sbx_/);
  assert.match(receipt.body.sandbox.signature, /^[a-f0-9]{64}$/);

  const verified = await verify(owner, project.id, created.id, receipt.body.sandbox);
  assert.equal(verified.status, 200);
  assert.equal(verified.body.code, "PAYMENT_VERIFIED");
  assert.equal(verified.body.replayed, false);
  assert.deepEqual(
    {
      payment: verified.body.payment.status,
      funding: verified.body.funding.status,
      milestone: verified.body.milestone.status,
      amount: verified.body.funding.amount,
    },
    { payment: "VERIFIED", funding: "FUNDED_LOCKED", milestone: "IN_PROGRESS", amount: "4.35" }
  );
  assert.equal(verified.body.payment.providerPaymentId, receipt.body.sandbox.paymentId);
  assert.ok(verified.body.payment.verifiedAt);
  assert.ok(verified.body.funding.fundedAt);

  // Nothing secret or internal leaves the server.
  const serialized = JSON.stringify(verified.body);
  for (const leaked of [SANDBOX_SECRET, "signature", "clientId", "freelancerId", "platformFee", "freelancerReceivable"]) {
    assert.ok(!serialized.includes(leaked), "verification response leaked " + leaked);
  }

  const funding = await fundingOf(created.id);
  assert.equal(funding.status, "FUNDED_LOCKED");
  assert.equal(funding.platformFee.toFixed(2), "0.44");
  assert.equal(funding.freelancerReceivable.toFixed(2), "3.91");
  assert.equal(funding.payments.length, 1);
  assert.equal(funding.payments[0].status, "VERIFIED");
  assert.equal(funding.payments[0].providerPaymentId, receipt.body.sandbox.paymentId);
  assert.ok(funding.payments[0].verifiedAt);
  assert.equal((await db.milestone.findUniqueOrThrow({ where: { id: created.id } })).status, "IN_PROGRESS");

  // Verified funding is what unlocks the freelancer's work.
  await post(worker, "freelancer/milestones/" + created.id + "/submissions", {
    title: "Work after verification",
    previewUrl: "https://example.invalid/verified",
  }, 201);
  assert.equal((await fundingOf(created.id)).status, "UNDER_REVIEW");
  assert.equal(await db.milestoneSubmission.count({ where: { milestoneId: created.id } }), 1);
});

test("rejects malformed, forged and unreadable verification payloads", async () => {
  const project = await assignment();
  const created = await stage(project);
  const orderId = await startOrder(owner, project.id, created.id);
  const receipt = mint(orderId);

  assert.equal((await verify(owner, project.id, created.id)).status, 400);
  const empty = await verify(owner, project.id, created.id, {});
  assert.equal(empty.status, 400);
  assert.equal(empty.body.code, "PAYMENT_INPUT_INVALID");

  const extra = await verify(owner, project.id, created.id, { ...receipt, amount: "1.00" });
  assert.equal(extra.status, 400);
  assert.equal(extra.body.code, "PAYMENT_INPUT_INVALID");

  const badOrder = await verify(owner, project.id, created.id, { ...receipt, orderId: "not-an-order" });
  assert.equal(badOrder.status, 400);
  assert.equal(badOrder.body.code, "PAYMENT_INPUT_INVALID");

  const badSignatureShape = await verify(owner, project.id, created.id, { ...receipt, signature: "xyz" });
  assert.equal(badSignatureShape.status, 400);

  const forged = await verify(owner, project.id, created.id, { ...receipt, signature: "0".repeat(64) });
  assert.equal(forged.status, 400);
  assert.equal(forged.body.code, "PAYMENT_SIGNATURE_INVALID");

  // A receipt signed by a different secret is not accepted.
  const foreign = {
    orderId,
    ...createSandboxPayment(
      { orderId, amount: "4.35", currency: "INR", status: "captured" },
      "another-provider-secret-key"
    ),
  };
  const unreadable = await verify(owner, project.id, created.id, foreign);
  assert.equal(unreadable.status, 400);
  assert.equal(unreadable.body.code, "PAYMENT_SIGNATURE_INVALID");

  const funding = await fundingOf(created.id);
  assert.equal(funding.status, "PAYMENT_PENDING");
  assert.equal(funding.payments[0].status, "CREATED");
  assert.equal(funding.payments[0].providerPaymentId, null);
  assert.equal((await db.milestone.findUniqueOrThrow({ where: { id: created.id } })).status, "PENDING");
});

test("rejects an order that belongs to another payment attempt", async () => {
  const project = await assignment();
  const first = await stage(project, "100.00", "First stage");
  const second = await stage(project, "100.00", "Second stage");
  const firstOrder = await startOrder(owner, project.id, first.id);
  const secondOrder = await startOrder(owner, project.id, second.id);

  const foreignOrder = await verify(owner, project.id, first.id, {
    ...mint(firstOrder),
    orderId: secondOrder,
  });
  assert.equal(foreignOrder.status, 409);
  assert.equal(foreignOrder.body.code, "PAYMENT_ORDER_MISMATCH");

  const crossMilestone = await verify(owner, project.id, second.id, mint(firstOrder));
  assert.equal(crossMilestone.status, 409);
  assert.equal(crossMilestone.body.code, "PAYMENT_ORDER_MISMATCH");

  assert.equal((await fundingOf(first.id)).status, "PAYMENT_PENDING");
  assert.equal((await fundingOf(second.id)).status, "PAYMENT_PENDING");
});

test("rejects amount, currency and unsettled payment states", async () => {
  const project = await assignment();
  const created = await stage(project);
  const orderId = await startOrder(owner, project.id, created.id);

  const amount = await verify(owner, project.id, created.id, mint(orderId, { amount: "1.00" }));
  assert.equal(amount.status, 409);
  assert.equal(amount.body.code, "PAYMENT_AMOUNT_MISMATCH");

  const currency = await verify(owner, project.id, created.id, mint(orderId, { currency: "USD" }));
  assert.equal(currency.status, 409);
  assert.equal(currency.body.code, "PAYMENT_CURRENCY_MISMATCH");

  for (const status of ["failed", "pending", "authorized"]) {
    const unsettled = await verify(owner, project.id, created.id, mint(orderId, { status }));
    assert.equal(unsettled.status, 409, status);
    assert.equal(unsettled.body.code, "PAYMENT_NOT_CAPTURED", status);
  }

  const funding = await fundingOf(created.id);
  assert.equal(funding.status, "PAYMENT_PENDING");
  assert.equal(funding.payments.length, 1);
  assert.equal(funding.payments[0].status, "CREATED");
  assert.equal((await db.milestone.findUniqueOrThrow({ where: { id: created.id } })).status, "PENDING");
});

test("rejects wrong participants, projects and milestones", async () => {
  const project = await assignment();
  const created = await stage(project);
  const orderId = await startOrder(owner, project.id, created.id);
  const receipt = mint(orderId);

  const anonymous = await new SessionClient(fx.origin).request(
    "/api/projects/" + project.id + "/milestones/" + created.id + "/payment/verify",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(receipt) }
  );
  assert.equal(anonymous.status, 401);

  assert.equal((await verify(worker, project.id, created.id, receipt)).status, 403);
  assert.equal((await verify(stranger, project.id, created.id, receipt)).status, 403);
  assert.equal((await verify(other, project.id, created.id, receipt)).status, 403);

  const unstarted = await stage(project, "50.00", "Not started");
  const noAttempt = await verify(owner, project.id, unstarted.id, receipt);
  assert.equal(noAttempt.status, 409);
  assert.equal(noAttempt.body.code, "NO_PAYMENT_TO_VERIFY");

  const foreignProject = await assignment();
  const foreignStage = await stage(foreignProject, "50.00", "Foreign stage");
  const wrongProject = await verify(owner, project.id, foreignStage.id, receipt);
  assert.equal(wrongProject.status, 404);

  const missingProject = await verify(owner, "wrong-parent", created.id, receipt);
  assert.equal(missingProject.status, 404);
  assert.equal((await fundingOf(created.id)).status, "PAYMENT_PENDING");
});

test("a provider order cannot be used for a second milestone", async () => {
  const project = await assignment();
  const first = await stage(project, "100.00", "Paid stage");
  const second = await stage(project, "100.00", "Reused stage");
  const firstOrder = await startOrder(owner, project.id, first.id);
  const secondOrder = await startOrder(owner, project.id, second.id);
  assert.notEqual(secondOrder, firstOrder);

  const receipt = mint(firstOrder, { amount: "100.00" });
  const firstVerify = await verify(owner, project.id, first.id, receipt);
  assert.equal(firstVerify.status, 200, JSON.stringify(firstVerify.body));

  // The database refuses a second attempt that carries an order which is already
  // recorded, so two attempts can never compete for one provider payment.
  const secondFunding = await fundingOf(second.id);
  await assert.rejects(
    db.paymentTransaction.create({
      data: {
        milestoneFundingId: secondFunding.id,
        clientId: "owner",
        provider: "SIMULATED",
        providerOrderId: firstOrder,
        amount: "100.00",
        currency: "INR",
        status: "CREATED",
      },
    })
  );

  const funding = await fundingOf(second.id);
  assert.equal(funding.status, "PAYMENT_PENDING");
  assert.equal(funding.payments.length, 1);
  assert.equal(funding.payments[0].providerOrderId, secondOrder);
  assert.equal(funding.payments[0].providerPaymentId, null);
  assert.equal((await db.milestone.findUniqueOrThrow({ where: { id: second.id } })).status, "PENDING");

  // The second milestone still funds with its own order and its own payment.
  const secondReceipt = mint(secondOrder, { amount: "100.00" });
  const secondVerify = await verify(owner, project.id, second.id, secondReceipt);
  assert.equal(secondVerify.status, 200, JSON.stringify(secondVerify.body));
  assert.equal((await fundingOf(first.id)).payments.length, 1);
  assert.equal((await fundingOf(second.id)).payments.length, 1);
});

test("duplicate verification is idempotent and keeps one funding record", async () => {
  const project = await assignment();
  const created = await stage(project, "250.00", "Idempotent stage");
  const orderId = await startOrder(owner, project.id, created.id);
  const receipt = mint(orderId, { amount: "250.00" });

  const first = await verify(owner, project.id, created.id, receipt);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const fundingAfterFirst = await fundingOf(created.id);

  const second = await verify(owner, project.id, created.id, receipt);
  assert.equal(second.status, 200);
  assert.equal(second.body.code, "PAYMENT_ALREADY_VERIFIED");
  assert.equal(second.body.replayed, true);
  assert.equal(second.body.payment.providerPaymentId, first.body.payment.providerPaymentId);
  assert.equal(second.body.funding.fundedAt, first.body.funding.fundedAt);

  // A different provider payment for an already verified milestone is refused.
  const otherReceipt = mint(orderId, { amount: "250.00" });
  assert.notEqual(otherReceipt.paymentId, receipt.paymentId);
  const conflicting = await verify(owner, project.id, created.id, otherReceipt);
  assert.equal(conflicting.status, 409);
  assert.equal(conflicting.body.code, "ALREADY_VERIFIED");

  const fundingAfterRepeat = await fundingOf(created.id);
  assert.equal(fundingAfterRepeat.id, fundingAfterFirst.id);
  assert.equal(fundingAfterRepeat.payments.length, 1);
  assert.equal(fundingAfterRepeat.status, "FUNDED_LOCKED");
  assert.equal(
    (await db.paymentTransaction.count({ where: { funding: { milestone: { projectId: project.id } } } })),
    1
  );
  assert.equal((await db.milestone.findUniqueOrThrow({ where: { id: created.id } })).status, "IN_PROGRESS");
});

test("a failed funding write rolls the whole verification back", async () => {
  const project = await assignment();
  const created = await stage(project, "300.00", "Rollback stage");
  const orderId = await startOrder(owner, project.id, created.id);
  const receipt = mint(orderId, { amount: "300.00" });

  await db.$executeRawUnsafe(
    "CREATE FUNCTION verify_fail_funding() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced verification failure'; END $$;"
  );
  await db.$executeRawUnsafe(
    "CREATE TRIGGER verify_fail_funding BEFORE UPDATE ON milestone_fundings FOR EACH ROW WHEN (OLD.\"milestoneId\" = '" +
      created.id +
      "') EXECUTE FUNCTION verify_fail_funding();"
  );
  try {
    const failed = await verify(owner, project.id, created.id, receipt);
    assert.equal(failed.status, 500, JSON.stringify(failed.body));
    assert.equal(failed.body.success, false);
  } finally {
    await db.$executeRawUnsafe("DROP TRIGGER IF EXISTS verify_fail_funding ON milestone_fundings;");
    await db.$executeRawUnsafe("DROP FUNCTION IF EXISTS verify_fail_funding();");
  }

  // No part of the transition survived: payment, escrow and milestone are untouched.
  let funding = await fundingOf(created.id);
  assert.equal(funding.status, "PAYMENT_PENDING");
  assert.equal(funding.fundedAt, null);
  assert.equal(funding.payments[0].status, "CREATED");
  assert.equal(funding.payments[0].providerPaymentId, null);
  assert.equal(funding.payments[0].verifiedAt, null);
  assert.equal((await db.milestone.findUniqueOrThrow({ where: { id: created.id } })).status, "PENDING");

  // The attempt is still usable once the failure is gone.
  const retried = await verify(owner, project.id, created.id, receipt);
  assert.equal(retried.status, 200);
  funding = await fundingOf(created.id);
  assert.equal(funding.status, "FUNDED_LOCKED");
  assert.equal(funding.payments[0].status, "VERIFIED");
});

test("an already funded milestone cannot be verified again", async () => {
  const project = await assignment();
  const created = await stage(project, "100.00", "Already verified");

  // S4.7A: the only way to fund is the verified sandbox flow.
  const orderId = await startOrder(owner, project.id, created.id);
  const first = await verify(owner, project.id, created.id, mint(orderId, { amount: "100.00" }));
  assert.equal(first.status, 200, JSON.stringify(first.body));

  // A second, valid sandbox receipt for the same milestone is refused: one
  // verified payment funds a milestone exactly once.
  const secondOrder = "order_second_" + randomBytes(4).toString("hex");
  const attempt = await verify(owner, project.id, created.id, mint(secondOrder, { amount: "100.00" }));
  assert.equal(attempt.status, 409);
  assert.equal(attempt.body.code, "ALREADY_VERIFIED");

  const funding = await fundingOf(created.id);
  assert.equal(funding.status, "FUNDED_LOCKED");
  assert.equal(funding.payments.length, 1);
  assert.equal(funding.payments[0].providerPaymentId, first.body.payment.providerPaymentId);
});

test("sandbox simulation requires an existing order and the owning client", async () => {
  const project = await assignment();
  const created = await stage(project, "75.00", "No order yet");

  const early = await sandboxReceipt(owner, project.id, created.id);
  assert.equal(early.status, 409);
  assert.equal(early.body.code, "NO_PAYMENT_TO_VERIFY");

  await startOrder(owner, project.id, created.id);
  assert.equal((await sandboxReceipt(other, project.id, created.id)).status, 403);
  assert.equal((await sandboxReceipt(worker, project.id, created.id)).status, 403);
});

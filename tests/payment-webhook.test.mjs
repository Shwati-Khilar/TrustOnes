import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createHmac, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { PrismaPg } from "@prisma/adapter-pg";
import prismaPackage from "@prisma/client";
import { createSandboxPayment, createSandboxWebhookEvent } from "../src/lib/payment-provider.js";
import { SessionClient, startFixture } from "./auth-fixture.mjs";

// Runs against the disposable database created by the shared fixture. Both sandbox
// secrets are fixed for this process so the tests can sign webhook deliveries the
// way the provider would, and forge them the way an attacker would.
const SANDBOX_SECRET = "webhook-suite-sandbox-secret";
const WEBHOOK_SECRET = "webhook-suite-webhook-secret";
let fx, db, owner, worker;
const password = randomBytes(24).toString("hex");
const day = (offset) => new Date(Date.now() + 86400000 * offset).toISOString();
const data = {
  title: "Payment webhook project",
  description: "Process sandbox webhooks safely",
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

async function stage(project, amount = "4.35", title = "Webhook stage") {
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

async function verify(session, projectId, milestoneId, body) {
  const response = await session.request(
    "/api/projects/" + projectId + "/milestones/" + milestoneId + "/payment/verify",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
  );
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

async function postWebhook(rawBody, headers) {
  const response = await fetch(fx.origin + "/api/webhooks/payments", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: rawBody,
  });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { unparsedBody: text.slice(0, 300) };
  }
  return { status: response.status, body };
}

// Delivers a provider-signed webhook exactly as Razorpay/sandbox would.
function signedEvent({
  eventId = "evt_" + randomBytes(10).toString("hex"),
  type = "payment.captured",
  paymentId = "pay_test_" + randomBytes(8).toString("hex"),
  orderId,
  amount = "4.35",
  currency = "INR",
  status = "captured",
}) {
  return {
    eventId,
    paymentId,
    ...createSandboxWebhookEvent(
      { eventId, type, paymentId, orderId, amount, currency, status },
      WEBHOOK_SECRET
    ),
  };
}

async function deliver(options) {
  const signed = signedEvent(options);
  const result = await postWebhook(signed.rawBody, signed.headers);
  return { ...result, signed };
}

const fundingOf = (milestoneId) =>
  db.milestoneFunding.findUnique({ where: { milestoneId }, include: { payments: true } });

const milestoneOf = (id) => db.milestone.findUniqueOrThrow({ where: { id } });

before(async () => {
  fx = await startFixture({
    env: {
      PAYMENT_SANDBOX_SECRET: SANDBOX_SECRET,
      PAYMENT_SANDBOX_WEBHOOK_SECRET: WEBHOOK_SECRET,
    },
  });
  db = new prismaPackage.PrismaClient({ adapter: new PrismaPg({ connectionString: fx.databaseUrl }) });
  [owner, worker] = await Promise.all([account("owner", "CLIENT"), account("worker", "FREELANCER")]);
});

after(async () => {
  await db?.$disconnect();
  await fx?.stop();
});

test("a valid webhook funds the milestone exactly once", async () => {
  const project = await assignment();
  const created = await stage(project);
  const orderId = await startOrder(owner, project.id, created.id);
  const eventId = "evt_" + randomBytes(10).toString("hex");
  const paymentId = "pay_test_" + randomBytes(8).toString("hex");

  const result = await deliver({ eventId, paymentId, orderId });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.code, "PAYMENT_VERIFIED");
  assert.equal(result.body.replayed, false);

  const funding = await fundingOf(created.id);
  assert.equal(funding.status, "FUNDED_LOCKED");
  assert.equal(funding.payments.length, 1);
  assert.equal(funding.payments[0].status, "VERIFIED");
  assert.equal(funding.payments[0].providerPaymentId, paymentId);
  assert.equal(funding.payments[0].rawWebhookEventId, eventId);
  assert.ok(funding.payments[0].verifiedAt);
  assert.equal(funding.platformFee.toFixed(2), "0.44");
  assert.equal(funding.freelancerReceivable.toFixed(2), "3.91");
  assert.equal((await milestoneOf(created.id)).status, "IN_PROGRESS");

  // The response never carries the signing secret or a provider signature.
  const serialized = JSON.stringify(result.body);
  for (const leaked of [WEBHOOK_SECRET, SANDBOX_SECRET, "signature", "signature\""]) {
    assert.ok(!serialized.includes(leaked), "webhook response leaked " + leaked);
  }
  assert.ok(!serialized.includes(result.signed.signature));

  // Funding is what unlocks the freelancer's work.
  await post(worker, "freelancer/milestones/" + created.id + "/submissions", {
    title: "Work after a webhook",
    previewUrl: "https://example.invalid/webhook",
  }, 201);
  assert.equal((await fundingOf(created.id)).status, "UNDER_REVIEW");
});

test("an invalid signature creates no financial records", async () => {
  const project = await assignment();
  const created = await stage(project);
  const orderId = await startOrder(owner, project.id, created.id);
  const signed = signedEvent({ orderId });

  const tampered = await postWebhook(signed.rawBody, {
    ...signed.headers,
    "x-sandbox-signature": "0".repeat(64),
  });
  assert.equal(tampered.status, 400);
  assert.equal(tampered.body.code, "WEBHOOK_SIGNATURE_INVALID");

  const missing = await postWebhook(signed.rawBody, { "x-sandbox-event-id": signed.eventId });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.code, "WEBHOOK_SIGNATURE_INVALID");

  // A body that was altered after signing is rejected too.
  const altered = await postWebhook(
    signed.rawBody.replace('"amount":435', '"amount":1'),
    signed.headers
  );
  assert.equal(altered.status, 400);
  assert.equal(altered.body.code, "WEBHOOK_SIGNATURE_INVALID");

  const funding = await fundingOf(created.id);
  assert.equal(funding.status, "PAYMENT_PENDING");
  assert.equal(funding.payments[0].status, "CREATED");
  assert.equal(funding.payments[0].rawWebhookEventId, null);
  assert.equal((await milestoneOf(created.id)).status, "PENDING");
});

test("malformed, unknown and unrelated events are handled safely", async () => {
  const project = await assignment();
  const created = await stage(project);
  const orderId = await startOrder(owner, project.id, created.id);

  // Signed, but not JSON.
  const rawBody = "not-json";
  const signature = createHmac("sha256", WEBHOOK_SECRET).update(rawBody).digest("hex");
  const malformed = await postWebhook(rawBody, {
    "x-sandbox-signature": signature,
    "x-sandbox-event-id": "evt_malformed_1",
  });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.code, "WEBHOOK_MALFORMED");

  // Signed JSON with no payment entity.
  const emptyBody = JSON.stringify({ id: "evt_empty_1", event: "payment.captured" });
  const emptySignature = createHmac("sha256", WEBHOOK_SECRET).update(emptyBody).digest("hex");
  const empty = await postWebhook(emptyBody, {
    "x-sandbox-signature": emptySignature,
    "x-sandbox-event-id": "evt_empty_1",
  });
  assert.equal(empty.status, 400);
  assert.equal(empty.body.code, "WEBHOOK_MALFORMED");

  for (const type of ["payment.authorized", "refund.created", "payout.processed", "order.paid"]) {
    const ignored = await deliver({ orderId, type });
    assert.equal(ignored.status, 200, type);
    assert.equal(ignored.body.code, "WEBHOOK_IGNORED", type);
  }

  const funding = await fundingOf(created.id);
  assert.equal(funding.status, "PAYMENT_PENDING");
  assert.equal(funding.payments.length, 1);
  assert.equal(funding.payments[0].status, "CREATED");
});

test("a duplicate delivery is idempotent", async () => {
  const project = await assignment();
  const created = await stage(project);
  const orderId = await startOrder(owner, project.id, created.id);
  const event = signedEvent({ orderId });

  const first = await postWebhook(event.rawBody, event.headers);
  assert.equal(first.status, 200);
  assert.equal(first.body.code, "PAYMENT_VERIFIED");
  assert.equal(first.body.replayed, false);

  const second = await postWebhook(event.rawBody, event.headers);
  assert.equal(second.status, 200);
  assert.equal(second.body.code, "PAYMENT_ALREADY_VERIFIED");
  assert.equal(second.body.replayed, true);

  const funding = await fundingOf(created.id);
  assert.equal(funding.status, "FUNDED_LOCKED");
  assert.equal(funding.payments.length, 1);
  assert.equal(funding.payments[0].rawWebhookEventId, event.eventId);
  assert.equal(await db.paymentTransaction.count({ where: { id: funding.payments[0].id } }), 1);
  assert.equal(await db.milestone.count({ where: { id: created.id, status: "IN_PROGRESS" } }), 1);
});

test("a replayed payment under a new event id and a conflicting payment are refused", async () => {
  const project = await assignment();
  const created = await stage(project);
  const orderId = await startOrder(owner, project.id, created.id);
  const first = await deliver({ orderId });
  assert.equal(first.status, 200);

  // Same provider payment, different event id: still a replay, never a new funding.
  const replay = await deliver({ orderId, paymentId: first.signed.paymentId });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.code, "PAYMENT_ALREADY_VERIFIED");

  // Different provider payment for an attempt that already settled is a conflict.
  const conflicting = await deliver({ orderId });
  assert.equal(conflicting.status, 409);
  assert.equal(conflicting.body.code, "ALREADY_VERIFIED");

  const funding = await fundingOf(created.id);
  assert.equal(funding.status, "FUNDED_LOCKED");
  assert.equal(funding.payments.length, 1);
  assert.equal(funding.payments[0].providerPaymentId, first.signed.paymentId);
  assert.equal((await milestoneOf(created.id)).status, "IN_PROGRESS");
});

test("a verified provider payment cannot fund a second milestone", async () => {
  const project = await assignment();
  const first = await stage(project, "100.00", "Paid stage");
  const second = await stage(project, "100.00", "Reused stage");
  const firstOrder = await startOrder(owner, project.id, first.id);
  const secondOrder = await startOrder(owner, project.id, second.id);

  const paid = await deliver({ orderId: firstOrder, amount: "100.00" });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));

  const reused = await deliver({
    orderId: secondOrder,
    paymentId: paid.signed.paymentId,
    amount: "100.00",
  });
  assert.equal(reused.status, 409, JSON.stringify(reused.body));
  assert.equal(reused.body.code, "PAYMENT_ALREADY_USED");

  const other = await fundingOf(second.id);
  assert.equal(other.status, "PAYMENT_PENDING");
  assert.equal(other.payments[0].providerPaymentId, null);
  assert.equal((await milestoneOf(second.id)).status, "PENDING");
});

test("concurrent duplicate deliveries settle once", async () => {
  const project = await assignment();
  const created = await stage(project);
  const orderId = await startOrder(owner, project.id, created.id);
  const event = signedEvent({ orderId });

  const results = await Promise.all([
    postWebhook(event.rawBody, event.headers),
    postWebhook(event.rawBody, event.headers),
    postWebhook(event.rawBody, event.headers),
  ]);

  for (const result of results) {
    assert.equal(result.status, 200, JSON.stringify(result.body));
  }
  assert.equal(results.filter((result) => result.body.code === "PAYMENT_VERIFIED").length, 1);
  assert.equal(results.filter((result) => result.body.code === "PAYMENT_ALREADY_VERIFIED").length, 2);

  const funding = await fundingOf(created.id);
  assert.equal(funding.status, "FUNDED_LOCKED");
  assert.equal(funding.payments.length, 1);
  assert.equal(funding.payments[0].status, "VERIFIED");
});

test("an incorrect amount creates no funding", async () => {
  const project = await assignment();
  const created = await stage(project, "100.00", "Amount stage");
  const orderId = await startOrder(owner, project.id, created.id);

  const result = await deliver({ orderId, amount: "101.00" });
  assert.equal(result.status, 409, JSON.stringify(result.body));
  assert.equal(result.body.code, "PAYMENT_AMOUNT_MISMATCH");

  const funding = await fundingOf(created.id);
  assert.equal(funding.status, "PAYMENT_PENDING");
  assert.equal(funding.payments[0].status, "CREATED");
  assert.equal(funding.payments[0].providerPaymentId, null);
  assert.equal((await milestoneOf(created.id)).status, "PENDING");
});

test("an incorrect currency creates no funding", async () => {
  const project = await assignment();
  const created = await stage(project);
  const orderId = await startOrder(owner, project.id, created.id);

  const result = await deliver({ orderId, currency: "USD" });
  assert.equal(result.status, 409, JSON.stringify(result.body));
  assert.equal(result.body.code, "PAYMENT_CURRENCY_MISMATCH");

  const funding = await fundingOf(created.id);
  assert.equal(funding.status, "PAYMENT_PENDING");
  assert.equal(funding.payments[0].status, "CREATED");
  assert.equal((await milestoneOf(created.id)).status, "PENDING");
});

test("a wrong order or a mismatched milestone amount creates no funding", async () => {
  const project = await assignment();
  const first = await stage(project, "100.00", "First stage");
  const second = await stage(project, "250.00", "Second stage");
  const orderId = await startOrder(owner, project.id, first.id);

  // An order the application never issued is acknowledged but not applied.
  const unknown = await deliver({ orderId: "order_sbx_unknown_" + randomBytes(4).toString("hex") });
  assert.equal(unknown.status, 200);
  assert.equal(unknown.body.code, "WEBHOOK_IGNORED");

  // A captured payment carrying another milestone's amount cannot fund either one.
  const mismatch = await deliver({ orderId, amount: "250.00" });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.body.code, "PAYMENT_AMOUNT_MISMATCH");

  const firstFunding = await fundingOf(first.id);
  assert.equal(firstFunding.status, "PAYMENT_PENDING");
  assert.equal(firstFunding.payments.filter((row) => row.status === "VERIFIED").length, 0);
  assert.equal((await milestoneOf(first.id)).status, "PENDING");
  // The second milestone was never given an order, so it has no funding at all.
  assert.equal(await fundingOf(second.id), null);
  assert.equal((await milestoneOf(second.id)).status, "PENDING");
});

test("webhook and verification endpoint cannot both fund the same payment", async () => {
  const project = await assignment();
  const created = await stage(project);
  const orderId = await startOrder(owner, project.id, created.id);
  const receipt = createSandboxPayment(
    { orderId, amount: "4.35", currency: "INR", status: "captured" },
    SANDBOX_SECRET
  );

  // Endpoint first, then the provider webhook for the very same payment.
  const verified = await verify(owner, project.id, created.id, { orderId, ...receipt });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));

  const webhook = await deliver({ orderId, paymentId: receipt.paymentId });
  assert.equal(webhook.status, 200, JSON.stringify(webhook.body));
  assert.equal(webhook.body.code, "PAYMENT_ALREADY_VERIFIED");

  let funding = await fundingOf(created.id);
  assert.equal(funding.payments.length, 1);
  assert.equal(funding.status, "FUNDED_LOCKED");

  // Webhook first, then the endpoint for the same payment.
  const second = await stage(project, "9.99", "Webhook first stage");
  const secondOrder = await startOrder(owner, project.id, second.id);
  const secondReceipt = createSandboxPayment(
    { orderId: secondOrder, amount: "9.99", currency: "INR", status: "captured" },
    SANDBOX_SECRET
  );
  const delivered = await deliver({
    orderId: secondOrder,
    paymentId: secondReceipt.paymentId,
    amount: "9.99",
  });
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));

  const afterWebhook = await verify(owner, project.id, second.id, {
    orderId: secondOrder,
    ...secondReceipt,
  });
  assert.equal(afterWebhook.status, 200, JSON.stringify(afterWebhook.body));
  assert.equal(afterWebhook.body.code, "PAYMENT_ALREADY_VERIFIED");

  funding = await fundingOf(second.id);
  assert.equal(funding.payments.length, 1);
  assert.equal(funding.status, "FUNDED_LOCKED");
  assert.equal((await milestoneOf(second.id)).status, "IN_PROGRESS");
});

test("concurrent webhook and verification calls fund once", async () => {
  const project = await assignment();
  const created = await stage(project);
  const orderId = await startOrder(owner, project.id, created.id);
  const receipt = createSandboxPayment(
    { orderId, amount: "4.35", currency: "INR", status: "captured" },
    SANDBOX_SECRET
  );

  const [webhook, endpoint] = await Promise.all([
    deliver({ orderId, paymentId: receipt.paymentId }),
    verify(owner, project.id, created.id, { orderId, ...receipt }),
  ]);

  assert.equal(webhook.status, 200, JSON.stringify(webhook.body));
  assert.equal(endpoint.status, 200, JSON.stringify(endpoint.body));

  const funding = await fundingOf(created.id);
  assert.equal(funding.status, "FUNDED_LOCKED");
  assert.equal(funding.payments.length, 1);
  assert.equal(funding.payments[0].providerPaymentId, receipt.paymentId);
  assert.equal((await milestoneOf(created.id)).status, "IN_PROGRESS");
});

test("a failed payment event never undoes a verified payment", async () => {
  const project = await assignment();
  const created = await stage(project);
  const orderId = await startOrder(owner, project.id, created.id);
  const first = await deliver({ orderId });
  assert.equal(first.status, 200);

  const stale = await deliver({
    orderId,
    type: "payment.failed",
    paymentId: first.signed.paymentId,
    status: "failed",
  });
  assert.equal(stale.status, 200);
  assert.equal(stale.body.code, "WEBHOOK_IGNORED");

  const funding = await fundingOf(created.id);
  assert.equal(funding.status, "FUNDED_LOCKED");
  assert.equal(funding.payments[0].status, "VERIFIED");
  assert.equal((await milestoneOf(created.id)).status, "IN_PROGRESS");
});

test("a failed attempt is recorded without funding and its late capture is refused", async () => {
  const project = await assignment();
  const created = await stage(project);
  const orderId = await startOrder(owner, project.id, created.id);

  const failed = await deliver({ orderId, type: "payment.failed", status: "failed" });
  assert.equal(failed.status, 200, JSON.stringify(failed.body));
  assert.equal(failed.body.code, "PAYMENT_FAILED");

  const duplicate = await deliver({ orderId, type: "payment.failed", status: "failed" });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.code, "PAYMENT_ALREADY_FAILED");

  // The attempt is closed, so a late capture cannot fund it.
  const late = await deliver({ orderId });
  assert.equal(late.status, 409, JSON.stringify(late.body));
  assert.equal(late.body.code, "PAYMENT_ATTEMPT_NOT_OPEN");

  const funding = await fundingOf(created.id);
  assert.equal(funding.status, "PAYMENT_PENDING");
  assert.equal(funding.payments[0].status, "FAILED");
  assert.equal(funding.payments[0].providerPaymentId, null);
  assert.equal((await milestoneOf(created.id)).status, "PENDING");
});

test("a failed funding write rolls the whole webhook back and can be retried", async () => {
  const project = await assignment();
  const created = await stage(project, "300.00", "Webhook rollback stage");
  const orderId = await startOrder(owner, project.id, created.id);
  const event = signedEvent({ orderId, amount: "300.00" });

  await db.$executeRawUnsafe(
    "CREATE FUNCTION webhook_fail_funding() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced webhook failure'; END $$;"
  );
  await db.$executeRawUnsafe(
    "CREATE TRIGGER webhook_fail_funding BEFORE UPDATE ON milestone_fundings FOR EACH ROW WHEN (OLD.\"milestoneId\" = '" +
      created.id +
      "') EXECUTE FUNCTION webhook_fail_funding();"
  );
  try {
    const failed = await postWebhook(event.rawBody, event.headers);
    assert.equal(failed.status, 500, JSON.stringify(failed.body));
    assert.equal(failed.body.code, "WEBHOOK_FAILED");
  } finally {
    await db.$executeRawUnsafe("DROP TRIGGER IF EXISTS webhook_fail_funding ON milestone_fundings;");
    await db.$executeRawUnsafe("DROP FUNCTION IF EXISTS webhook_fail_funding();");
  }

  // No part of the event survived: the provider can safely retry the delivery.
  let funding = await fundingOf(created.id);
  assert.equal(funding.status, "PAYMENT_PENDING");
  assert.equal(funding.fundedAt, null);
  assert.equal(funding.payments[0].status, "CREATED");
  assert.equal(funding.payments[0].providerPaymentId, null);
  assert.equal(funding.payments[0].rawWebhookEventId, null);
  assert.equal((await milestoneOf(created.id)).status, "PENDING");

  const retried = await postWebhook(event.rawBody, event.headers);
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal(retried.body.code, "PAYMENT_VERIFIED");

  funding = await fundingOf(created.id);
  assert.equal(funding.status, "FUNDED_LOCKED");
  assert.equal(funding.payments.length, 1);
  assert.equal(funding.payments[0].rawWebhookEventId, event.eventId);
});

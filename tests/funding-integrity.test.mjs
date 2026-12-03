import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import bcrypt from "bcryptjs";
import { PrismaPg } from "@prisma/adapter-pg";
import prismaPackage from "@prisma/client";
import { createSandboxPayment, createSandboxWebhookEvent } from "../src/lib/payment-provider.js";
import { SessionClient, startFixture } from "./auth-fixture.mjs";

// Runs against the disposable database the shared fixture builds from every
// migration on disk. Both sandbox secrets are fixed for this process so the suite
// can settle a payment through either the client endpoint or a provider webhook.
const SANDBOX_SECRET = "integrity-suite-sandbox-secret";
const WEBHOOK_SECRET = "integrity-suite-webhook-secret";
let fx, db, owner, other, worker;
const password = randomBytes(24).toString("hex");
const day = (offset) => new Date(Date.now() + 86400000 * offset).toISOString();
const data = {
  title: "Funding integrity project",
  description: "One payment, one financial record chain",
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

async function request(session, pathname, method = "GET", input, status = 200) {
  const response = await session.request("/api/" + pathname, {
    method,
    headers: { "Content-Type": "application/json" },
    body: input === undefined ? undefined : JSON.stringify(input),
  });
  const value = await response.json();
  assert.equal(response.status, status, pathname + " " + JSON.stringify(value));
  return value;
}

const post = (session, pathname, input, status = 200) => request(session, pathname, "POST", input, status);
const patch = (session, pathname, input, status = 200) => request(session, pathname, "PATCH", input, status);
const milestonePath = (project) => "projects/" + project.id + "/milestones";

async function assignment() {
  const project = (await post(owner, "projects", data, 201)).project;
  await post(owner, "projects/" + project.id + "/publish", { visibility: "PUBLIC" });
  const invitation = (await post(owner, "projects/" + project.id + "/invitations", { ...terms, freelancerId: "worker" }, 201)).data;
  await patch(worker, "negotiations/" + invitation.id, { action: "ACCEPT", version: 1 });
  return (await request(owner, "projects/" + project.id)).project;
}

async function stage(project, amount = "100.00", title = "Integrity stage") {
  return (await request(owner, milestonePath(project), "POST", { title, amount, dueDate: day(6) }, 201)).milestone;
}

async function startOrder(project, milestoneId) {
  const response = await owner.request(
    "/api/projects/" + project.id + "/milestones/" + milestoneId + "/payment",
    { method: "POST" }
  );
  const body = await response.json();
  assert.equal(response.status, 201, JSON.stringify(body));
  return body.checkout.orderId;
}

function mint(orderId, amount = "100.00") {
  return { orderId, ...createSandboxPayment({ orderId, amount, currency: "INR", status: "captured" }, SANDBOX_SECRET) };
}

async function verify(project, milestoneId, body) {
  const response = await owner.request(
    "/api/projects/" + project.id + "/milestones/" + milestoneId + "/payment/verify",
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

function signedEvent({ eventId = "evt_" + randomBytes(10).toString("hex"), type = "payment.captured", paymentId, orderId, amount = "100.00", currency = "INR", status = "captured" }) {
  return createSandboxWebhookEvent({ eventId, type, paymentId, orderId, amount, currency, status }, WEBHOOK_SECRET);
}

async function deliver(options) {
  const signed = signedEvent(options);
  const result = await postWebhook(signed.rawBody, signed.headers);
  return { ...result, signed };
}

const fundingOf = (milestoneId) =>
  db.milestoneFunding.findUnique({ where: { milestoneId }, include: { payments: true } });
const milestoneOf = (id) => db.milestone.findUniqueOrThrow({ where: { id } });
const paymentCount = (projectId) =>
  db.paymentTransaction.count({ where: { funding: { milestone: { projectId } } } });

const rawId = (prefix) => prefix + "_" + randomBytes(8).toString("hex");

before(async () => {
  fx = await startFixture({
    env: { PAYMENT_SANDBOX_SECRET: SANDBOX_SECRET, PAYMENT_SANDBOX_WEBHOOK_SECRET: WEBHOOK_SECRET },
  });
  db = new prismaPackage.PrismaClient({ adapter: new PrismaPg({ connectionString: fx.databaseUrl }) });
  [owner, other] = await Promise.all([account("owner", "CLIENT"), account("other", "CLIENT")]);
  worker = await account("worker", "FREELANCER");
});

after(async () => {
  await db?.$disconnect();
  await fx?.stop();
});

test("one verified payment produces one consistent, traceable funding chain", async () => {
  const project = await assignment();
  const created = await stage(project, "100.00", "Traceable stage");
  const orderId = await startOrder(project, created.id);
  const receipt = mint(orderId);

  const funded = await verify(project, created.id, receipt);
  assert.equal(funded.status, 200, JSON.stringify(funded.body));
  assert.equal(funded.body.code, "PAYMENT_VERIFIED");

  const funding = await fundingOf(created.id);
  const milestone = await milestoneOf(created.id);
  assert.ok(funding);
  assert.equal(funding.payments.length, 1);
  const payment = funding.payments[0];

  // Every link of the chain points at the record before it, and only at it.
  assert.equal(funding.milestoneId, milestone.id);
  assert.equal(funding.clientId, "owner");
  assert.equal(funding.freelancerId, "worker");
  assert.equal(payment.milestoneFundingId, funding.id);
  assert.equal(payment.clientId, funding.clientId);
  assert.equal(payment.providerOrderId, orderId);
  assert.equal(payment.providerPaymentId, receipt.paymentId);
  assert.equal(payment.amount.toFixed(2), funding.amount.toFixed(2));

  // The state of each record agrees with the others at the moment of settlement.
  assert.equal(payment.status, "VERIFIED");
  assert.ok(payment.verifiedAt);
  assert.equal(funding.status, "FUNDED_LOCKED");
  assert.ok(funding.fundedAt);
  assert.equal(milestone.status, "IN_PROGRESS");

  // Money is conserved: the client's charge is fee plus freelancer receivable.
  assert.equal(funding.amount.toFixed(2), "100.00");
  assert.equal(funding.platformFee.toFixed(2), "10.00");
  assert.equal(funding.freelancerReceivable.toFixed(2), "90.00");
  assert.equal(
    funding.platformFee.plus(funding.freelancerReceivable).toFixed(2),
    funding.amount.toFixed(2)
  );

  // One payment, one funding row, one chain for this project.
  assert.equal(await paymentCount(project.id), 1);
  assert.equal(await db.milestoneFunding.count({ where: { milestone: { projectId: project.id } } }), 1);
});

test("the database refuses a second record for the same financial effect", async () => {
  const project = await assignment();
  const first = await stage(project, "100.00", "Settled stage");
  const second = await stage(project, "100.00", "Spare stage");
  const firstOrder = await startOrder(project, first.id);
  const secondOrder = await startOrder(project, second.id);
  assert.notEqual(firstOrder, secondOrder);

  // Settle the first milestone through a signed provider webhook, which records
  // the order, the provider payment and the webhook event on one row.
  const receipt = mint(firstOrder);
  const delivered = await deliver({ orderId: firstOrder, paymentId: receipt.paymentId, amount: "100.00" });
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));

  const settled = await fundingOf(first.id);
  const payment = settled.payments[0];
  assert.equal(payment.status, "VERIFIED");
  assert.ok(payment.rawWebhookEventId);
  const secondFunding = await fundingOf(second.id);

  const base = {
    milestoneFundingId: secondFunding.id,
    clientId: "owner",
    provider: "SIMULATED",
    amount: "100.00",
    currency: "INR",
    status: "CREATED",
  };

  // Reusing the order, the provider payment or the webhook event is refused,
  // whichever record it is attached to.
  await assert.rejects(db.paymentTransaction.create({ data: { ...base, providerOrderId: firstOrder } }));
  await assert.rejects(
    db.paymentTransaction.create({ data: { ...base, providerPaymentId: payment.providerPaymentId } })
  );
  await assert.rejects(
    db.paymentTransaction.create({ data: { ...base, rawWebhookEventId: payment.rawWebhookEventId } })
  );

  // A milestone keeps exactly one funding record for its lifetime.
  await assert.rejects(
    db.milestoneFunding.create({
      data: {
        milestoneId: first.id,
        clientId: "owner",
        freelancerId: "worker",
        amount: "100.00",
        platformFee: "10.00",
        freelancerReceivable: "90.00",
        status: "UNFUNDED",
      },
    })
  );

  // The spare milestone is untouched and still holds its own open attempt.
  const spare = await fundingOf(second.id);
  assert.equal(spare.status, "PAYMENT_PENDING");
  assert.equal(spare.payments.length, 1);
  assert.equal(spare.payments[0].providerOrderId, secondOrder);
  assert.equal((await fundingOf(first.id)).payments.length, 1);
});

test("a payment attempt must belong to its own funding and milestone", async () => {
  const project = await assignment();
  const created = await stage(project, "100.00", "Ownership stage");
  await startOrder(project, created.id);
  const funding = await fundingOf(created.id);

  const insertPayment = (id, values) =>
    db.$executeRawUnsafe(
      'INSERT INTO "payment_transactions" ("id","milestoneFundingId","clientId","provider","providerOrderId","amount","currency","status","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),now())',
      id,
      values.milestoneFundingId ?? funding.id,
      values.clientId ?? "owner",
      "SIMULATED",
      values.providerOrderId ?? rawId("order_raw"),
      values.amount ?? "100.00",
      values.currency ?? "INR",
      values.status ?? "CREATED"
    );

  // A different client, a different amount and an unknown funding record are all
  // refused before the row can exist.
  await assert.rejects(insertPayment(rawId("pay_raw"), { clientId: "other" }));
  await assert.rejects(insertPayment(rawId("pay_raw"), { amount: "1.00" }));
  await assert.rejects(insertPayment(rawId("pay_raw"), { milestoneFundingId: "missing_funding" }));

  const insertFunding = (values) =>
    db.$executeRawUnsafe(
      'INSERT INTO "milestone_fundings" ("id","milestoneId","clientId","freelancerId","amount","platformFee","freelancerReceivable","status","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),now())',
      rawId("fund_raw"),
      values.milestoneId ?? created.id,
      values.clientId ?? "owner",
      values.freelancerId ?? "worker",
      values.amount ?? "100.00",
      values.platformFee ?? "10.00",
      values.freelancerReceivable ?? "90.00",
      "UNFUNDED"
    );

  // An unknown milestone, a wrong amount and wrong parties cannot be funded.
  await assert.rejects(insertFunding({ milestoneId: "missing_milestone" }));
  await assert.rejects(insertFunding({ amount: "1.00" }));
  await assert.rejects(insertFunding({ clientId: "other" }));
  await assert.rejects(insertFunding({ freelancerId: "other" }));

  // Nothing partial survived any refusal.
  assert.equal((await fundingOf(created.id)).payments.length, 1);
  assert.equal(await db.milestoneFunding.count({ where: { milestoneId: created.id } }), 1);
});

test("attempts without a provider order never collide", async () => {
  const project = await assignment();
  const first = await stage(project, "60.00", "Orderless attempt one");
  const second = await stage(project, "40.00", "Orderless attempt two");

  // Historical rows from the retired direct-funding path have no provider order and
  // no provider payment. The partial unique indexes must still allow both to exist.
  const orderless = async (milestone) => {
    const funding = await db.milestoneFunding.create({
      data: {
        milestoneId: milestone.id,
        clientId: "owner",
        freelancerId: "worker",
        amount: milestone.amount,
        platformFee: "0.00",
        freelancerReceivable: milestone.amount,
        status: "PAYMENT_PENDING",
      },
    });
    const payment = await db.paymentTransaction.create({
      data: {
        milestoneFundingId: funding.id,
        clientId: "owner",
        provider: "SIMULATED",
        amount: milestone.amount,
        currency: "INR",
        status: "CREATED",
      },
    });
    return { funding, payment };
  };

  const firstAttempt = await orderless(first);
  const secondAttempt = await orderless(second);

  const firstFunding = await fundingOf(first.id);
  const secondFunding = await fundingOf(second.id);
  assert.equal(firstFunding.payments.length, 1);
  assert.equal(secondFunding.payments.length, 1);
  assert.equal(firstFunding.payments[0].providerOrderId, null);
  assert.equal(secondFunding.payments[0].providerOrderId, null);
  assert.equal(
    await db.paymentTransaction.count({
      where: { providerOrderId: null, funding: { milestoneId: { in: [first.id, second.id] } } },
    }),
    2
  );

  // Once an order is recorded it is unique even for these attempt rows.
  const sharedOrder = rawId("order_shared");
  await db.paymentTransaction.update({
    where: { id: firstAttempt.payment.id },
    data: { providerOrderId: sharedOrder },
  });
  await assert.rejects(
    db.paymentTransaction.update({
      where: { id: secondAttempt.payment.id },
      data: { providerOrderId: sharedOrder },
    })
  );
  assert.equal((await fundingOf(second.id)).payments[0].providerOrderId, null);
});

test("concurrent verification and webhook deliveries settle only once", async () => {
  const project = await assignment();
  const created = await stage(project, "180.00", "Concurrent stage");
  const orderId = await startOrder(project, created.id);
  const receipt = mint(orderId, "180.00");
  const signed = signedEvent({ orderId, paymentId: receipt.paymentId, amount: "180.00" });

  const [verified, webhook] = await Promise.all([
    verify(project, created.id, receipt),
    postWebhook(signed.rawBody, signed.headers),
  ]);
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.equal(webhook.status, 200, JSON.stringify(webhook.body));

  // Exactly one path performed the settlement; the other replayed it.
  assert.deepEqual(
    [verified.body.code, webhook.body.code].sort(),
    ["PAYMENT_ALREADY_VERIFIED", "PAYMENT_VERIFIED"]
  );
  assert.equal([verified.body.replayed, webhook.body.replayed].filter(Boolean).length, 1);

  const funding = await fundingOf(created.id);
  assert.equal(funding.status, "FUNDED_LOCKED");
  assert.equal(funding.payments.length, 1);
  assert.equal(funding.payments[0].status, "VERIFIED");
  assert.equal(funding.payments[0].providerPaymentId, receipt.paymentId);
  assert.equal(await paymentCount(project.id), 1);
  assert.equal((await milestoneOf(created.id)).status, "IN_PROGRESS");
});

test("a failed settlement leaves no partial financial record and can be retried", async () => {
  const project = await assignment();
  const created = await stage(project, "300.00", "Rollback stage");
  const orderId = await startOrder(project, created.id);
  const receipt = mint(orderId, "300.00");

  await db.$executeRawUnsafe(
    "CREATE FUNCTION integrity_fail_funding() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced integrity failure'; END $$;"
  );
  await db.$executeRawUnsafe(
    "CREATE TRIGGER integrity_fail_funding BEFORE UPDATE ON milestone_fundings FOR EACH ROW WHEN (OLD.\"milestoneId\" = '" +
      created.id +
      "') EXECUTE FUNCTION integrity_fail_funding();"
  );
  try {
    const failed = await verify(project, created.id, receipt);
    assert.equal(failed.status, 500, JSON.stringify(failed.body));
    assert.equal(failed.body.success, false);
  } finally {
    await db.$executeRawUnsafe("DROP TRIGGER IF EXISTS integrity_fail_funding ON milestone_fundings;");
    await db.$executeRawUnsafe("DROP FUNCTION IF EXISTS integrity_fail_funding();");
  }

  // The payment, the escrow row and the milestone all rolled back together.
  let funding = await fundingOf(created.id);
  assert.equal(funding.status, "PAYMENT_PENDING");
  assert.equal(funding.fundedAt, null);
  assert.equal(funding.payments.length, 1);
  assert.equal(funding.payments[0].status, "CREATED");
  assert.equal(funding.payments[0].providerPaymentId, null);
  assert.equal(funding.payments[0].verifiedAt, null);
  assert.equal((await milestoneOf(created.id)).status, "PENDING");

  // The same attempt settles once the failure is gone.
  const retried = await verify(project, created.id, receipt);
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  funding = await fundingOf(created.id);
  assert.equal(funding.status, "FUNDED_LOCKED");
  assert.equal(funding.payments.length, 1);
  assert.equal(funding.payments[0].status, "VERIFIED");
  assert.equal(await paymentCount(project.id), 1);
});

test("monetary consistency is enforced by the database", async () => {
  const project = await assignment();
  const created = await stage(project, "100.00", "Monetary stage");

  const insertFunding = (values) =>
    db.$executeRawUnsafe(
      'INSERT INTO "milestone_fundings" ("id","milestoneId","clientId","freelancerId","amount","platformFee","freelancerReceivable","status","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),now())',
      values.id ?? rawId("fund_money"),
      created.id,
      "owner",
      "worker",
      values.amount ?? "100.00",
      values.platformFee ?? "10.00",
      values.freelancerReceivable ?? "90.00",
      values.status ?? "UNFUNDED"
    );

  // Fee plus receivable must reconstruct the charge, and no component is negative.
  await assert.rejects(insertFunding({ platformFee: "25.00", freelancerReceivable: "70.00" }));
  await assert.rejects(insertFunding({ platformFee: "-1.00", freelancerReceivable: "101.00" }));
  await assert.rejects(insertFunding({ platformFee: "0.00", freelancerReceivable: "99.00" }));

  // The legitimate attempt is what the payment checks below attach to.
  await startOrder(project, created.id);
  const funding = await fundingOf(created.id);
  assert.equal(funding.status, "PAYMENT_PENDING");

  const insertPayment = (values) =>
    db.$executeRawUnsafe(
      'INSERT INTO "payment_transactions" ("id","milestoneFundingId","clientId","provider","providerOrderId","amount","currency","status","providerPaymentId","verifiedAt","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now(),now())',
      rawId("pay_money"),
      funding.id,
      "owner",
      "SIMULATED",
      values.providerOrderId ?? rawId("order_money"),
      "100.00",
      values.currency ?? "INR",
      values.status ?? "CREATED",
      values.providerPaymentId ?? null,
      values.verifiedAt ?? null
    );

  // A malformed currency and a "verified" claim without its provider payment are
  // both refused.
  await assert.rejects(insertPayment({ currency: "inr" }));
  await assert.rejects(insertPayment({ status: "VERIFIED" }));
  await assert.rejects(insertPayment({ status: "VERIFIED", verifiedAt: new Date() }));

  // No invalid row was persisted and the real attempt is unchanged.
  assert.equal(await db.milestoneFunding.count({ where: { milestoneId: created.id } }), 1);
  assert.equal((await fundingOf(created.id)).payments.length, 1);
});

test("a verified payment cannot commit without funded escrow", async () => {
  const project = await assignment();
  const verifiedOnly = await stage(project, "100.00", "Verified without escrow");
  const lockedOnly = await stage(project, "100.00", "Escrow without payment");

  // A verified payment whose funding row is still pending is refused at COMMIT,
  // after both statements of the writer would otherwise have succeeded.
  await assert.rejects(
    db.$transaction(async (tx) => {
      const funding = await tx.milestoneFunding.create({
        data: {
          milestoneId: verifiedOnly.id,
          clientId: "owner",
          freelancerId: "worker",
          amount: "100.00",
          platformFee: "0.00",
          freelancerReceivable: "100.00",
          status: "PAYMENT_PENDING",
        },
      });
      const payment = await tx.paymentTransaction.create({
        data: {
          milestoneFundingId: funding.id,
          clientId: "owner",
          provider: "SIMULATED",
          providerOrderId: rawId("order_commit"),
          amount: "100.00",
          currency: "INR",
          status: "CREATED",
        },
      });
      await tx.paymentTransaction.update({
        where: { id: payment.id },
        data: { status: "VERIFIED", providerPaymentId: rawId("pay_commit"), verifiedAt: new Date() },
      });
    })
  );

  // A locked escrow row with a provider attempt but no verified payment is refused
  // for the same reason.
  await assert.rejects(
    db.$transaction(async (tx) => {
      const funding = await tx.milestoneFunding.create({
        data: {
          milestoneId: lockedOnly.id,
          clientId: "owner",
          freelancerId: "worker",
          amount: "100.00",
          platformFee: "10.00",
          freelancerReceivable: "90.00",
          status: "FUNDED_LOCKED",
          fundedAt: new Date(),
        },
      });
      await tx.paymentTransaction.create({
        data: {
          milestoneFundingId: funding.id,
          clientId: "owner",
          provider: "SIMULATED",
          providerOrderId: rawId("order_locked"),
          amount: "100.00",
          currency: "INR",
          status: "CREATED",
        },
      });
    })
  );

  // Neither partial chain was stored and both milestones are still fundable.
  assert.equal(await fundingOf(verifiedOnly.id), null);
  assert.equal(await fundingOf(lockedOnly.id), null);
  assert.equal((await milestoneOf(verifiedOnly.id)).status, "PENDING");
  assert.equal((await milestoneOf(lockedOnly.id)).status, "PENDING");
});

test("the integrity migration is additive and applied to every database", async () => {
  const sql = (await readFile(
    path.join(import.meta.dirname, "..", "prisma", "migrations", "20261201000000_s4_funding_integrity", "migration.sql"),
    "utf8"
  )).replace(/\r\n/g, "\n");

  // Forward-only additions: unique identifiers, monetary checks, association
  // triggers and deferred chain checks.
  for (const index of [
    "payment_transactions_providerOrderId_key",
    "payment_transactions_providerPaymentId_key",
    "payment_transactions_rawWebhookEventId_key",
  ]) {
    assert.match(sql, new RegExp('CREATE UNIQUE INDEX "' + index + '"'));
  }
  assert.match(sql, /WHERE "providerOrderId" IS NOT NULL;/);
  assert.match(sql, /milestone_fundings_amounts_balance/);
  assert.match(sql, /payment_transactions_verified_complete/);
  assert.match(sql, /CREATE CONSTRAINT TRIGGER payment_chain_consistent[\s\S]*DEFERRABLE INITIALLY DEFERRED/);
  assert.match(sql, /CREATE CONSTRAINT TRIGGER funding_chain_consistent[\s\S]*DEFERRABLE INITIALLY DEFERRED/);

  // The migration never rewrites, deletes or narrows existing financial data.
  assert.doesNotMatch(sql, /\bDROP\s+(TABLE|COLUMN|CONSTRAINT)\b/i);
  assert.doesNotMatch(sql, /\bDELETE\s+FROM\b/i);
  assert.doesNotMatch(sql, /\bTRUNCATE\b/i);
  assert.doesNotMatch(sql, /\bALTER\s+COLUMN\b/i);
  assert.doesNotMatch(sql, /\bUPDATE\s+"[a-z_]+"\s+SET\b/i);
  const alters = sql.match(/ALTER TABLE[^;]+;/g) ?? [];
  assert.ok(alters.length >= 4);
  for (const statement of alters) {
    assert.match(statement, /ALTER TABLE "[a-z_]+" ADD CONSTRAINT/, "unexpected alteration: " + statement);
    assert.match(statement, /NOT VALID/, "existing rows must not be scanned: " + statement);
  }

  // Every check, index and trigger the migration defines exists in the live schema
  // built from the migration history, so the rules cannot drift from the code.
  const indexes = await db.$queryRawUnsafe(
    "SELECT indexname FROM pg_indexes WHERE tablename = 'payment_transactions'"
  );
  const names = indexes.map((row) => row.indexname);
  assert.ok(names.includes("payment_transactions_providerOrderId_key"));
  assert.ok(names.includes("payment_transactions_providerPaymentId_key"));
  assert.ok(names.includes("payment_transactions_rawWebhookEventId_key"));

  const checks = await db.$queryRawUnsafe(
    "SELECT conname FROM pg_constraint WHERE conname IN ('milestone_fundings_amounts_balance','payment_transactions_amount_positive','payment_transactions_currency_shape','payment_transactions_verified_complete')"
  );
  assert.equal(checks.length, 4);

  const triggers = await db.$queryRawUnsafe(
    "SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgname IN ('check_payment_matches_funding','check_funding_matches_milestone','payment_chain_consistent','funding_chain_consistent')"
  );
  assert.equal(triggers.length, 4);
});

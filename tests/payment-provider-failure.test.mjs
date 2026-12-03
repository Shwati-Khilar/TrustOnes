import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import http from "node:http";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { PrismaPg } from "@prisma/adapter-pg";
import prismaPackage from "@prisma/client";
import { SessionClient, startFixture } from "./auth-fixture.mjs";

// Exercises the real order driver against a local mock, so provider rejection,
// server errors and timeouts are reproducible without any real provider or key.
let fx, db, owner, worker, server, secret;
let mode = "ok";
let requests = [];
// A real provider mints a new order id per order; the fake must too, because the
// database only lets one attempt record any given provider order.
let orderSequence = 0;
const password = randomBytes(24).toString("hex");
const day = (offset) => new Date(Date.now() + 86400000 * offset).toISOString();
const data = {
  title: "Provider failure project",
  description: "Sandbox provider outcomes",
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

async function pay(session, projectId, milestoneId, options = {}) {
  const response = await session.request(
    "/api/projects/" + projectId + "/milestones/" + milestoneId + "/payment",
    { method: "POST", headers: options.headers || {} }
  );
  return { status: response.status, text: await response.text() };
}

async function assignment() {
  const project = (await post(owner, "projects", data, 201)).project;
  await post(owner, "projects/" + project.id + "/publish", { visibility: "PUBLIC" });
  const invitation = (await post(owner, "projects/" + project.id + "/invitations", { ...terms, freelancerId: "worker" }, 201)).data;
  await patch(worker, "negotiations/" + invitation.id, { action: "ACCEPT", version: 1 });
  return (await request(owner, "projects/" + project.id)).project;
}

async function stageFor(project, amount = "4.35") {
  return (await request(owner, milestonePath(project), "POST", {
    title: "Mock order stage",
    amount,
    dueDate: day(6),
  }, 201)).milestone;
}

function reset(nextMode) {
  mode = nextMode;
  requests = [];
}

before(async () => {
  secret = randomBytes(18).toString("hex");
  server = http.createServer((req, res) => {
    let body = "";
    req.on("error", () => {});
    res.on("error", () => {});
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      let parsed = null;
      try {
        parsed = body ? JSON.parse(body) : null;
      } catch {
        parsed = null;
      }
      requests.push({ url: req.url, headers: req.headers, body: parsed });

      const send = (status, payload) => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };

      if (mode === "hang") {
        setTimeout(() => send(200, { id: "order_mock_late" }), 3000);
        return;
      }
      if (mode === "reject") {
        send(400, { error: { description: "bad request" } });
        return;
      }
      if (mode === "error") {
        send(500, {});
        return;
      }
      send(200, { id: "order_mock_ok_" + ++orderSequence });
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;

  fx = await startFixture({
    env: {
      PAYMENT_PROVIDER: "razorpay",
      RAZORPAY_KEY_ID: "rzp_test_fixture",
      RAZORPAY_KEY_SECRET: secret,
      RAZORPAY_MODE: "test",
      PAYMENT_PROVIDER_URL: "http://127.0.0.1:" + port + "/orders",
      PAYMENT_PROVIDER_TIMEOUT_MS: "400",
    },
  });
  db = new prismaPackage.PrismaClient({ adapter: new PrismaPg({ connectionString: fx.databaseUrl }) });
  [owner] = await Promise.all([account("owner", "CLIENT")]);
  worker = await account("worker", "FREELANCER");
});

after(async () => {
  await db?.$disconnect();
  await fx?.stop();
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
});

test("a successful sandbox order is recorded against the attempt only", async () => {
  reset("ok");
  const project = await assignment();
  const stage = await stageFor(project);

  const result = await pay(owner, project.id, stage.id);
  assert.equal(result.status, 201);
  const body = JSON.parse(result.text);

  assert.match(body.checkout.orderId, /^order_mock_ok_/);
  assert.equal(body.checkout.provider, "RAZORPAY_TEST");
  assert.equal(body.checkout.keyId, "rzp_test_fixture");
  assert.equal(body.checkout.amount, "4.35");
  assert.equal(body.checkout.currency, "INR");
  assert.equal(body.milestone.status, "PENDING");
  assert.ok(!result.text.includes(secret), "the provider secret must never be returned");

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/orders");
  assert.match(requests[0].headers.authorization, /^Basic /);
  assert.deepEqual(
    { amount: requests[0].body.amount, currency: requests[0].body.currency, milestone: requests[0].body.notes.milestoneId },
    { amount: 435, currency: "INR", milestone: stage.id }
  );
  assert.ok(requests[0].body.receipt.length > 10);

  const funding = await db.milestoneFunding.findUniqueOrThrow({
    where: { milestoneId: stage.id },
    include: { payments: true },
  });
  assert.equal(funding.status, "PAYMENT_PENDING");
  assert.equal(funding.payments.length, 1);
  assert.equal(funding.payments[0].provider, "RAZORPAY_TEST");
  assert.equal(funding.payments[0].status, "CREATED");
  assert.equal(funding.payments[0].providerOrderId, body.checkout.orderId);
  assert.equal((await db.milestone.findUniqueOrThrow({ where: { id: stage.id } })).status, "PENDING");
});

test("a definite provider rejection closes the attempt and allows a fresh one", async () => {
  reset("reject");
  const project = await assignment();
  const stage = await stageFor(project);

  const rejected = await pay(owner, project.id, stage.id);
  assert.equal(rejected.status, 502);
  const body = JSON.parse(rejected.text);
  assert.equal(body.code, "PAYMENT_PROVIDER_REJECTED");
  assert.equal(body.retryable, true);
  assert.ok(!rejected.text.includes(secret));

  let funding = await db.milestoneFunding.findUniqueOrThrow({
    where: { milestoneId: stage.id },
    include: { payments: true },
  });
  assert.equal(funding.status, "PAYMENT_PENDING");
  assert.equal(funding.payments.length, 1);
  assert.equal(funding.payments[0].status, "FAILED");
  assert.equal(funding.payments[0].providerOrderId, null);
  assert.equal((await db.milestone.findUniqueOrThrow({ where: { id: stage.id } })).status, "PENDING");

  // A rejected order released the milestone, so a retry starts a new attempt.
  reset("ok");
  const retried = await pay(owner, project.id, stage.id);
  assert.equal(retried.status, 201);

  funding = await db.milestoneFunding.findUniqueOrThrow({
    where: { milestoneId: stage.id },
    include: { payments: { orderBy: { createdAt: "asc" } } },
  });
  assert.equal(funding.payments.length, 2);
  assert.deepEqual(funding.payments.map((row) => row.status), ["FAILED", "CREATED"]);
  assert.equal(funding.status, "PAYMENT_PENDING");
  assert.equal((await db.milestone.findUniqueOrThrow({ where: { id: stage.id } })).status, "PENDING");
});

test("an uncertain provider outcome is held instead of retried blindly", async () => {
  reset("error");
  const project = await assignment();
  const stage = await stageFor(project);

  const unknown = await pay(owner, project.id, stage.id);
  assert.equal(unknown.status, 503);
  const body = JSON.parse(unknown.text);
  assert.equal(body.code, "PAYMENT_STATUS_UNKNOWN");
  assert.equal(body.requiresReconciliation, true);
  assert.ok(!unknown.text.includes(secret));

  const funding = await db.milestoneFunding.findUniqueOrThrow({
    where: { milestoneId: stage.id },
    include: { payments: true },
  });
  assert.equal(funding.status, "PAYMENT_PENDING");
  assert.equal(funding.payments[0].status, "CREATED");
  assert.equal(funding.payments[0].providerOrderId, null);

  const attempts = requests.length;
  reset("ok");
  const retry = await pay(owner, project.id, stage.id);
  assert.equal(retry.status, 409);
  assert.equal(JSON.parse(retry.text).code, "PAYMENT_RECONCILIATION_REQUIRED");
  // The uncertain attempt is never replaced by a second provider order.
  assert.equal(requests.length, 0);
  assert.equal(attempts, 1);
  assert.equal(await db.paymentTransaction.count({ where: { funding: { milestoneId: stage.id } } }), 1);
});

test("a provider timeout leaves the attempt unresolved and blocks a duplicate order", async () => {
  reset("hang");
  const project = await assignment();
  const stage = await stageFor(project);

  const timedOut = await pay(owner, project.id, stage.id);
  assert.equal(timedOut.status, 503);
  const body = JSON.parse(timedOut.text);
  assert.equal(body.code, "PAYMENT_STATUS_UNKNOWN");
  assert.equal(body.requiresReconciliation, true);

  const funding = await db.milestoneFunding.findUniqueOrThrow({
    where: { milestoneId: stage.id },
    include: { payments: true },
  });
  assert.equal(funding.payments.length, 1);
  assert.equal(funding.payments[0].status, "CREATED");
  assert.equal(funding.payments[0].providerOrderId, null);
  assert.equal((await db.milestone.findUniqueOrThrow({ where: { id: stage.id } })).status, "PENDING");

  reset("ok");
  const retry = await pay(owner, project.id, stage.id);
  assert.equal(retry.status, 409);
  assert.equal(JSON.parse(retry.text).code, "PAYMENT_RECONCILIATION_REQUIRED");
  assert.equal(requests.length, 0);
  assert.equal(await db.milestoneFunding.count({ where: { milestoneId: stage.id } }), 1);
});

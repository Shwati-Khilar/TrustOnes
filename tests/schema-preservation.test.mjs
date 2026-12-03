import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

const root = path.join(import.meta.dirname, "..");
const migrations = path.join(root, "prisma", "migrations");

// Applied migrations are append-only. Adding a new directory is fine; editing one of
// these files silently would change what a fresh database is built from.
const APPLIED = {
  "20260509051128_init_user_model": "ffc641447f7b85a3503667102305812f022caf118c8738a1909104005a709dc6",
  "20260511202727_add_google_auth_fields": "9432e126f68f9865507a97056409b944701e7d9bee3de8189346807d1611708a",
  "20260512101951_add_email_verification": "dd406734a47632bab856f339129149af0296d086d09fb29c1b23395d5fa2a2d4",
  "20260514091941_add_reset_password": "36c31a29f2a25555ae554564c47f399205bd84d87ccf7219006264b01f0a4651",
  "20260514183531_make_role_optional": "454428e051d573e2db66615431870ff7a136f258aa626e6e2f76d67f1dc5f560",
  "20260704200931_add_project_model": "2f61a3ddb6ff7b7fd4585f0f7ffeb3f16d01efcdbcc101ec1dcbed543b6199aa",
  "20260705205308_add_proposal_model": "8874a9204501b1c239db1692ca558a6e6ff79133d93b35d2e922a41d44c5637b",
  "20260709193429_add_milestones": "348a5ae222f599db591b1d9fabe618a8010db8e66efe7737b1a50e944b939a4e",
  "20260728164535_add_freelancer_profile": "2c640eaefb91dd44a12418a45f9907a01f7ad2feed172a12a4b8a426993929d2",
  "20260806052849_add_reviews": "bfe065594deed159b2dd2712013236ee0d285c1e955b07df36de1b60c69eb7c7",
  "20261122000000_marketplace": "3ff3a8d7b853e5d1f0832ef7d2bf9455fc1595f26935704a1c2b7807c00e3ee5",
  "20261123000000_collaboration_attachments": "466d6e4973795a48cd381cbe3b944d7c1ce5cebe41f247d690b2a786d253ad88",
  // Proposed S3.1 migration. Pinned so the reviewed SQL cannot change before it is applied.
  "20261125000000_s3_milestone_plans": "0364424fae76419682ba20af9a1e790e83aa88d51c2d5b830559d8e0a044cc9e",
  // S4.5 additive funding integrity migration.
  "20261201000000_s4_funding_integrity": "1af91642e87a3d51dcf5a5c98a0f81b2859ef93c0070284b5a9ddc446fce03f6",
};

async function migrationSql(name) {
  return (await readFile(path.join(migrations, name, "migration.sql"), "utf8")).replace(/\r\n/g, "\n");
}

test("every applied migration is present and unchanged", async () => {
  const present = (await readdir(migrations, { withFileTypes: true }))
    .filter(entry => entry.isDirectory()).map(entry => entry.name);
  for (const [name, digest] of Object.entries(APPLIED)) {
    assert.ok(present.includes(name), "applied migration is missing: " + name);
    const normalized = (await migrationSql(name));
    assert.equal(createHash("sha256").update(normalized).digest("hex"), digest, "applied migration was edited: " + name);
  }
});

test("migration history contains no destructive table or column removal", async () => {
  for (const name of Object.keys(APPLIED)) {
    const sql = await migrationSql(name);
    assert.doesNotMatch(sql, /\bDROP\s+(TABLE|COLUMN)\b/i, name + " removes a table or column");
  }
});

test("S2 partial unique indexes and immutability triggers are intact", async () => {
  const marketplace = await migrationSql("20261122000000_marketplace");
  assert.match(marketplace, /CREATE UNIQUE INDEX proposals_one_pending_pair ON proposals\("projectId","freelancerId"\) WHERE status='PENDING';/);
  assert.match(marketplace, /CREATE UNIQUE INDEX proposals_one_application ON proposals\("projectId","freelancerId"\) WHERE kind='PROPOSAL';/);
  assert.match(marketplace, /CREATE UNIQUE INDEX "projects_acceptedOfferId_key" ON projects\("acceptedOfferId"\);/);
  assert.match(marketplace, /CREATE TRIGGER immutable_offer BEFORE UPDATE OR DELETE ON offer_revisions/);
  assert.match(marketplace, /UNIQUE \("negotiationId",version\)/);

  const attachments = await migrationSql("20261123000000_collaboration_attachments");
  assert.match(attachments, /CREATE TRIGGER evidence_parent BEFORE INSERT ON collaboration_attachments/);
  assert.match(attachments, /CREATE TRIGGER preserve_evidence BEFORE UPDATE OR DELETE ON collaboration_attachments/);
  assert.match(attachments, /CREATE TRIGGER preserve_file_bytes BEFORE UPDATE OR DELETE ON private_file_objects/);
  assert.match(attachments, /CHECK \(\("revisionId" IS NOT NULL\) = \(audience='PARTICIPANTS'\)\)/);
});

test("one funding row per milestone is still enforced", async () => {
  const funding = await migrationSql("20260806052849_add_reviews");
  assert.match(funding, /CREATE UNIQUE INDEX "milestone_fundings_milestoneId_key" ON "milestone_fundings"\("milestoneId"\);/);
  assert.match(funding, /"amount" DECIMAL\(12,2\) NOT NULL/);
});

test("S3 milestone plan foundation is additive and protected", async () => {
  const s3 = await migrationSql("20261125000000_s3_milestone_plans");

  // Versioned plan, ordered items and append-only event history are new tables only.
  assert.match(s3, /CREATE TABLE "milestone_plan_versions"/);
  assert.match(s3, /CREATE TABLE "milestone_plan_items"/);
  assert.match(s3, /CREATE TABLE "milestone_plan_events"/);
  assert.match(s3, /CREATE UNIQUE INDEX "milestone_plan_versions_projectId_version_key"/);
  assert.match(s3, /CREATE UNIQUE INDEX "milestone_plan_items_versionId_position_key"/);

  // One in-progress version per project, with unlimited acknowledged history.
  assert.match(s3, /CREATE UNIQUE INDEX "milestone_plan_versions_one_open_key" ON "milestone_plan_versions"\("projectId"\)\s+WHERE "status" IN \('DRAFT', 'AWAITING_ACKNOWLEDGEMENT', 'CHANGES_REQUESTED'\);/);

  // Legacy milestones stay valid: the only change to an existing table is one nullable column.
  assert.match(s3, /ALTER TABLE "milestones" ADD COLUMN "planItemId" TEXT;/);
  assert.doesNotMatch(s3, /ALTER TABLE "milestones" ADD COLUMN "planItemId" TEXT NOT NULL/);
  assert.doesNotMatch(s3, /\bUPDATE\s+"?(milestones|milestone_fundings|payment_transactions)"?\s+SET\b/i);

  // No existing object is dropped or weakened.
  assert.doesNotMatch(s3, /\bDROP\s+(TABLE|COLUMN|CONSTRAINT|INDEX|TRIGGER|FUNCTION)\b/i);
  assert.doesNotMatch(s3, /ALTER TABLE "(milestones|milestone_fundings|payment_transactions|milestone_submissions|collaboration_attachments)" DROP/i);

  // Protection triggers exist and stay narrow (row-level, no statement-wide blanket).
  for (const trigger of ["guard_plan_version", "guard_plan_item", "immutable_plan_event", "guard_milestone_write", "guard_milestone_funding", "guard_payment_transaction"]) {
    assert.match(s3, new RegExp("CREATE TRIGGER " + trigger + " BEFORE (UPDATE OR DELETE|INSERT OR UPDATE OR DELETE) ON"), trigger + " is missing");
  }

  // The plan never duplicates the accepted commercial terms; it only references the revision.
  assert.match(s3, /ADD CONSTRAINT "milestone_plan_versions_acceptedOfferId_fkey" FOREIGN KEY \("acceptedOfferId"\) REFERENCES "offer_revisions"\("id"\) ON DELETE RESTRICT ON UPDATE NO ACTION;/);
  assert.doesNotMatch(s3, /CREATE TABLE "milestone_plan_versions"[\s\S]*?"currency"[\s\S]*?CONSTRAINT/);
});

test("milestone plan versions are never physically deleted", async () => {
  const s3 = await migrationSql("20261125000000_s3_milestone_plans");

  const versionGuard = s3.slice(
    s3.indexOf("CREATE FUNCTION guard_milestone_plan_version"),
    s3.indexOf("CREATE TRIGGER guard_plan_version"));
  assert.ok(versionGuard.length > 0, "plan version guard is missing");

  const deleteBranchStart = versionGuard.indexOf("IF TG_OP = 'DELETE' THEN");
  assert.ok(deleteBranchStart > -1, "plan version guard has no DELETE branch");
  const deleteBranch = versionGuard.slice(deleteBranchStart, versionGuard.indexOf("END IF;", deleteBranchStart));

  // DELETE is refused for every row, not only for versions past DRAFT.
  assert.match(deleteBranch, /RAISE EXCEPTION 'Milestone plan versions are retained/);
  assert.doesNotMatch(deleteBranch, /OLD\.status/, "DELETE must be rejected regardless of plan status");
  assert.doesNotMatch(s3, /can be deleted/i);
  assert.doesNotMatch(s3, /IF OLD\.status <> 'DRAFT' THEN\s+RAISE EXCEPTION/);

  // An abandoned draft is retired by status change, so DRAFT keeps WITHDRAWN.
  assert.match(s3, /\(OLD\.status = 'DRAFT' AND NEW\.status IN \('AWAITING_ACKNOWLEDGEMENT', 'WITHDRAWN'\)\)/);

  // A draft can never be superseded: one open version per project means no newer version exists.
  assert.doesNotMatch(s3, /OLD\.status = 'DRAFT' AND NEW\.status IN \([^)]*SUPERSEDED/);
  assert.match(s3, /CREATE UNIQUE INDEX "milestone_plan_versions_one_open_key" ON "milestone_plan_versions"\("projectId"\)\s+WHERE "status" IN \('DRAFT', 'AWAITING_ACKNOWLEDGEMENT', 'CHANGES_REQUESTED'\);/);

  // Event history stays append-only and RESTRICTed, so a retained version keeps every event.
  assert.match(s3, /CREATE TRIGGER immutable_plan_event BEFORE UPDATE OR DELETE ON "milestone_plan_events"/);
  assert.match(s3, /CREATE FUNCTION keep_milestone_plan_event\(\) RETURNS trigger LANGUAGE plpgsql AS \$\$\nBEGIN\n  RAISE EXCEPTION 'Milestone plan events are append-only';\nEND \$\$;/);
  assert.match(s3, /ADD CONSTRAINT "milestone_plan_events_versionId_fkey" FOREIGN KEY \("versionId"\) REFERENCES "milestone_plan_versions"\("id"\) ON DELETE RESTRICT ON UPDATE NO ACTION;/);
  assert.doesNotMatch(s3, /milestone_plan_events_versionId_fkey[^\n]*ON DELETE CASCADE/);
});

test("project row locking has a single shared implementation", async () => {
  const lock = await readFile(path.join(root, "src", "lib", "project-lock.js"), "utf8");
  assert.match(lock, /FOR UPDATE/);
  const service = await readFile(path.join(root, "src", "services", "marketplace.service.js"), "utf8");
  assert.match(service, /import \{ lockProject \} from "@\/lib\/project-lock";/);
  assert.doesNotMatch(service, /function lockProject/);
});

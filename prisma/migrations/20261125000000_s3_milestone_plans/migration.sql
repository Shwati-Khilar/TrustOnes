-- S3.1: versioned milestone plan foundation.
--
-- Additive only. No existing table, column, constraint, index, trigger or migration row is
-- dropped or rewritten. `milestones` gains one nullable column, so every legacy milestone
-- remains valid with "planItemId" IS NULL and needs no backfill.

-- CreateEnum
CREATE TYPE "MilestonePlanStatus" AS ENUM ('DRAFT', 'AWAITING_ACKNOWLEDGEMENT', 'CHANGES_REQUESTED', 'ACKNOWLEDGED', 'SUPERSEDED', 'WITHDRAWN');

-- CreateEnum
CREATE TYPE "MilestonePlanAction" AS ENUM ('CREATED', 'SUBMITTED', 'ACKNOWLEDGED', 'CHANGES_REQUESTED', 'WITHDRAWN', 'SUPERSEDED');

-- CreateTable
CREATE TABLE "milestone_plan_versions" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "MilestonePlanStatus" NOT NULL DEFAULT 'DRAFT',
    "acceptedOfferId" TEXT,
    "createdById" TEXT NOT NULL,
    "submittedAt" TIMESTAMP(3),
    "acknowledgedById" TEXT,
    "acknowledgedAt" TIMESTAMP(3),
    "changeReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "milestone_plan_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "milestone_plan_items" (
    "id" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "amount" DECIMAL(12,2) NOT NULL,
    "dueDate" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "milestone_plan_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "milestone_plan_events" (
    "id" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "action" "MilestonePlanAction" NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "milestone_plan_events_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "milestones" ADD COLUMN "planItemId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "milestone_plan_versions_projectId_version_key" ON "milestone_plan_versions"("projectId", "version");

-- CreateIndex
CREATE INDEX "milestone_plan_versions_projectId_status_idx" ON "milestone_plan_versions"("projectId", "status");

-- CreateIndex
CREATE INDEX "milestone_plan_versions_acceptedOfferId_idx" ON "milestone_plan_versions"("acceptedOfferId");

-- At most one plan version per project may be in progress. Partial index, so a project keeps
-- unlimited acknowledged, superseded and withdrawn history.
CREATE UNIQUE INDEX "milestone_plan_versions_one_open_key" ON "milestone_plan_versions"("projectId")
  WHERE "status" IN ('DRAFT', 'AWAITING_ACKNOWLEDGEMENT', 'CHANGES_REQUESTED');

-- CreateIndex
CREATE UNIQUE INDEX "milestone_plan_items_versionId_position_key" ON "milestone_plan_items"("versionId", "position");

-- CreateIndex
CREATE INDEX "milestone_plan_items_versionId_idx" ON "milestone_plan_items"("versionId");

-- CreateIndex
CREATE INDEX "milestone_plan_events_versionId_createdAt_idx" ON "milestone_plan_events"("versionId", "createdAt");

-- CreateIndex
CREATE INDEX "milestone_plan_events_actorId_idx" ON "milestone_plan_events"("actorId");

-- CreateIndex
CREATE UNIQUE INDEX "milestones_planItemId_key" ON "milestones"("planItemId");

-- AddForeignKey
ALTER TABLE "milestone_plan_versions" ADD CONSTRAINT "milestone_plan_versions_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "milestone_plan_versions" ADD CONSTRAINT "milestone_plan_versions_acceptedOfferId_fkey" FOREIGN KEY ("acceptedOfferId") REFERENCES "offer_revisions"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "milestone_plan_versions" ADD CONSTRAINT "milestone_plan_versions_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "milestone_plan_versions" ADD CONSTRAINT "milestone_plan_versions_acknowledgedById_fkey" FOREIGN KEY ("acknowledgedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "milestone_plan_items" ADD CONSTRAINT "milestone_plan_items_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "milestone_plan_versions"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "milestone_plan_events" ADD CONSTRAINT "milestone_plan_events_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "milestone_plan_versions"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "milestone_plan_events" ADD CONSTRAINT "milestone_plan_events_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "milestones" ADD CONSTRAINT "milestones_planItemId_fkey" FOREIGN KEY ("planItemId") REFERENCES "milestone_plan_items"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- Value constraints
ALTER TABLE "milestone_plan_versions" ADD CONSTRAINT "milestone_plan_versions_version_positive" CHECK ("version" > 0);
ALTER TABLE "milestone_plan_versions" ADD CONSTRAINT "milestone_plan_versions_acknowledgement_complete" CHECK (
  "status" <> 'ACKNOWLEDGED' OR ("acknowledgedAt" IS NOT NULL AND "acknowledgedById" IS NOT NULL));
ALTER TABLE "milestone_plan_versions" ADD CONSTRAINT "milestone_plan_versions_change_reason_required" CHECK (
  "status" <> 'CHANGES_REQUESTED' OR ("changeReason" IS NOT NULL AND length(btrim("changeReason")) > 0));
ALTER TABLE "milestone_plan_items" ADD CONSTRAINT "milestone_plan_items_position_non_negative" CHECK ("position" >= 0);
ALTER TABLE "milestone_plan_items" ADD CONSTRAINT "milestone_plan_items_amount_positive" CHECK ("amount" > 0);

-- Plan version guard: identity columns never change, status follows the plan lifecycle only,
-- and a version row is never physically deleted. An abandoned draft moves to WITHDRAWN so the
-- version, its items and its event history survive as a complete record of what was proposed.
CREATE FUNCTION guard_milestone_plan_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Milestone plan versions are retained; move an abandoned draft to WITHDRAWN';
  END IF;

  IF OLD."projectId" <> NEW."projectId" OR OLD.version <> NEW.version
     OR OLD."createdById" <> NEW."createdById"
     OR OLD."acceptedOfferId" IS DISTINCT FROM NEW."acceptedOfferId" THEN
    RAISE EXCEPTION 'Milestone plan version identity is immutable';
  END IF;

  -- DRAFT has no SUPERSEDED edge: the partial unique index allows one open version per project,
  -- so a newer version cannot exist to supersede a draft. A draft is replaced by withdrawing it
  -- first, which keeps the original version and its history instead of overwriting it.
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'DRAFT' AND NEW.status IN ('AWAITING_ACKNOWLEDGEMENT', 'WITHDRAWN'))
    OR (OLD.status = 'AWAITING_ACKNOWLEDGEMENT' AND NEW.status IN ('ACKNOWLEDGED', 'CHANGES_REQUESTED', 'WITHDRAWN'))
    OR (OLD.status = 'CHANGES_REQUESTED' AND NEW.status IN ('SUPERSEDED', 'WITHDRAWN'))
    OR (OLD.status = 'ACKNOWLEDGED' AND NEW.status = 'SUPERSEDED')
  ) THEN
    RAISE EXCEPTION 'Milestone plan status cannot move from % to %', OLD.status, NEW.status;
  END IF;

  IF OLD."acknowledgedAt" IS NOT NULL
     AND (NEW."acknowledgedAt" IS DISTINCT FROM OLD."acknowledgedAt"
       OR NEW."acknowledgedById" IS DISTINCT FROM OLD."acknowledgedById") THEN
    RAISE EXCEPTION 'Milestone plan acknowledgement is immutable';
  END IF;

  IF OLD."changeReason" IS NOT NULL AND NEW."changeReason" IS DISTINCT FROM OLD."changeReason" THEN
    RAISE EXCEPTION 'Milestone plan change reason is immutable';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER guard_plan_version BEFORE UPDATE OR DELETE ON "milestone_plan_versions"
  FOR EACH ROW EXECUTE FUNCTION guard_milestone_plan_version();

-- Plan item guard: items belong to a draft version only. Once a version leaves DRAFT it is
-- submitted, so its items become immutable and a revision creates a new version instead.
CREATE FUNCTION guard_milestone_plan_item() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_status "MilestonePlanStatus";
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT status INTO parent_status FROM "milestone_plan_versions" WHERE id = OLD."versionId";
    -- Versions are never deleted, so a missing parent is unreachable; the check stays defensive.
    IF parent_status IS NOT NULL AND parent_status <> 'DRAFT' THEN
      RAISE EXCEPTION 'Only draft milestone plan items can be removed';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT status INTO parent_status FROM "milestone_plan_versions" WHERE id = NEW."versionId";
    IF parent_status IS DISTINCT FROM 'DRAFT' THEN
      RAISE EXCEPTION 'Milestone plan items can only be added to a draft version';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD."versionId" <> NEW."versionId" THEN
    RAISE EXCEPTION 'A milestone plan item cannot move to another version';
  END IF;

  SELECT status INTO parent_status FROM "milestone_plan_versions" WHERE id = OLD."versionId";
  IF parent_status IS DISTINCT FROM 'DRAFT' THEN
    RAISE EXCEPTION 'Milestone plan items are immutable once the version is submitted';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER guard_plan_item BEFORE INSERT OR UPDATE OR DELETE ON "milestone_plan_items"
  FOR EACH ROW EXECUTE FUNCTION guard_milestone_plan_item();

-- Plan events are append-only history.
CREATE FUNCTION keep_milestone_plan_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Milestone plan events are append-only';
END $$;

CREATE TRIGGER immutable_plan_event BEFORE UPDATE OR DELETE ON "milestone_plan_events"
  FOR EACH ROW EXECUTE FUNCTION keep_milestone_plan_event();

-- Milestone guard: the existing cascade from milestones to funding, payments, payouts and
-- submissions could erase financial and delivery evidence through a direct delete. Commercial
-- terms also freeze once work or money exists, so the escrow row cannot drift from its milestone.
CREATE FUNCTION guard_milestone_write() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE has_funding boolean; has_submission boolean;
BEGIN
  SELECT EXISTS (SELECT 1 FROM milestone_fundings WHERE "milestoneId" = OLD.id),
         EXISTS (SELECT 1 FROM milestone_submissions WHERE "milestoneId" = OLD.id)
    INTO has_funding, has_submission;

  IF TG_OP = 'DELETE' THEN
    IF has_funding OR has_submission THEN
      RAISE EXCEPTION 'A milestone with funding or submissions cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.amount IS DISTINCT FROM NEW.amount
     OR OLD."projectId" IS DISTINCT FROM NEW."projectId"
     OR OLD."planItemId" IS DISTINCT FROM NEW."planItemId" THEN
    IF has_funding OR has_submission THEN
      RAISE EXCEPTION 'Milestone amount and parent links are immutable once funding or work exists';
    END IF;
  END IF;

  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'PENDING' AND NEW.status IN ('IN_PROGRESS', 'SUBMITTED'))
    OR (OLD.status = 'IN_PROGRESS' AND NEW.status IN ('SUBMITTED', 'APPROVED', 'REJECTED'))
    OR (OLD.status = 'SUBMITTED' AND NEW.status IN ('IN_PROGRESS', 'APPROVED', 'REJECTED'))
    OR (OLD.status = 'REJECTED' AND NEW.status IN ('IN_PROGRESS', 'SUBMITTED'))
  ) THEN
    RAISE EXCEPTION 'Milestone status cannot move from % to %', OLD.status, NEW.status;
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER guard_milestone_write BEFORE UPDATE OR DELETE ON milestones
  FOR EACH ROW EXECUTE FUNCTION guard_milestone_write();

-- Funding guard: an escrow row with money movement is retained, and its parties and amounts
-- never change. Status follows the funding lifecycle only.
CREATE FUNCTION guard_milestone_funding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'UNFUNDED'
       OR EXISTS (SELECT 1 FROM payment_transactions WHERE "milestoneFundingId" = OLD.id)
       OR EXISTS (SELECT 1 FROM payout_transactions WHERE "milestoneFundingId" = OLD.id)
       OR EXISTS (SELECT 1 FROM refund_transactions WHERE "milestoneFundingId" = OLD.id) THEN
      RAISE EXCEPTION 'A funding record with money movement cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD."milestoneId" IS DISTINCT FROM NEW."milestoneId"
     OR OLD."clientId" IS DISTINCT FROM NEW."clientId"
     OR OLD."freelancerId" IS DISTINCT FROM NEW."freelancerId"
     OR OLD.amount IS DISTINCT FROM NEW.amount
     OR OLD."platformFee" IS DISTINCT FROM NEW."platformFee"
     OR OLD."freelancerReceivable" IS DISTINCT FROM NEW."freelancerReceivable" THEN
    RAISE EXCEPTION 'Funding parties and amounts are immutable';
  END IF;

  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'UNFUNDED' AND NEW.status = 'PAYMENT_PENDING')
    OR (OLD.status = 'PAYMENT_PENDING' AND NEW.status IN ('FUNDED_LOCKED', 'REFUND_PENDING'))
    OR (OLD.status = 'FUNDED_LOCKED' AND NEW.status IN ('UNDER_REVIEW', 'RELEASED', 'REFUND_PENDING', 'DISPUTED'))
    OR (OLD.status = 'UNDER_REVIEW' AND NEW.status IN ('REVISION_REQUESTED', 'RELEASED', 'DISPUTED', 'PARTIALLY_RELEASED'))
    OR (OLD.status = 'REVISION_REQUESTED' AND NEW.status IN ('UNDER_REVIEW', 'DISPUTED', 'REFUND_PENDING'))
    OR (OLD.status = 'DISPUTED' AND NEW.status IN ('RELEASED', 'REFUND_PENDING', 'PARTIALLY_RELEASED'))
    OR (OLD.status = 'PARTIALLY_RELEASED' AND NEW.status IN ('RELEASED', 'REFUND_PENDING'))
    OR (OLD.status = 'REFUND_PENDING' AND NEW.status = 'REFUNDED')
  ) THEN
    RAISE EXCEPTION 'Funding status cannot move from % to %', OLD.status, NEW.status;
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER guard_milestone_funding BEFORE UPDATE OR DELETE ON milestone_fundings
  FOR EACH ROW EXECUTE FUNCTION guard_milestone_funding();

-- Payment guard: transaction history is retained, provider identifiers and amounts freeze once
-- recorded, and the status follows the payment lifecycle only.
CREATE FUNCTION guard_payment_transaction() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Payment transactions are retained';
  END IF;

  IF OLD."milestoneFundingId" IS DISTINCT FROM NEW."milestoneFundingId"
     OR OLD."clientId" IS DISTINCT FROM NEW."clientId"
     OR OLD.amount IS DISTINCT FROM NEW.amount
     OR OLD.currency IS DISTINCT FROM NEW.currency
     OR (OLD."providerOrderId" IS NOT NULL AND NEW."providerOrderId" IS DISTINCT FROM OLD."providerOrderId")
     OR (OLD."providerPaymentId" IS NOT NULL AND NEW."providerPaymentId" IS DISTINCT FROM OLD."providerPaymentId") THEN
    RAISE EXCEPTION 'Payment transaction identity and amounts are immutable';
  END IF;

  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'CREATED' AND NEW.status IN ('AUTHORIZED', 'CAPTURED', 'VERIFIED', 'FAILED', 'CANCELLED'))
    OR (OLD.status = 'AUTHORIZED' AND NEW.status IN ('CAPTURED', 'VERIFIED', 'FAILED', 'CANCELLED'))
    OR (OLD.status = 'CAPTURED' AND NEW.status IN ('VERIFIED', 'FAILED'))
  ) THEN
    RAISE EXCEPTION 'Payment status cannot move from % to %', OLD.status, NEW.status;
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER guard_payment_transaction BEFORE UPDATE OR DELETE ON payment_transactions
  FOR EACH ROW EXECUTE FUNCTION guard_payment_transaction();

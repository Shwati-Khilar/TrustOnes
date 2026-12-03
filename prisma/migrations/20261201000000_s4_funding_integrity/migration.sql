-- S4.5: funding persistence and financial record integrity (sandbox only).
--
-- Additive only. No table, column or row is changed, no existing constraint is
-- dropped or weakened, and no financial record is backfilled or rewritten. The
-- lifecycle chain already exists
--   projects -> milestones (unique) -> milestone_fundings (one row per milestone)
--            -> payment_transactions (attempt -> verified payment)
-- and the S3 migration already guards status transitions and immutability. This
-- migration adds the protections that until now lived only in application code.
--
-- Rollback: every statement below is additive, so the previous behaviour returns by
-- dropping what this file creates (indexes, check constraints, triggers, functions)
-- in reverse order. Rows are untouched either way.

-- 1. Exactly-once identifiers -------------------------------------------------
-- A provider order belongs to exactly one attempt, one provider payment can settle
-- exactly one attempt, and one webhook event can be recorded once. Partial indexes
-- leave NULL values (attempts whose order failed, unattempted simulated funding)
-- unconstrained while enforcing uniqueness of the recorded identifiers.
CREATE UNIQUE INDEX "payment_transactions_providerOrderId_key"
  ON "payment_transactions"("providerOrderId")
  WHERE "providerOrderId" IS NOT NULL;

CREATE UNIQUE INDEX "payment_transactions_providerPaymentId_key"
  ON "payment_transactions"("providerPaymentId")
  WHERE "providerPaymentId" IS NOT NULL;

CREATE UNIQUE INDEX "payment_transactions_rawWebhookEventId_key"
  ON "payment_transactions"("rawWebhookEventId")
  WHERE "rawWebhookEventId" IS NOT NULL;

-- 2. Monetary consistency of a single row -------------------------------------
-- NOT VALID: the rule governs every new or updated row immediately, while existing
-- demonstration rows are neither scanned nor rewritten. Promote with
--   ALTER TABLE ... VALIDATE CONSTRAINT ...
-- after an owner-approved read-only audit of the existing rows.
ALTER TABLE "milestone_fundings" ADD CONSTRAINT "milestone_fundings_amounts_balance"
  CHECK (
    "amount" > 0
    AND "platformFee" >= 0
    AND "freelancerReceivable" >= 0
    AND "amount" = "platformFee" + "freelancerReceivable"
  ) NOT VALID;

ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_amount_positive"
  CHECK ("amount" > 0) NOT VALID;

ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_currency_shape"
  CHECK ("currency" ~ '^[A-Z]{3}$') NOT VALID;

-- A verified attempt explains itself: it carries the provider payment it settled.
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_verified_complete"
  CHECK (
    "status" <> 'VERIFIED'
    OR ("providerPaymentId" IS NOT NULL AND "verifiedAt" IS NOT NULL)
  ) NOT VALID;

-- 3. Cross-record association checks ------------------------------------------
-- A payment attempt may not be attached to an unrelated funding record: its client
-- and amount must be the funding record's own. Identity and amount are already
-- frozen by guard_payment_transaction, so this only has to reject bad inserts.
CREATE FUNCTION check_payment_matches_funding() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE funding record;
BEGIN
  SELECT f."clientId", f.amount INTO funding
    FROM milestone_fundings f WHERE f.id = NEW."milestoneFundingId";

  IF NOT FOUND THEN
    RAISE EXCEPTION 'A payment attempt must belong to a funding record';
  END IF;

  IF NEW."clientId" IS DISTINCT FROM funding."clientId" THEN
    RAISE EXCEPTION 'Payment attempt client does not match its funding record';
  END IF;

  IF NEW.amount IS DISTINCT FROM funding.amount THEN
    RAISE EXCEPTION 'Payment attempt amount does not match its funding record';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER check_payment_matches_funding BEFORE INSERT OR UPDATE ON "payment_transactions"
  FOR EACH ROW EXECUTE FUNCTION check_payment_matches_funding();

-- The escrow row is derived from the milestone and the project: a funding record
-- cannot carry a different amount or different parties than the work it covers.
CREATE FUNCTION check_funding_matches_milestone() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE milestone record; project record;
BEGIN
  SELECT m.amount, m."projectId" INTO milestone
    FROM milestones m WHERE m.id = NEW."milestoneId";

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Funding must belong to an existing milestone';
  END IF;

  IF NEW.amount IS DISTINCT FROM milestone.amount THEN
    RAISE EXCEPTION 'Funding amount does not match its milestone amount';
  END IF;

  SELECT p."clientId", p."freelancerId" INTO project
    FROM projects p WHERE p.id = milestone."projectId";

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Funding milestone must belong to an existing project';
  END IF;

  IF NEW."clientId" IS DISTINCT FROM project."clientId"
     OR NEW."freelancerId" IS DISTINCT FROM project."freelancerId" THEN
    RAISE EXCEPTION 'Funding parties do not match the project';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER check_funding_matches_milestone BEFORE INSERT ON "milestone_fundings"
  FOR EACH ROW EXECUTE FUNCTION check_funding_matches_milestone();

-- 4. The chain is consistent when the transaction commits ----------------------
-- Payment and escrow are written by one transaction but in two statements, so the
-- rule is checked at COMMIT, when the whole chain is visible. This is what makes
-- "verified without funded escrow" and "locked escrow for a provider attempt
-- without a verified payment" impossible to persist, whichever writer is used.
CREATE FUNCTION assert_payment_chain() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE funding record;
BEGIN
  IF NEW.status <> 'VERIFIED' THEN
    RETURN NEW;
  END IF;

  IF NEW."providerPaymentId" IS NULL THEN
    RAISE EXCEPTION 'A verified payment requires a provider payment id';
  END IF;

  SELECT f.status, f.amount INTO funding
    FROM milestone_fundings f WHERE f.id = NEW."milestoneFundingId";

  IF NOT FOUND THEN
    RAISE EXCEPTION 'A verified payment requires a funding record';
  END IF;

  IF funding.amount IS DISTINCT FROM NEW.amount THEN
    RAISE EXCEPTION 'A verified payment amount must match its funding record';
  END IF;

  IF funding.status NOT IN (
       'FUNDED_LOCKED', 'UNDER_REVIEW', 'REVISION_REQUESTED', 'RELEASED',
       'PARTIALLY_RELEASED', 'REFUND_PENDING', 'REFUNDED', 'DISPUTED') THEN
    RAISE EXCEPTION 'A verified payment requires locked funding';
  END IF;

  RETURN NEW;
END $$;

CREATE CONSTRAINT TRIGGER payment_chain_consistent
  AFTER INSERT OR UPDATE ON "payment_transactions"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION assert_payment_chain();

CREATE FUNCTION assert_funding_chain() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE has_provider_attempt boolean; has_verified_payment boolean;
BEGIN
  IF NEW.status NOT IN (
       'FUNDED_LOCKED', 'UNDER_REVIEW', 'REVISION_REQUESTED', 'RELEASED',
       'PARTIALLY_RELEASED', 'REFUND_PENDING', 'REFUNDED', 'DISPUTED') THEN
    RETURN NEW;
  END IF;

  -- S4.1 simulated funding records escrow without a provider order and without
  -- claiming a capture. That path stays valid: the rule applies as soon as a
  -- provider attempt exists for the funding record.
  SELECT EXISTS (
           SELECT 1 FROM payment_transactions p
            WHERE p."milestoneFundingId" = NEW.id AND p."providerOrderId" IS NOT NULL),
         EXISTS (
           SELECT 1 FROM payment_transactions p
            WHERE p."milestoneFundingId" = NEW.id
              AND p.status = 'VERIFIED'
              AND p."providerPaymentId" IS NOT NULL
              AND p.amount = NEW.amount)
    INTO has_provider_attempt, has_verified_payment;

  IF has_provider_attempt AND NOT has_verified_payment THEN
    RAISE EXCEPTION 'Locked funding with a provider attempt requires a verified payment';
  END IF;

  RETURN NEW;
END $$;

CREATE CONSTRAINT TRIGGER funding_chain_consistent
  AFTER INSERT OR UPDATE ON "milestone_fundings"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION assert_funding_chain();

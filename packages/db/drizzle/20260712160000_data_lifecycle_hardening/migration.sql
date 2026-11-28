-- Harden lifecycle authority, replay identity, actor attribution, tombstone precedence, and residue evidence.
-- This migration fails closed when legacy rows cannot satisfy the new durable invariants.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "lifecycle_cases" WHERE "request_idempotency_key" IS NULL) THEN
    RAISE EXCEPTION 'lifecycle_cases contains rows without request_idempotency_key';
  END IF;
  IF EXISTS (SELECT 1 FROM "lifecycle_tombstones" WHERE "workspace_id" IS NULL) THEN
    RAISE EXCEPTION 'lifecycle_tombstones contains rows without workspace_id';
  END IF;
END $$;

ALTER TABLE "lifecycle_cases"
  ALTER COLUMN "request_idempotency_key" SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "lifecycle_cases_request_idempotency_uidx"
  ON "lifecycle_cases" ("workspace_id", "request_idempotency_key");

ALTER TABLE "lifecycle_events"
  ADD COLUMN IF NOT EXISTS "delegated_by_user_id" text;
ALTER TABLE "lifecycle_holds"
  ADD COLUMN IF NOT EXISTS "delegated_by_user_id" text,
  ADD COLUMN IF NOT EXISTS "release_idempotency_key" text,
  ADD COLUMN IF NOT EXISTS "release_request_digest" text;
ALTER TABLE "lifecycle_export_manifests"
  ADD COLUMN IF NOT EXISTS "delegated_by_user_id" text;
ALTER TABLE "lifecycle_erasures"
  ADD COLUMN IF NOT EXISTS "actor_type" text,
  ADD COLUMN IF NOT EXISTS "actor_id" text,
  ADD COLUMN IF NOT EXISTS "delegated_by_user_id" text;
ALTER TABLE "lifecycle_revocations"
  ADD COLUMN IF NOT EXISTS "delegated_by_user_id" text;

CREATE UNIQUE INDEX IF NOT EXISTS "lifecycle_holds_release_idempotency_uidx"
  ON "lifecycle_holds" ("case_id", "release_idempotency_key")
  WHERE "release_idempotency_key" IS NOT NULL;

ALTER TABLE "lifecycle_tombstones"
  ALTER COLUMN "workspace_id" SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "lifecycle_tombstones_subject_workspace_uidx"
  ON "lifecycle_tombstones" ("subject_kind", "subject_id", "workspace_id");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'lifecycle_cases_retain_state_check'
  ) THEN
    ALTER TABLE "lifecycle_cases"
      ADD CONSTRAINT "lifecycle_cases_retain_state_check"
      CHECK ("requested_disposition" <> 'retain' OR "state" NOT IN ('erased', 'tombstoned'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'lifecycle_holds_release_request_digest_check'
  ) THEN
    ALTER TABLE "lifecycle_holds"
      ADD CONSTRAINT "lifecycle_holds_release_request_digest_check"
      CHECK ("release_request_digest" IS NULL OR "release_request_digest" ~ '^[a-f0-9]{64}$');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'lifecycle_holds_review_after_open_check'
  ) THEN
    ALTER TABLE "lifecycle_holds"
      ADD CONSTRAINT "lifecycle_holds_review_after_open_check"
      CHECK ("review_at" >= "opened_at");
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'lifecycle_residue_known_disposition_receipt_check'
  ) THEN
    ALTER TABLE "lifecycle_residue"
      ADD CONSTRAINT "lifecycle_residue_known_disposition_receipt_check"
      CHECK ("disposition" = 'unknown' OR "receipt_digest" IS NOT NULL);
  END IF;
END $$;

-- Replace the earlier weaker retained-residue check with the complete cleanup receipt contract.
ALTER TABLE "lifecycle_residue"
  DROP CONSTRAINT IF EXISTS "lifecycle_residue_retention_check";
ALTER TABLE "lifecycle_residue"
  ADD CONSTRAINT "lifecycle_residue_retention_check"
  CHECK (
    "disposition" <> 'retained_until'
    OR ("retained_until" IS NOT NULL AND "owner_ref" IS NOT NULL AND "next_check_at" IS NOT NULL)
  );

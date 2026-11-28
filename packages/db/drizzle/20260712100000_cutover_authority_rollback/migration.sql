-- Cutover authority is durable state, not a process-local flag. This migration only
-- installs the transactional marker/rollback ledger and stricter legacy write fencing;
-- it does not execute a production cutover.
ALTER TABLE "migration_cases" ADD COLUMN IF NOT EXISTS "cutover_marker_id" text;
--> statement-breakpoint
ALTER TABLE "migration_quarantines" ADD COLUMN IF NOT EXISTS "irrecoverable_loss_evidence_json" jsonb;
--> statement-breakpoint
ALTER TABLE "migration_quarantines" ADD COLUMN IF NOT EXISTS "irrecoverable_loss_evidence_digest" text;
--> statement-breakpoint
ALTER TABLE "migration_write_evidence" ADD COLUMN IF NOT EXISTS "cutover_marker_id" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_cases_cutover_marker_idx" ON "migration_cases" ("cutover_marker_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_write_evidence_cutover_marker_idx" ON "migration_write_evidence" ("cutover_marker_id", "created_at", "id");
--> statement-breakpoint

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'migration_cases_read_authority_state_check') THEN
    ALTER TABLE "migration_cases"
      ADD CONSTRAINT "migration_cases_read_authority_state_check"
      CHECK (
        ("state" IN ('cutover_committed', 'retired') AND "read_authority" = 'canonical')
        OR
        ("state" IN ('proposed', 'preflight', 'write_fenced', 'backfill', 'dual_serve', 'verification_window', 'cutover_ready', 'blocked', 'rolled_back', 'aborted') AND "read_authority" = 'legacy_projection')
      );
  END IF;
END $$;
--> statement-breakpoint

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'migration_quarantines_loss_evidence_check') THEN
    ALTER TABLE "migration_quarantines"
      ADD CONSTRAINT "migration_quarantines_loss_evidence_check"
      CHECK (
        "status" <> 'irrecoverable_loss'
        OR ("irrecoverable_loss_evidence_json" IS NOT NULL AND "irrecoverable_loss_evidence_digest" ~ '^[a-f0-9]{64}$')
      );
  END IF;
END $$;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "migration_cutover_markers" (
  "id" text PRIMARY KEY NOT NULL,
  "migration_id" text NOT NULL,
  "attempt" integer NOT NULL,
  "scope_digest" text NOT NULL,
  "from_authority" text NOT NULL,
  "to_authority" text NOT NULL,
  "effective_at" timestamp NOT NULL,
  "committed_source_epoch" integer NOT NULL,
  "mapping_digest" text NOT NULL,
  "source_inventory_digest" text NOT NULL,
  "target_inventory_digest" text NOT NULL,
  "parity_digest" text NOT NULL,
  "quarantine_digest" text NOT NULL,
  "verification_window_digest" text NOT NULL,
  "mismatch_digest" text NOT NULL,
  "contract_digest_set_json" jsonb NOT NULL,
  "rollback_deadline" timestamp NOT NULL,
  "actor_type" text NOT NULL,
  "actor_id" text NOT NULL,
  "delegated_by_user_id" text,
  "governance_ref" text,
  "event_id" text NOT NULL,
  "resource_version" integer NOT NULL,
  "marker_digest" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "migration_cutover_markers_migration_fkey" FOREIGN KEY ("migration_id") REFERENCES "migration_cases"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "migration_cutover_markers_event_fkey" FOREIGN KEY ("event_id") REFERENCES "migration_events"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "migration_cutover_markers_attempt_check" CHECK ("attempt" > 0),
  CONSTRAINT "migration_cutover_markers_source_epoch_check" CHECK ("committed_source_epoch" >= 0),
  CONSTRAINT "migration_cutover_markers_resource_version_check" CHECK ("resource_version" > 0),
  CONSTRAINT "migration_cutover_markers_authority_check" CHECK ("from_authority" = 'legacy_projection' AND "to_authority" = 'canonical'),
  CONSTRAINT "migration_cutover_markers_scope_digest_check" CHECK ("scope_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "migration_cutover_markers_mapping_digest_check" CHECK ("mapping_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "migration_cutover_markers_source_inventory_digest_check" CHECK ("source_inventory_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "migration_cutover_markers_target_inventory_digest_check" CHECK ("target_inventory_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "migration_cutover_markers_parity_digest_check" CHECK ("parity_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "migration_cutover_markers_quarantine_digest_check" CHECK ("quarantine_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "migration_cutover_markers_window_digest_check" CHECK ("verification_window_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "migration_cutover_markers_mismatch_digest_check" CHECK ("mismatch_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "migration_cutover_markers_digest_check" CHECK ("marker_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "migration_cutover_markers_contract_digest_set_check" CHECK (jsonb_typeof("contract_digest_set_json") = 'array' AND jsonb_array_length("contract_digest_set_json") > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "migration_cutover_markers_migration_attempt_uidx" ON "migration_cutover_markers" ("migration_id", "attempt");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "migration_transitions_idempotency_uidx" ON "migration_transitions" ("migration_id", "request_idempotency_key") WHERE "request_idempotency_key" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_cutover_markers_scope_idx" ON "migration_cutover_markers" ("scope_digest", "created_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_cutover_markers_event_idx" ON "migration_cutover_markers" ("event_id");
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'migration_write_evidence_cutover_marker_fkey') THEN
    ALTER TABLE "migration_write_evidence"
      ADD CONSTRAINT "migration_write_evidence_cutover_marker_fkey"
      FOREIGN KEY ("cutover_marker_id") REFERENCES "migration_cutover_markers"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "migration_rollback_receipts" (
  "id" text PRIMARY KEY NOT NULL,
  "migration_id" text NOT NULL,
  "marker_id" text NOT NULL,
  "attempt" integer NOT NULL,
  "marker_digest" text NOT NULL,
  "restored_read_authority" text NOT NULL,
  "retained_write_authority" text NOT NULL,
  "source_epoch" integer NOT NULL,
  "reason_code" text NOT NULL,
  "irrecoverable_loss_evidence_json" jsonb NOT NULL,
  "irrecoverable_loss_evidence_digest" text NOT NULL,
  "actor_type" text NOT NULL,
  "actor_id" text NOT NULL,
  "delegated_by_user_id" text,
  "event_id" text NOT NULL,
  "resource_version" integer NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "migration_rollback_receipts_migration_fkey" FOREIGN KEY ("migration_id") REFERENCES "migration_cases"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "migration_rollback_receipts_marker_fkey" FOREIGN KEY ("marker_id") REFERENCES "migration_cutover_markers"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "migration_rollback_receipts_event_fkey" FOREIGN KEY ("event_id") REFERENCES "migration_events"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "migration_rollback_receipts_attempt_check" CHECK ("attempt" > 0),
  CONSTRAINT "migration_rollback_receipts_source_epoch_check" CHECK ("source_epoch" >= 0),
  CONSTRAINT "migration_rollback_receipts_resource_version_check" CHECK ("resource_version" > 0),
  CONSTRAINT "migration_rollback_receipts_marker_digest_check" CHECK ("marker_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "migration_rollback_receipts_read_authority_check" CHECK ("restored_read_authority" = 'legacy_projection'),
  CONSTRAINT "migration_rollback_receipts_write_authority_check" CHECK ("retained_write_authority" = 'canonical_coordinator'),
  CONSTRAINT "migration_rollback_receipts_evidence_digest_check" CHECK ("irrecoverable_loss_evidence_digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "migration_rollback_receipts_migration_attempt_uidx" ON "migration_rollback_receipts" ("migration_id", "attempt");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_rollback_receipts_marker_idx" ON "migration_rollback_receipts" ("marker_id", "created_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_rollback_receipts_event_idx" ON "migration_rollback_receipts" ("event_id");
--> statement-breakpoint

CREATE OR REPLACE FUNCTION kitman_migration_legacy_write_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  row_workspace_id text;
  row_project_id text;
  active_migration_id text;
  active_attempt integer;
  active_source_epoch integer;
  active_scope_digest text;
  authority text;
BEGIN
  IF TG_OP = 'DELETE' OR TG_OP = 'UPDATE' THEN
    row_workspace_id := OLD.workspace_id;
    row_project_id := OLD.project_id;
  ELSE
    row_workspace_id := NEW.workspace_id;
    row_project_id := NEW.project_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('kitman:migration:' || row_workspace_id, 0));

  IF TG_OP = 'UPDATE'
    AND (OLD.workspace_id IS DISTINCT FROM NEW.workspace_id OR OLD.project_id IS DISTINCT FROM NEW.project_id)
    AND EXISTS (
      SELECT 1
      FROM migration_cases mc
      WHERE mc.legacy_family = 'workflow_compatibility'
        AND mc.workspace_id = OLD.workspace_id
        AND (mc.project_id IS NULL OR mc.project_id IS NOT DISTINCT FROM OLD.project_id)
        AND mc.state IN ('preflight', 'write_fenced', 'backfill', 'dual_serve', 'verification_window', 'cutover_ready', 'cutover_committed', 'retired', 'blocked', 'rolled_back')
    ) THEN
    RAISE EXCEPTION 'MIGRATION_WRITE_AUTHORITY_REQUIRED' USING ERRCODE = '55000';
  END IF;

  active_migration_id := current_setting('kitman.migration_id', true);
  authority := current_setting('kitman.migration_write_authority', true);
  -- The coordinator may write only the transactional compatibility projection before
  -- the cutover marker commits. Once canonical read authority is committed, no caller
  -- may use this trigger to write legacy storage, including a canonical coordinator.
  IF active_migration_id IS NOT NULL AND authority = 'canonical_coordinator' THEN
    BEGIN
      active_attempt := current_setting('kitman.migration_attempt', true)::integer;
      active_source_epoch := current_setting('kitman.migration_source_epoch', true)::integer;
      active_scope_digest := current_setting('kitman.migration_scope_digest', true);
    EXCEPTION WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'MIGRATION_WRITE_AUTHORITY_REQUIRED' USING ERRCODE = '55000';
    END;
    IF EXISTS (
      SELECT 1
      FROM migration_cases mc
      WHERE mc.id = active_migration_id
        AND mc.attempt = active_attempt
        AND mc.source_epoch = active_source_epoch
        AND mc.scope_digest = active_scope_digest
        AND mc.legacy_family = 'workflow_compatibility'
        AND mc.workspace_id = row_workspace_id
        AND (mc.project_id IS NULL OR mc.project_id IS NOT DISTINCT FROM row_project_id)
        AND mc.state IN ('write_fenced', 'backfill', 'dual_serve', 'verification_window', 'cutover_ready')
        AND mc.write_authority = 'canonical_coordinator'
    ) THEN
      RETURN COALESCE(NEW, OLD);
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM migration_cases mc
    WHERE mc.legacy_family = 'workflow_compatibility'
      AND mc.workspace_id = row_workspace_id
      AND (mc.project_id IS NULL OR mc.project_id IS NOT DISTINCT FROM row_project_id)
      AND mc.state IN ('preflight', 'write_fenced', 'backfill', 'dual_serve', 'verification_window', 'cutover_ready', 'cutover_committed', 'retired', 'blocked', 'rolled_back')
  ) THEN
    RAISE EXCEPTION 'MIGRATION_WRITE_AUTHORITY_REQUIRED' USING ERRCODE = '55000';
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION kitman_reject_migration_cutover_history_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'immutable migration cutover history record % cannot be changed', TG_TABLE_NAME USING ERRCODE = '55006';
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS migration_cutover_markers_immutable_trg ON "migration_cutover_markers";
CREATE TRIGGER migration_cutover_markers_immutable_trg BEFORE UPDATE OR DELETE ON "migration_cutover_markers" FOR EACH ROW EXECUTE FUNCTION kitman_reject_migration_cutover_history_mutation();
--> statement-breakpoint
DROP TRIGGER IF EXISTS migration_rollback_receipts_immutable_trg ON "migration_rollback_receipts";
CREATE TRIGGER migration_rollback_receipts_immutable_trg BEFORE UPDATE OR DELETE ON "migration_rollback_receipts" FOR EACH ROW EXECUTE FUNCTION kitman_reject_migration_cutover_history_mutation();

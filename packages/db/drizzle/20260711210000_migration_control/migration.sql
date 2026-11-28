-- Migration control is additive and restart-safe. It creates the durable coordinator ledger;
-- it does not start or commit a production cutover.
CREATE TABLE IF NOT EXISTS "migration_cases" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "scope_key" text NOT NULL,
  "legacy_family" text NOT NULL,
  "scope_digest" text NOT NULL,
  "target_contract_digest_set_json" jsonb NOT NULL,
  "state" text DEFAULT 'proposed' NOT NULL,
  "read_authority" text DEFAULT 'legacy_projection' NOT NULL,
  "write_authority" text DEFAULT 'legacy_guarded' NOT NULL,
  "attempt" integer DEFAULT 1 NOT NULL,
  "source_epoch" integer DEFAULT 0 NOT NULL,
  "resource_version" integer DEFAULT 1 NOT NULL,
  "owner_actor_type" text NOT NULL,
  "owner_actor_id" text NOT NULL,
  "delegated_by_user_id" text,
  "idempotency_key" text,
  "request_digest" text NOT NULL,
  "inventory_json" jsonb DEFAULT '{}' NOT NULL,
  "inventory_digest" text,
  "mapping_digest" text,
  "mismatch_digest" text,
  "quarantine_digest" text,
  "last_cursor_json" jsonb,
  "verification_window_id" text,
  "rollback_deadline" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "migration_cases_project_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "migration_cases_project_workspace_fkey" FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "migration_cases_attempt_check" CHECK ("attempt" > 0),
  CONSTRAINT "migration_cases_source_epoch_check" CHECK ("source_epoch" >= 0),
  CONSTRAINT "migration_cases_resource_version_check" CHECK ("resource_version" > 0),
  CONSTRAINT "migration_cases_scope_digest_check" CHECK ("scope_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "migration_cases_contract_digest_set_check" CHECK (jsonb_typeof("target_contract_digest_set_json") = 'array' AND jsonb_array_length("target_contract_digest_set_json") > 0),
  CONSTRAINT "migration_cases_state_check" CHECK ("state" IN ('proposed', 'preflight', 'write_fenced', 'backfill', 'dual_serve', 'verification_window', 'cutover_ready', 'cutover_committed', 'retired', 'blocked', 'rolled_back', 'aborted')),
  CONSTRAINT "migration_cases_read_authority_check" CHECK ("read_authority" IN ('legacy_projection', 'canonical')),
  CONSTRAINT "migration_cases_write_authority_check" CHECK ("write_authority" IN ('legacy_guarded', 'canonical_coordinator'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_cases_workspace_state_idx" ON "migration_cases" ("workspace_id", "state", "updated_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_cases_project_idx" ON "migration_cases" ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_cases_verification_window_idx" ON "migration_cases" ("verification_window_id");
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'migration_cases_project_workspace_fkey') THEN
    ALTER TABLE "migration_cases" ADD CONSTRAINT "migration_cases_project_workspace_fkey"
      FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_cases_scope_idx" ON "migration_cases" ("workspace_id", "scope_key", "legacy_family", "state");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_cases_write_epoch_idx" ON "migration_cases" ("workspace_id", "write_authority", "attempt", "id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "migration_cases_request_uidx" ON "migration_cases" ("workspace_id", "request_digest");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "migration_cases_active_scope_uidx" ON "migration_cases" ("workspace_id", "scope_key", "legacy_family") WHERE "state" IN ('proposed', 'preflight', 'write_fenced', 'backfill', 'dual_serve', 'verification_window', 'cutover_ready', 'cutover_committed', 'blocked', 'rolled_back');
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "migration_transitions" (
  "id" text PRIMARY KEY NOT NULL,
  "migration_id" text NOT NULL,
  "attempt" integer NOT NULL,
  "from_state" text,
  "to_state" text NOT NULL,
  "resource_version_before" integer NOT NULL,
  "resource_version_after" integer NOT NULL,
  "request_idempotency_key" text,
  "request_digest" text NOT NULL,
  "actor_type" text NOT NULL,
  "actor_id" text NOT NULL,
  "delegated_by_user_id" text,
  "reason_code" text NOT NULL,
  "metadata_json" jsonb DEFAULT '{}' NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "migration_transitions_migration_fkey" FOREIGN KEY ("migration_id") REFERENCES "migration_cases"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "migration_transitions_resource_version_check" CHECK ("resource_version_after" > "resource_version_before")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_transitions_migration_created_idx" ON "migration_transitions" ("migration_id", "created_at", "id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "migration_transitions_request_uidx" ON "migration_transitions" ("migration_id", "request_digest");
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "migration_events" (
  "id" text PRIMARY KEY NOT NULL,
  "migration_id" text NOT NULL,
  "transition_id" text,
  "kind" text NOT NULL,
  "payload_json" jsonb DEFAULT '{}' NOT NULL,
  "actor_type" text NOT NULL,
  "actor_id" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "migration_events_migration_fkey" FOREIGN KEY ("migration_id") REFERENCES "migration_cases"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "migration_events_transition_fkey" FOREIGN KEY ("transition_id") REFERENCES "migration_transitions"("id") ON DELETE RESTRICT ON UPDATE NO ACTION
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_events_migration_created_idx" ON "migration_events" ("migration_id", "created_at", "id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "migration_events_transition_uidx" ON "migration_events" ("transition_id");
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "migration_outbox" (
  "id" text PRIMARY KEY NOT NULL,
  "migration_id" text NOT NULL,
  "event_id" text NOT NULL,
  "effect_key" text NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "payload_json" jsonb DEFAULT '{}' NOT NULL,
  "available_at" timestamp DEFAULT now() NOT NULL,
  "delivered_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "migration_outbox_migration_fkey" FOREIGN KEY ("migration_id") REFERENCES "migration_cases"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "migration_outbox_event_fkey" FOREIGN KEY ("event_id") REFERENCES "migration_events"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "migration_outbox_status_check" CHECK ("status" IN ('pending', 'delivered', 'failed'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_outbox_pending_idx" ON "migration_outbox" ("status", "available_at", "created_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_outbox_event_idx" ON "migration_outbox" ("event_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_outbox_migration_idx" ON "migration_outbox" ("migration_id", "created_at", "id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "migration_outbox_effect_uidx" ON "migration_outbox" ("effect_key");
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "migration_mappings" (
  "id" text PRIMARY KEY NOT NULL,
  "migration_id" text NOT NULL,
  "source_table" text NOT NULL,
  "source_ref" text NOT NULL,
  "source_digest" text NOT NULL,
  "source_epoch" integer NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "target_kind" text,
  "target_ref" text,
  "target_digest" text,
  "comparator_version" text NOT NULL,
  "quarantine_id" text,
  "mapped_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "migration_mappings_migration_fkey" FOREIGN KEY ("migration_id") REFERENCES "migration_cases"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "migration_mappings_source_digest_check" CHECK ("source_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "migration_mappings_target_pair_check" CHECK ("status" IN ('pending', 'quarantined') OR ("target_kind" IS NOT NULL AND "target_ref" IS NOT NULL AND "target_digest" IS NOT NULL)),
  CONSTRAINT "migration_mappings_target_digest_check" CHECK ("target_digest" IS NULL OR "target_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "migration_mappings_status_check" CHECK ("status" IN ('pending', 'mapped', 'quarantined'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_mappings_pending_idx" ON "migration_mappings" ("migration_id", "status", "source_table", "source_ref");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_mappings_target_idx" ON "migration_mappings" ("migration_id", "target_kind", "target_ref");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_mappings_quarantine_idx" ON "migration_mappings" ("quarantine_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "migration_mappings_source_uidx" ON "migration_mappings" ("migration_id", "source_table", "source_ref");
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "migration_quarantines" (
  "id" text PRIMARY KEY NOT NULL,
  "migration_id" text NOT NULL,
  "source_table" text NOT NULL,
  "source_ref" text NOT NULL,
  "source_digest" text NOT NULL,
  "scope_digest" text NOT NULL,
  "reason_code" text NOT NULL,
  "severity" text NOT NULL,
  "affected_refs_json" jsonb DEFAULT '[]' NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "repair_ref" text,
  "revalidation_digest" text,
  "approved_by_actor_type" text,
  "approved_by_actor_id" text,
  "expires_at" timestamp,
  "event_id" text,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "migration_quarantines_migration_fkey" FOREIGN KEY ("migration_id") REFERENCES "migration_cases"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "migration_quarantines_event_fkey" FOREIGN KEY ("event_id") REFERENCES "migration_events"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "migration_quarantines_source_digest_check" CHECK ("source_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "migration_quarantines_scope_digest_check" CHECK ("scope_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "migration_quarantines_severity_check" CHECK ("severity" IN ('low', 'medium', 'high', 'critical')),
  CONSTRAINT "migration_quarantines_status_check" CHECK ("status" IN ('open', 'repaired', 'revalidated', 'released', 'accepted_noncritical', 'irrecoverable_loss'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_quarantines_event_idx" ON "migration_quarantines" ("event_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_quarantines_open_idx" ON "migration_quarantines" ("migration_id", "status", "severity", "created_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_quarantines_source_idx" ON "migration_quarantines" ("source_table", "source_ref");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "migration_quarantines_source_uidx" ON "migration_quarantines" ("migration_id", "source_table", "source_ref");
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'migration_mappings_quarantine_fkey') THEN
    ALTER TABLE "migration_mappings" ADD CONSTRAINT "migration_mappings_quarantine_fkey"
      FOREIGN KEY ("quarantine_id") REFERENCES "migration_quarantines"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "migration_mismatches" (
  "id" text PRIMARY KEY NOT NULL,
  "migration_id" text NOT NULL,
  "source_ref" text NOT NULL,
  "target_ref" text NOT NULL,
  "category" text NOT NULL,
  "source_digest" text NOT NULL,
  "target_digest" text NOT NULL,
  "comparator_version" text NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "approval_ref" text,
  "expires_at" timestamp,
  "owner_ref" text,
  "first_seen_at" timestamp DEFAULT now() NOT NULL,
  "last_seen_at" timestamp DEFAULT now() NOT NULL,
  "resolved_at" timestamp,
  "idempotency_key" text NOT NULL,
  CONSTRAINT "migration_mismatches_migration_fkey" FOREIGN KEY ("migration_id") REFERENCES "migration_cases"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "migration_mismatches_source_digest_check" CHECK ("source_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "migration_mismatches_target_digest_check" CHECK ("target_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "migration_mismatches_status_check" CHECK ("status" IN ('open', 'resolved', 'approved')),
  CONSTRAINT "migration_mismatches_approval_check" CHECK ("status" <> 'approved' OR ("approval_ref" IS NOT NULL AND "expires_at" IS NOT NULL AND "owner_ref" IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_mismatches_gate_idx" ON "migration_mismatches" ("migration_id", "status", "category");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_mismatches_source_idx" ON "migration_mismatches" ("source_ref", "target_ref");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "migration_mismatches_idempotency_uidx" ON "migration_mismatches" ("migration_id", "idempotency_key");
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "migration_verification_windows" (
  "id" text PRIMARY KEY NOT NULL,
  "migration_id" text NOT NULL,
  "attempt" integer NOT NULL,
  "opened_at" timestamp NOT NULL,
  "closes_at" timestamp NOT NULL,
  "minimum_duration_seconds" integer DEFAULT 86400 NOT NULL,
  "minimum_eligible_operations" integer DEFAULT 1000 NOT NULL,
  "required_scenario_digest" text NOT NULL,
  "first_source_epoch" integer NOT NULL,
  "last_source_epoch" integer NOT NULL,
  "write_count" integer DEFAULT 0 NOT NULL,
  "read_count" integer DEFAULT 0 NOT NULL,
  "comparison_count" integer DEFAULT 0 NOT NULL,
  "concurrent_race_count" integer DEFAULT 0 NOT NULL,
  "hard_mismatch_count" integer DEFAULT 0 NOT NULL,
  "approved_mismatch_count" integer DEFAULT 0 NOT NULL,
  "quarantine_digest" text NOT NULL,
  "mapping_digest" text NOT NULL,
  "comparator_digest" text NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "window_digest" text,
  "failure_reason" text,
  "closed_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "migration_verification_windows_migration_fkey" FOREIGN KEY ("migration_id") REFERENCES "migration_cases"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "migration_verification_windows_attempt_check" CHECK ("attempt" > 0),
  CONSTRAINT "migration_verification_windows_min_duration_check" CHECK ("minimum_duration_seconds" >= 86400),
  CONSTRAINT "migration_verification_windows_min_operations_check" CHECK ("minimum_eligible_operations" >= 1000),
  CONSTRAINT "migration_verification_windows_counts_check" CHECK ("write_count" >= 0 AND "read_count" >= 0 AND "comparison_count" >= 0 AND "concurrent_race_count" >= 0),
  CONSTRAINT "migration_verification_windows_status_check" CHECK ("status" IN ('open', 'passed', 'failed')),
  CONSTRAINT "migration_verification_windows_digest_check" CHECK ("window_digest" IS NULL OR "window_digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_verification_windows_migration_idx" ON "migration_verification_windows" ("migration_id", "attempt", "created_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_verification_windows_status_idx" ON "migration_verification_windows" ("status", "closes_at", "id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "migration_verification_windows_open_uidx" ON "migration_verification_windows" ("migration_id", "attempt") WHERE "status" = 'open';
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'migration_cases_verification_window_fkey') THEN
    ALTER TABLE "migration_cases" ADD CONSTRAINT "migration_cases_verification_window_fkey"
      FOREIGN KEY ("verification_window_id") REFERENCES "migration_verification_windows"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "migration_write_evidence" (
  "id" text PRIMARY KEY NOT NULL,
  "migration_id" text NOT NULL,
  "operation_key" text NOT NULL,
  "attempt" integer NOT NULL,
  "source_ref" text NOT NULL,
  "target_ref" text NOT NULL,
  "source_epoch" integer NOT NULL,
  "source_digest" text NOT NULL,
  "target_digest" text NOT NULL,
  "comparator_version" text NOT NULL,
  "event_id" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "migration_write_evidence_migration_fkey" FOREIGN KEY ("migration_id") REFERENCES "migration_cases"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "migration_write_evidence_event_fkey" FOREIGN KEY ("event_id") REFERENCES "migration_events"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "migration_write_evidence_source_digest_check" CHECK ("source_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "migration_write_evidence_target_digest_check" CHECK ("target_digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "migration_write_evidence_migration_created_idx" ON "migration_write_evidence" ("migration_id", "created_at", "id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "migration_write_evidence_operation_uidx" ON "migration_write_evidence" ("migration_id", "operation_key");
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "loop_package_artifacts" (
  "id" text PRIMARY KEY NOT NULL,
  "loop_id" text NOT NULL,
  "loop_version_id" text NOT NULL,
  "registration_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "source_package_id" text NOT NULL,
  "step_key" text,
  "package_name" text NOT NULL,
  "package_version" text,
  "material_version" integer DEFAULT 1 NOT NULL,
  "entrypoint" text NOT NULL,
  "source_mode" text NOT NULL,
  "source_json" jsonb NOT NULL,
  "package_metadata_json" jsonb DEFAULT '{}' NOT NULL,
  "content_sha256" text NOT NULL,
  "content_size_bytes" integer,
  "material_ref" text,
  "exportable" boolean DEFAULT true NOT NULL,
  "metadata_json" jsonb DEFAULT '{}' NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "loop_package_artifacts_version_loop_fkey" FOREIGN KEY ("loop_version_id", "loop_id") REFERENCES "loop_versions"("id", "loop_id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "loop_package_artifacts_registration_fkey" FOREIGN KEY ("registration_id") REFERENCES "loop_registrations"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "loop_package_artifacts_project_workspace_fkey" FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "loop_package_artifacts_material_version_check" CHECK ("material_version" > 0),
  CONSTRAINT "loop_package_artifacts_content_sha256_check" CHECK ("content_sha256" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "loop_package_artifacts_content_size_check" CHECK ("content_size_bytes" IS NULL OR "content_size_bytes" >= 0)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_package_artifacts_registration_idx" ON "loop_package_artifacts" ("registration_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_package_artifacts_version_idx" ON "loop_package_artifacts" ("loop_version_id", "loop_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_package_artifacts_project_workspace_idx" ON "loop_package_artifacts" ("project_id", "workspace_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_package_artifacts_workspace_created_idx" ON "loop_package_artifacts" ("workspace_id", "created_at", "id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "loop_package_artifacts_source_uidx" ON "loop_package_artifacts" ("registration_id", "source_package_id");
--> statement-breakpoint

ALTER TABLE "workflow_runs" ADD COLUMN IF NOT EXISTS "loop_id" text;
--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN IF NOT EXISTS "loop_version_id" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workflow_runs_loop_version_idx" ON "workflow_runs" ("loop_id", "loop_version_id");
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workflow_runs_loop_version_fkey') THEN
    ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_loop_version_fkey"
      FOREIGN KEY ("loop_version_id", "loop_id") REFERENCES "loop_versions"("id", "loop_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "workflow_run_step_states" ADD COLUMN IF NOT EXISTS "step_snapshot_id" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workflow_run_step_states_step_snapshot_idx" ON "workflow_run_step_states" ("step_snapshot_id");
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workflow_run_step_states_step_snapshot_fkey') THEN
    ALTER TABLE "workflow_run_step_states" ADD CONSTRAINT "workflow_run_step_states_step_snapshot_fkey"
      FOREIGN KEY ("step_snapshot_id") REFERENCES "step_snapshots"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
--> statement-breakpoint

-- Governance history must not disappear when a Project is removed.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workflow_changes_project_id_projects_id_fkey') THEN
    ALTER TABLE "workflow_changes" DROP CONSTRAINT "workflow_changes_project_id_projects_id_fkey";
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workflow_changes_project_id_projects_id_fkey') THEN
    ALTER TABLE "workflow_changes" ADD CONSTRAINT "workflow_changes_project_id_projects_id_fkey"
      FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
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

  -- Legacy writers and the coordinator share one transaction-scoped lock. A writer
  -- that started before fencing therefore completes before the fence commits;
  -- a writer that starts after it observes the durable fence and fails closed.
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
        AND mc.state IN ('write_fenced', 'backfill', 'dual_serve', 'verification_window', 'cutover_ready', 'cutover_committed', 'retired', 'blocked', 'rolled_back')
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
      AND mc.state = 'preflight'
  ) THEN
    RAISE EXCEPTION 'MIGRATION_WRITE_AUTHORITY_REQUIRED' USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM migration_cases mc
    WHERE mc.legacy_family = 'workflow_compatibility'
      AND mc.workspace_id = row_workspace_id
      AND (mc.project_id IS NULL OR mc.project_id IS NOT DISTINCT FROM row_project_id)
      AND mc.state IN ('write_fenced', 'backfill', 'dual_serve', 'verification_window', 'cutover_ready', 'cutover_committed', 'retired', 'blocked', 'rolled_back')
  ) THEN
    RAISE EXCEPTION 'MIGRATION_WRITE_AUTHORITY_REQUIRED' USING ERRCODE = '55000';
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;
--> statement-breakpoint

DROP TRIGGER IF EXISTS workflows_migration_write_guard ON "workflows";
CREATE TRIGGER workflows_migration_write_guard BEFORE INSERT OR UPDATE OR DELETE ON "workflows" FOR EACH ROW EXECUTE FUNCTION kitman_migration_legacy_write_guard();
--> statement-breakpoint
DROP TRIGGER IF EXISTS workflow_steps_migration_write_guard ON "workflow_steps";
CREATE TRIGGER workflow_steps_migration_write_guard BEFORE INSERT OR UPDATE OR DELETE ON "workflow_steps" FOR EACH ROW EXECUTE FUNCTION kitman_migration_legacy_write_guard();
--> statement-breakpoint
DROP TRIGGER IF EXISTS workflow_changes_migration_write_guard ON "workflow_changes";
CREATE TRIGGER workflow_changes_migration_write_guard BEFORE INSERT OR UPDATE OR DELETE ON "workflow_changes" FOR EACH ROW EXECUTE FUNCTION kitman_migration_legacy_write_guard();
--> statement-breakpoint
DROP TRIGGER IF EXISTS loop_registration_snapshots_migration_write_guard ON "loop_registration_snapshots";
CREATE TRIGGER loop_registration_snapshots_migration_write_guard BEFORE INSERT OR UPDATE OR DELETE ON "loop_registration_snapshots" FOR EACH ROW EXECUTE FUNCTION kitman_migration_legacy_write_guard();
--> statement-breakpoint
DROP TRIGGER IF EXISTS loop_package_versions_migration_write_guard ON "loop_package_versions";
CREATE TRIGGER loop_package_versions_migration_write_guard BEFORE INSERT OR UPDATE OR DELETE ON "loop_package_versions" FOR EACH ROW EXECUTE FUNCTION kitman_migration_legacy_write_guard();
--> statement-breakpoint
DROP TRIGGER IF EXISTS loop_bundle_artifacts_migration_write_guard ON "loop_bundle_artifacts";
CREATE TRIGGER loop_bundle_artifacts_migration_write_guard BEFORE INSERT OR UPDATE OR DELETE ON "loop_bundle_artifacts" FOR EACH ROW EXECUTE FUNCTION kitman_migration_legacy_write_guard();
--> statement-breakpoint
DROP TRIGGER IF EXISTS workflow_runs_migration_write_guard ON "workflow_runs";
CREATE TRIGGER workflow_runs_migration_write_guard BEFORE INSERT OR UPDATE OR DELETE ON "workflow_runs" FOR EACH ROW EXECUTE FUNCTION kitman_migration_legacy_write_guard();
--> statement-breakpoint
DROP TRIGGER IF EXISTS workflow_run_step_states_migration_write_guard ON "workflow_run_step_states";
CREATE TRIGGER workflow_run_step_states_migration_write_guard BEFORE INSERT OR UPDATE OR DELETE ON "workflow_run_step_states" FOR EACH ROW EXECUTE FUNCTION kitman_migration_legacy_write_guard();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION kitman_reject_migration_history_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'immutable migration history record % cannot be changed', TG_TABLE_NAME USING ERRCODE = '55006';
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS migration_transitions_immutable_trg ON "migration_transitions";
CREATE TRIGGER migration_transitions_immutable_trg BEFORE UPDATE OR DELETE ON "migration_transitions" FOR EACH ROW EXECUTE FUNCTION kitman_reject_migration_history_mutation();
--> statement-breakpoint
DROP TRIGGER IF EXISTS migration_events_immutable_trg ON "migration_events";
CREATE TRIGGER migration_events_immutable_trg BEFORE UPDATE OR DELETE ON "migration_events" FOR EACH ROW EXECUTE FUNCTION kitman_reject_migration_history_mutation();
--> statement-breakpoint
DROP TRIGGER IF EXISTS migration_write_evidence_immutable_trg ON "migration_write_evidence";
CREATE TRIGGER migration_write_evidence_immutable_trg BEFORE UPDATE OR DELETE ON "migration_write_evidence" FOR EACH ROW EXECUTE FUNCTION kitman_reject_migration_history_mutation();
--> statement-breakpoint
DROP TRIGGER IF EXISTS loop_package_artifacts_immutable_trg ON "loop_package_artifacts";
CREATE TRIGGER loop_package_artifacts_immutable_trg BEFORE UPDATE OR DELETE ON "loop_package_artifacts" FOR EACH ROW EXECUTE FUNCTION kitman_reject_migration_history_mutation();

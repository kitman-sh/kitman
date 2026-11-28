CREATE TABLE IF NOT EXISTS "trigger_occurrences" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "source_kind" text NOT NULL,
  "event_type" text NOT NULL,
  "legacy_event_type" text,
  "source_json" jsonb NOT NULL,
  "auth_json" jsonb NOT NULL,
  "subject_json" jsonb NOT NULL,
  "correlation_json" jsonb NOT NULL,
  "occurred_at" timestamp NOT NULL,
  "received_at" timestamp NOT NULL,
  "ordering_json" jsonb NOT NULL,
  "payload_schema_json" jsonb NOT NULL,
  "payload_json" jsonb NOT NULL,
  "payload_digest" text NOT NULL,
  "dedupe_scope" text NOT NULL,
  "dedupe_key_digest" text NOT NULL,
  "dedupe_basis" text NOT NULL,
  "created_at" timestamp NOT NULL,
  CONSTRAINT "trigger_occurrences_payload_digest_chk" CHECK ("payload_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "trigger_occurrences_dedupe_digest_chk" CHECK ("dedupe_key_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "trigger_occurrences_source_kind_chk" CHECK ("source_kind" IN ('manual','domain','webhook','schedule','message','result','parent')),
  CONSTRAINT "trigger_occurrences_project_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "trigger_occurrences_dedupe_uidx" ON "trigger_occurrences" ("workspace_id", "dedupe_scope", "dedupe_key_digest");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "trigger_occurrences_id_workspace_uidx" ON "trigger_occurrences" ("id", "workspace_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "trigger_occurrences_workspace_received_idx" ON "trigger_occurrences" ("workspace_id", "received_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "trigger_occurrences_event_subject_idx" ON "trigger_occurrences" ("workspace_id", "event_type", "subject_json");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "trigger_occurrences_correlation_idx" ON "trigger_occurrences" ("workspace_id", "correlation_json");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "trigger_dispatches" (
  "id" text PRIMARY KEY NOT NULL,
  "occurrence_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "loop_id" text NOT NULL,
  "loop_version_id" text NOT NULL,
  "loop_version" integer NOT NULL,
  "binding_id" text NOT NULL,
  "binding_digest" text NOT NULL,
  "status" text NOT NULL,
  "dispatch_key_digest" text NOT NULL,
  "input_digest" text NOT NULL,
  "match_decision" text NOT NULL,
  "suppression_reason" text,
  "run_id" text,
  "effect_intent_id" text,
  "decision_digest" text NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "created_at" timestamp NOT NULL,
  "updated_at" timestamp NOT NULL,
  CONSTRAINT "trigger_dispatches_occurrence_fkey" FOREIGN KEY ("occurrence_id") REFERENCES "trigger_occurrences"("id") ON DELETE RESTRICT,
  CONSTRAINT "trigger_dispatches_project_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT,
  CONSTRAINT "trigger_dispatches_loop_version_fkey" FOREIGN KEY ("loop_version_id", "loop_id") REFERENCES "loop_versions"("id", "loop_id") ON DELETE RESTRICT,
  CONSTRAINT "trigger_dispatches_effect_intent_fkey" FOREIGN KEY ("effect_intent_id") REFERENCES "effect_intents"("id") ON DELETE RESTRICT,
  CONSTRAINT "trigger_dispatches_digest_chk" CHECK ("binding_digest" ~ '^[a-f0-9]{64}$' AND "dispatch_key_digest" ~ '^[a-f0-9]{64}$' AND "input_digest" ~ '^[a-f0-9]{64}$' AND "decision_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "trigger_dispatches_status_chk" CHECK ("status" IN ('accepted','matched','suppressed','admitted','start_pending','started','waiting_for_order','waiting_for_capacity','failed','reconciliation_required'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "trigger_dispatches_key_uidx" ON "trigger_dispatches" ("workspace_id", "occurrence_id", "binding_id", "binding_digest");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "trigger_dispatches_id_workspace_uidx" ON "trigger_dispatches" ("id", "workspace_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "trigger_dispatches_occurrence_idx" ON "trigger_dispatches" ("occurrence_id", "created_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "trigger_dispatches_loop_status_idx" ON "trigger_dispatches" ("loop_id", "status", "created_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "trigger_dispatches_pending_idx" ON "trigger_dispatches" ("status", "created_at", "id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "loop_dispatch_runs" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "occurrence_id" text NOT NULL,
  "dispatch_id" text NOT NULL,
  "loop_id" text NOT NULL,
  "loop_version_id" text NOT NULL,
  "snapshot_id" text NOT NULL,
  "snapshot_digest" text NOT NULL,
  "closure_id" text NOT NULL,
  "closure_digest" text NOT NULL,
  "input_digest" text NOT NULL,
  "status" text NOT NULL,
  "created_at" timestamp NOT NULL,
  "admitted_at" timestamp NOT NULL,
  CONSTRAINT "loop_dispatch_runs_occurrence_fkey" FOREIGN KEY ("occurrence_id") REFERENCES "trigger_occurrences"("id") ON DELETE RESTRICT,
  CONSTRAINT "loop_dispatch_runs_dispatch_fkey" FOREIGN KEY ("dispatch_id") REFERENCES "trigger_dispatches"("id") ON DELETE RESTRICT,
  CONSTRAINT "loop_dispatch_runs_project_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT,
  CONSTRAINT "loop_dispatch_runs_digest_chk" CHECK ("snapshot_digest" ~ '^[a-f0-9]{64}$' AND "closure_digest" ~ '^[a-f0-9]{64}$' AND "input_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "loop_dispatch_runs_status_chk" CHECK ("status" IN ('start_pending','started','reconciliation_required'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "loop_dispatch_runs_dispatch_uidx" ON "loop_dispatch_runs" ("dispatch_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "loop_dispatch_runs_id_workspace_uidx" ON "loop_dispatch_runs" ("id", "workspace_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_dispatch_runs_workspace_created_idx" ON "loop_dispatch_runs" ("workspace_id", "created_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_dispatch_runs_occurrence_idx" ON "loop_dispatch_runs" ("occurrence_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "loop_dispatch_work_units" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "run_id" text NOT NULL,
  "step_key" text NOT NULL,
  "sequence" integer NOT NULL,
  "input_schema_json" jsonb NOT NULL,
  "input_bindings_json" jsonb NOT NULL,
  "input_json" jsonb NOT NULL,
  "status" text NOT NULL,
  "created_at" timestamp NOT NULL,
  CONSTRAINT "loop_dispatch_work_units_run_fkey" FOREIGN KEY ("run_id") REFERENCES "loop_dispatch_runs"("id") ON DELETE RESTRICT,
  CONSTRAINT "loop_dispatch_work_units_status_chk" CHECK ("status" IN ('pending','published','claimed','completed','waiting'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "loop_dispatch_work_units_run_step_uidx" ON "loop_dispatch_work_units" ("run_id", "step_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_dispatch_work_units_run_status_idx" ON "loop_dispatch_work_units" ("run_id", "status", "sequence");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "loop_dispatch_waits" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "run_id" text NOT NULL,
  "step_key" text,
  "kind" text NOT NULL,
  "correlation_json" jsonb NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "created_at" timestamp NOT NULL,
  CONSTRAINT "loop_dispatch_waits_run_fkey" FOREIGN KEY ("run_id") REFERENCES "loop_dispatch_runs"("id") ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "loop_dispatch_waits_run_step_uidx" ON "loop_dispatch_waits" ("run_id", "step_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_dispatch_waits_run_status_idx" ON "loop_dispatch_waits" ("run_id", "status", "created_at", "id");
--> statement-breakpoint
DROP TRIGGER IF EXISTS trigger_occurrences_immutable_trg ON "trigger_occurrences";
CREATE TRIGGER trigger_occurrences_immutable_trg BEFORE UPDATE OR DELETE ON "trigger_occurrences" FOR EACH ROW EXECUTE FUNCTION kitman_reject_immutable_mutation();

CREATE TABLE "approved_verifications" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"repo_binding_id" text NOT NULL,
	"name" text NOT NULL,
	"command" text NOT NULL,
	"working_directory" text,
	"approved_by_user_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "run_verifications" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"run_id" text NOT NULL,
	"repo_binding_id" text NOT NULL,
	"step" text NOT NULL,
	"deferred_name" text NOT NULL,
	"revision" text NOT NULL,
	"checks_json" jsonb NOT NULL,
	"status" text DEFAULT 'waiting' NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"lease_owner_id" text,
	"lease_runner_replica_id" text,
	"lease_id" text,
	"fencing_token" text,
	"capacity_slot" text,
	"lease_expires_at" timestamp,
	"last_heartbeat_at" timestamp,
	"claim_idempotency_key" text,
	"tree_fingerprint" text,
	"baseline_tree_fingerprint" text,
	"result_json" jsonb,
	"failure_summary" text,
	"completed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "run_verifications_status_check" CHECK ("status" IN ('waiting', 'completed', 'failed', 'canceled'))
);
--> statement-breakpoint
CREATE TABLE "verification_evidence" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"repo_binding_id" text NOT NULL,
	"tree_fingerprint" text NOT NULL,
	"revision" text NOT NULL,
	"name" text NOT NULL,
	"command" text NOT NULL,
	"status" text NOT NULL,
	"exit_code" integer,
	"duration_ms" integer NOT NULL,
	"output_tail" text NOT NULL,
	"verification_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "verification_evidence_status_check" CHECK ("status" IN ('passed', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "suggested_verification_json" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "approved_verifications_repo_name_uidx" ON "approved_verifications" ("repo_binding_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "run_verifications_run_deferred_uidx" ON "run_verifications" ("run_id","deferred_name");--> statement-breakpoint
CREATE INDEX "run_verifications_claim_idx" ON "run_verifications" ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "verification_evidence_tree_check_uidx" ON "verification_evidence" ("repo_binding_id","tree_fingerprint","name","command");--> statement-breakpoint
ALTER TABLE "approved_verifications" ADD CONSTRAINT "approved_verifications_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "approved_verifications" ADD CONSTRAINT "approved_verifications_repo_binding_id_repo_bindings_id_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "run_verifications" ADD CONSTRAINT "run_verifications_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "run_verifications" ADD CONSTRAINT "run_verifications_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "run_verifications" ADD CONSTRAINT "run_verifications_repo_binding_id_repo_bindings_id_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "verification_evidence" ADD CONSTRAINT "verification_evidence_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "verification_evidence" ADD CONSTRAINT "verification_evidence_repo_binding_id_repo_bindings_id_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "verification_evidence" ADD CONSTRAINT "verification_evidence_verification_id_run_verifications_id_fkey" FOREIGN KEY ("verification_id") REFERENCES "run_verifications"("id") ON DELETE SET NULL;--> statement-breakpoint
CREATE TRIGGER "run_verifications_program_live_insert" AFTER INSERT ON "run_verifications"
FOR EACH ROW EXECUTE FUNCTION "kitman_publish_program_run_change"();
--> statement-breakpoint
CREATE TRIGGER "run_verifications_program_live_status" AFTER UPDATE OF "status" ON "run_verifications"
FOR EACH ROW WHEN (OLD."status" IS DISTINCT FROM NEW."status")
EXECUTE FUNCTION "kitman_publish_program_run_change"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "kitman_notify_work_signal"() RETURNS trigger AS $$
BEGIN
  IF TG_TABLE_NAME IN ('step_attempts', 'work_units', 'run_verifications') THEN
    PERFORM pg_notify(
      'kitman_work_signal_fanout',
      json_build_object('workspaceId', NEW."workspace_id", 'projectId', NEW."project_id", 'workUnitId', NEW."id")::text
    );
  ELSE
    PERFORM pg_notify(
      'kitman_work_signal_fanout',
      json_build_object(
        'workspaceId', NEW."workspace_id",
        'projectId', NEW."project_id",
        'runId', CASE WHEN NEW."target_json"->>'kind' = 'run' THEN NEW."target_json"->>'id' END
      )::text
    );
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "run_verifications_work_signal"
AFTER INSERT OR UPDATE OF "status", "lease_id", "lease_runner_replica_id" ON "run_verifications"
FOR EACH ROW EXECUTE FUNCTION "kitman_notify_work_signal"();

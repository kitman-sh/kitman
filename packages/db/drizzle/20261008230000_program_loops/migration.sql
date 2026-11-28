CREATE TABLE "loop_bundles" (
	"digest" text PRIMARY KEY,
	"loop_slug" text NOT NULL,
	"manifest_json" jsonb NOT NULL,
	"bundle" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "loop_bundles_digest_check" CHECK ("digest" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "loop_bundles_manifest_object_check" CHECK (jsonb_typeof("manifest_json") = 'object')
);
--> statement-breakpoint
CREATE TABLE "run_journal_activities" (
	"run_id" text,
	"name" text,
	"attempt" integer,
	"exit_json" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "run_journal_activities_pkey" PRIMARY KEY("run_id","name","attempt")
);
--> statement-breakpoint
CREATE TABLE "run_journal_clocks" (
	"run_id" text,
	"name" text,
	"deferred_name" text NOT NULL,
	"fires_at" timestamp NOT NULL,
	"fired_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "run_journal_clocks_pkey" PRIMARY KEY("run_id","name")
);
--> statement-breakpoint
CREATE TABLE "run_journal_deferreds" (
	"run_id" text,
	"name" text,
	"exit_json" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "run_journal_deferreds_pkey" PRIMARY KEY("run_id","name")
);
--> statement-breakpoint
CREATE TABLE "work_units" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"run_id" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"payload_json" jsonb DEFAULT '{}' NOT NULL,
	"lease_owner_id" text,
	"lease_runner_replica_id" text,
	"lease_id" text,
	"fencing_token" text,
	"capacity_slot" text,
	"lease_expires_at" timestamp,
	"last_heartbeat_at" timestamp,
	"claim_idempotency_key" text,
	"lease_attempt" integer DEFAULT 0 NOT NULL,
	"settled_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "work_units_kind_check" CHECK ("kind" IN ('orchestration')),
	CONSTRAINT "work_units_status_check" CHECK ("status" IN ('active', 'suspended', 'completed', 'failed', 'canceled'))
);
--> statement-breakpoint
ALTER TABLE "loop_versions" ADD COLUMN "bundle_digest" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "deferred_name" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "options" text[];--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "free_text" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "loop_digest" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "input_json" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "output_json" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "failure_summary" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "resume_requested" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "loop_versions" ALTER COLUMN "definition_json" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "loop_bundles_slug_created_idx" ON "loop_bundles" ("loop_slug","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "questions_run_deferred_uidx" ON "questions" ("run_id","deferred_name") WHERE "deferred_name" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "run_journal_clocks_due_idx" ON "run_journal_clocks" ("fires_at") WHERE "fired_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "work_units_one_active_per_run_kind_uidx" ON "work_units" ("run_id","kind") WHERE "status" = 'active';--> statement-breakpoint
CREATE INDEX "work_units_claim_idx" ON "work_units" ("kind","project_id","created_at") WHERE "status" = 'active';--> statement-breakpoint
ALTER TABLE "loop_versions" ADD CONSTRAINT "loop_versions_bundle_digest_loop_bundles_digest_fkey" FOREIGN KEY ("bundle_digest") REFERENCES "loop_bundles"("digest") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_loop_digest_loop_bundles_digest_fkey" FOREIGN KEY ("loop_digest") REFERENCES "loop_bundles"("digest") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "run_journal_activities" ADD CONSTRAINT "run_journal_activities_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "run_journal_clocks" ADD CONSTRAINT "run_journal_clocks_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "run_journal_deferreds" ADD CONSTRAINT "run_journal_deferreds_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "work_units" ADD CONSTRAINT "work_units_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "work_units" ADD CONSTRAINT "work_units_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "work_units" ADD CONSTRAINT "work_units_lease_replica_workspace_fkey" FOREIGN KEY ("lease_runner_replica_id","workspace_id") REFERENCES "runner_replicas"("id","workspace_id");--> statement-breakpoint
ALTER TABLE "loop_versions" ADD CONSTRAINT "loop_versions_definition_or_bundle_check" CHECK (("definition_json" IS NULL) <> ("bundle_digest" IS NULL));--> statement-breakpoint
CREATE OR REPLACE FUNCTION "kitman_notify_work_signal"() RETURNS trigger AS $$
BEGIN
  IF TG_TABLE_NAME = 'step_attempts' OR TG_TABLE_NAME = 'work_units' THEN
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
CREATE TRIGGER "work_units_work_signal"
AFTER INSERT OR UPDATE OF "status", "lease_id", "lease_runner_replica_id" ON "work_units"
FOR EACH ROW EXECUTE FUNCTION "kitman_notify_work_signal"();

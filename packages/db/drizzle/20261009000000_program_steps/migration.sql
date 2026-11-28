CREATE TABLE "run_artifacts" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text,
	"run_id" text NOT NULL,
	"root_run_id" text NOT NULL,
	"step" text NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"text" text NOT NULL,
	"data_json" jsonb,
	"search" tsvector GENERATED ALWAYS AS (setweight(to_tsvector('english', "run_artifacts"."title"), 'A') || to_tsvector('english', "run_artifacts"."text")) STORED NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "granted_capabilities" text[];--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "parent_run_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "parent_deferred_name" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "repo_binding_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "branch" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "head_revision" text;--> statement-breakpoint
ALTER TABLE "step_attempts" ADD COLUMN "deferred_name" text;--> statement-breakpoint
ALTER TABLE "step_attempts" ADD COLUMN "checkout" text;--> statement-breakpoint
ALTER TABLE "step_attempts" ADD COLUMN "repo_binding_id" text;--> statement-breakpoint
ALTER TABLE "step_attempts" ADD COLUMN "branch" text;--> statement-breakpoint
ALTER TABLE "step_attempts" ADD COLUMN "base_revision" text;--> statement-breakpoint
ALTER TABLE "step_attempts" ADD COLUMN "revision" text;--> statement-breakpoint
ALTER TABLE "step_attempts" ADD COLUMN "launch_json" jsonb;--> statement-breakpoint
ALTER TABLE "step_attempts" ADD COLUMN "submitted_output_json" jsonb;--> statement-breakpoint
ALTER TABLE "work_session_updates" ADD COLUMN "step_attempt_id" text;--> statement-breakpoint
ALTER TABLE "step_attempts" ALTER COLUMN "step_snapshot_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "work_session_updates" ALTER COLUMN "session_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "work_session_updates" ALTER COLUMN "task_id" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "runs_parent_idx" ON "runs" ("parent_run_id");--> statement-breakpoint
CREATE UNIQUE INDEX "runs_parent_deferred_uidx" ON "runs" ("parent_run_id","parent_deferred_name") WHERE "parent_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "step_attempts_program_claim_idx" ON "step_attempts" ("project_id","created_at","id") WHERE "deferred_name" IS NOT NULL AND "status" = 'waiting';--> statement-breakpoint
CREATE INDEX "work_session_updates_step_attempt_idx" ON "work_session_updates" ("step_attempt_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "run_artifacts_run_step_uidx" ON "run_artifacts" ("run_id","step");--> statement-breakpoint
CREATE INDEX "run_artifacts_project_created_idx" ON "run_artifacts" ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "run_artifacts_root_run_idx" ON "run_artifacts" ("root_run_id");--> statement-breakpoint
CREATE INDEX "run_artifacts_search_idx" ON "run_artifacts" USING gin ("search");--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_parent_run_fkey" FOREIGN KEY ("parent_run_id") REFERENCES "runs"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "work_session_updates" ADD CONSTRAINT "work_session_updates_step_attempt_id_step_attempts_id_fkey" FOREIGN KEY ("step_attempt_id") REFERENCES "step_attempts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "run_artifacts" ADD CONSTRAINT "run_artifacts_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "run_artifacts" ADD CONSTRAINT "run_artifacts_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "run_artifacts" ADD CONSTRAINT "run_artifacts_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "step_attempts" ADD CONSTRAINT "step_attempts_snapshot_or_deferred_check" CHECK (("step_snapshot_id" IS NULL) <> ("deferred_name" IS NULL));--> statement-breakpoint
ALTER TABLE "work_session_updates" ADD CONSTRAINT "work_session_updates_owner_check" CHECK (("session_id" IS NOT NULL AND "task_id" IS NOT NULL) OR "step_attempt_id" IS NOT NULL);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "kitman_notify_run_settled"() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify(
    'kitman_work_signal_fanout',
    json_build_object('workspaceId', NEW."workspace_id", 'projectId', NEW."project_id", 'runId', NEW."id", 'runSettled', true)::text
  );

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "runs_settled_signal"
AFTER UPDATE OF "status" ON "runs"
FOR EACH ROW
WHEN (NEW."loop_digest" IS NOT NULL AND OLD."status" = 'running' AND NEW."status" IN ('completed', 'failed', 'canceled'))
EXECUTE FUNCTION "kitman_notify_run_settled"();

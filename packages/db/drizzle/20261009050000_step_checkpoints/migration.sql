CREATE TABLE "step_attempt_checkpoints" (
	"step_attempt_id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"run_id" text NOT NULL,
	"step_key" text NOT NULL,
	"attempt" integer NOT NULL,
	"repo_binding_id" text,
	"ref" text,
	"revision" text,
	"harness" text,
	"session_id" text,
	"session_name" text,
	"session_object_key" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "step_attempt_checkpoints_run_idx" ON "step_attempt_checkpoints" ("run_id","step_key","attempt");--> statement-breakpoint
ALTER TABLE "step_attempt_checkpoints" ADD CONSTRAINT "step_attempt_checkpoints_step_attempt_id_step_attempts_id_fkey" FOREIGN KEY ("step_attempt_id") REFERENCES "step_attempts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "step_attempt_checkpoints" ADD CONSTRAINT "step_attempt_checkpoints_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "step_attempt_checkpoints" ADD CONSTRAINT "step_attempt_checkpoints_repo_binding_id_repo_bindings_id_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "kitman_notify_session_update"() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify(
    'kitman_work_signal_fanout',
    json_build_object(
      'workspaceId', "step_attempts"."workspace_id",
      'projectId', "step_attempts"."project_id",
      'workUnitId', "step_attempts"."id",
      'sessionUpdated', true
    )::text
  )
  FROM "step_attempts"
  WHERE "step_attempts"."id" = NEW."step_attempt_id";

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "work_session_updates_work_signal"
AFTER INSERT ON "work_session_updates"
FOR EACH ROW WHEN (NEW."step_attempt_id" IS NOT NULL) EXECUTE FUNCTION "kitman_notify_session_update"();

-- A program Run's changes reach live subscribers: its status, its Steps and Questions, and what its journal and artifacts record.
CREATE OR REPLACE FUNCTION "kitman_publish_program_run_change"() RETURNS trigger AS $$
DECLARE
  "changed" jsonb := to_jsonb(NEW);
  "changed_run_id" text := CASE WHEN TG_TABLE_NAME = 'runs' THEN "changed"->>'id' ELSE "changed"->>'run_id' END;
  "step" text := coalesce("changed"->>'step_key', "changed"->>'step', "changed"->>'name');
  "run" record;
  "event_id" text := gen_random_uuid()::text;
BEGIN
  SELECT "id", "workspace_id", "project_id", "task_id", "status", "loop_digest" INTO "run" FROM "runs" WHERE "id" = "changed_run_id";

  IF NOT FOUND OR "run"."loop_digest" IS NULL THEN
    RETURN NULL;
  END IF;

  INSERT INTO "live_events" ("id", "workspace_id", "project_id", "task_id", "type", "source", "subject", "data_json")
  VALUES (
    "event_id",
    "run"."workspace_id",
    "run"."project_id",
    "run"."task_id",
    CASE WHEN TG_TABLE_NAME = 'runs' THEN 'dev.kitman.run.status.changed.v1' ELSE 'dev.kitman.run.step.changed.v1' END,
    'kitman.program_run',
    'run:' || "run"."id",
    jsonb_strip_nulls(jsonb_build_object(
      'kind', 'run',
      'operation', CASE WHEN TG_TABLE_NAME = 'runs' THEN 'status_changed' ELSE 'updated' END,
      'workspaceId', "run"."workspace_id",
      'projectId', "run"."project_id",
      'runId', "run"."id",
      'status', "run"."status",
      'stepKey', CASE WHEN TG_TABLE_NAME = 'runs' THEN NULL ELSE left("step", 160) END
    ))
  );

  PERFORM pg_notify(
    'kitman_live_event_fanout',
    json_build_object('eventId', "event_id", 'workspaceId', "run"."workspace_id")::text
  );

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "runs_program_live_insert" AFTER INSERT ON "runs"
FOR EACH ROW WHEN (NEW."loop_digest" IS NOT NULL)
EXECUTE FUNCTION "kitman_publish_program_run_change"();
--> statement-breakpoint
CREATE TRIGGER "runs_program_live_status" AFTER UPDATE OF "status" ON "runs"
FOR EACH ROW WHEN (NEW."loop_digest" IS NOT NULL AND OLD."status" IS DISTINCT FROM NEW."status")
EXECUTE FUNCTION "kitman_publish_program_run_change"();
--> statement-breakpoint
CREATE TRIGGER "step_attempts_program_live_insert" AFTER INSERT ON "step_attempts"
FOR EACH ROW WHEN (NEW."deferred_name" IS NOT NULL)
EXECUTE FUNCTION "kitman_publish_program_run_change"();
--> statement-breakpoint
CREATE TRIGGER "step_attempts_program_live_update" AFTER UPDATE OF "status", "submitted_output_json" ON "step_attempts"
FOR EACH ROW WHEN (
  NEW."deferred_name" IS NOT NULL
  AND (OLD."status" IS DISTINCT FROM NEW."status" OR OLD."submitted_output_json" IS DISTINCT FROM NEW."submitted_output_json")
)
EXECUTE FUNCTION "kitman_publish_program_run_change"();
--> statement-breakpoint
CREATE TRIGGER "questions_program_live_insert" AFTER INSERT ON "questions"
FOR EACH ROW WHEN (NEW."deferred_name" IS NOT NULL)
EXECUTE FUNCTION "kitman_publish_program_run_change"();
--> statement-breakpoint
CREATE TRIGGER "questions_program_live_status" AFTER UPDATE OF "status" ON "questions"
FOR EACH ROW WHEN (NEW."deferred_name" IS NOT NULL AND OLD."status" IS DISTINCT FROM NEW."status")
EXECUTE FUNCTION "kitman_publish_program_run_change"();
--> statement-breakpoint
CREATE TRIGGER "run_journal_activities_program_live" AFTER INSERT ON "run_journal_activities"
FOR EACH ROW EXECUTE FUNCTION "kitman_publish_program_run_change"();
--> statement-breakpoint
CREATE TRIGGER "run_journal_deferreds_program_live" AFTER INSERT ON "run_journal_deferreds"
FOR EACH ROW EXECUTE FUNCTION "kitman_publish_program_run_change"();
--> statement-breakpoint
CREATE TRIGGER "run_artifacts_program_live" AFTER INSERT ON "run_artifacts"
FOR EACH ROW EXECUTE FUNCTION "kitman_publish_program_run_change"();

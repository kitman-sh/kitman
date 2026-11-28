-- A Run's Step changes publish one live event per transaction. Its consumers refetch the Run by its id, and a deferred
-- trigger reads the Run at commit, so the StepAttempt, deferred, journal and Question rows one transaction changes
-- each repeated the same Run; settling a Step wrote two. Run status changes still publish each.
CREATE OR REPLACE FUNCTION public.kitman_publish_program_run_change()
 RETURNS trigger
 LANGUAGE plpgsql
AS $$
DECLARE
  "changed" jsonb := to_jsonb(NEW);
  "changed_run_id" text := CASE WHEN TG_TABLE_NAME = 'runs' THEN "changed"->>'id' ELSE "changed"->>'run_id' END;
  "step" text := coalesce("changed"->>'step_key', "changed"->>'step', "changed"->>'name');
  "run" record;
  "event_id" text := gen_random_uuid()::text;
  "published" text := '';
BEGIN
  IF TG_TABLE_NAME <> 'runs' THEN
    "published" := coalesce(current_setting('kitman.live_run_steps', true), '');

    IF position(' ' || "changed_run_id" || ' ' IN "published") > 0 THEN
      RETURN NULL;
    END IF;
  END IF;

  SELECT "id", "workspace_id", "project_id", "task_id", "status", "package_bundle_digest" INTO "run" FROM "runs" WHERE "id" = "changed_run_id";

  IF NOT FOUND OR "run"."package_bundle_digest" IS NULL THEN
    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME <> 'runs' THEN
    PERFORM set_config('kitman.live_run_steps', "published" || ' ' || "changed_run_id" || ' ', true);
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('kitman.live_events.commit_order', 0));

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
$$;

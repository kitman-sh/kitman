-- Trigger-written live events take the commit lock every live_events writer holds until commit, so cursors commit in order.
CREATE OR REPLACE FUNCTION public.kitman_publish_notification()
 RETURNS trigger
 LANGUAGE plpgsql
AS $$
DECLARE
  "event_id" text := gen_random_uuid()::text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('kitman.live_events.commit_order', 0));

  INSERT INTO "live_events" ("id", "workspace_id", "recipient_user_id", "type", "source", "subject", "data_json", "invalidation_keys")
  VALUES (
    "event_id",
    NEW."workspace_id",
    NEW."recipient_user_id",
    CASE WHEN TG_OP = 'INSERT' THEN 'dev.kitman.notification.created.v1' ELSE 'dev.kitman.notification.updated.v1' END,
    'kitman.notification',
    'notification:' || NEW."id",
    jsonb_build_object(
      'kind', 'notification',
      'operation', CASE WHEN TG_OP = 'INSERT' THEN 'created' ELSE 'updated' END,
      'workspaceId', NEW."workspace_id",
      'notificationId', NEW."id",
      'notificationKind', NEW."kind"
    ),
    jsonb_build_array('inbox:' || NEW."recipient_user_id")
  );

  PERFORM pg_notify(
    'kitman_live_event_fanout',
    json_build_object('eventId', "event_id", 'workspaceId', NEW."workspace_id")::text
  );

  RETURN NULL;
END;
$$;
--> statement-breakpoint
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
BEGIN
  SELECT "id", "workspace_id", "project_id", "task_id", "status", "package_bundle_digest" INTO "run" FROM "runs" WHERE "id" = "changed_run_id";

  IF NOT FOUND OR "run"."package_bundle_digest" IS NULL THEN
    RETURN NULL;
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

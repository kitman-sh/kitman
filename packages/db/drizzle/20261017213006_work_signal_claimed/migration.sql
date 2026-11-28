-- A claim takes a new lease and keeps the row's status; its signal says so, since it makes nothing claimable.
CREATE OR REPLACE FUNCTION "kitman_notify_work_signal"() RETURNS trigger AS $$
BEGIN
  IF TG_TABLE_NAME IN ('step_attempts', 'work_units', 'run_verifications') THEN
    PERFORM pg_notify(
      'kitman_work_signal_fanout',
      json_build_object(
        'workspaceId', NEW."workspace_id",
        'projectId', NEW."project_id",
        'workUnitId', NEW."id",
        'claimed', TG_OP = 'UPDATE'
          AND NEW."lease_id" IS NOT NULL
          AND NEW."lease_id" IS DISTINCT FROM OLD."lease_id"
          AND NEW."status" = OLD."status"
      )::text
    );
  ELSIF TG_TABLE_NAME = 'run_messages' THEN
    IF NEW."recipient_json"->>'kind' = 'step_attempt' AND NEW."delivery" = 'queued' THEN
      PERFORM pg_notify(
        'kitman_work_signal_fanout',
        json_build_object(
          'workspaceId', NEW."workspace_id",
          'projectId', NEW."project_id",
          'workUnitId', NEW."recipient_json"->>'id'
        )::text
      );
    END IF;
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

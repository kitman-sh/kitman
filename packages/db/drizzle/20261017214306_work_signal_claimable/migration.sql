-- A claim reads only the row, its Run and the Runner's reach, so a row's change can make work claimable only by
-- arriving or turning claimable (active or waiting), or by losing its lease. Claims, completions and steers say they
-- cannot, and wake no idle replica; the replica holding the row still checks it.
CREATE OR REPLACE FUNCTION "kitman_notify_work_signal"() RETURNS trigger AS $$
BEGIN
  IF TG_TABLE_NAME IN ('step_attempts', 'work_units', 'run_verifications') THEN
    PERFORM pg_notify(
      'kitman_work_signal_fanout',
      json_build_object(
        'workspaceId', NEW."workspace_id",
        'projectId', NEW."project_id",
        'workUnitId', NEW."id",
        'claimable', NEW."status" IN ('active', 'waiting')
          AND (
            TG_OP = 'INSERT'
            OR NEW."status" IS DISTINCT FROM OLD."status"
            OR (NEW."lease_id" IS NULL AND OLD."lease_id" IS NOT NULL)
          )
      )::text
    );
  ELSIF TG_TABLE_NAME = 'run_messages' THEN
    IF NEW."recipient_json"->>'kind' = 'step_attempt' AND NEW."delivery" = 'queued' THEN
      PERFORM pg_notify(
        'kitman_work_signal_fanout',
        json_build_object(
          'workspaceId', NEW."workspace_id",
          'projectId', NEW."project_id",
          'workUnitId', NEW."recipient_json"->>'id',
          'claimable', false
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

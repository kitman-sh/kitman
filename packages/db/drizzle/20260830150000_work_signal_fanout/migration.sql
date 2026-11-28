CREATE OR REPLACE FUNCTION "kitman_notify_waiting_step_attempt"() RETURNS trigger AS $$
BEGIN
  IF NEW."status" = 'waiting' AND (TG_OP = 'INSERT' OR OLD."status" IS DISTINCT FROM 'waiting') THEN
    PERFORM pg_notify(
      'kitman_work_signal_fanout',
      json_build_object('workspaceId', NEW."workspace_id", 'projectId', NEW."project_id")::text
    );
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "step_attempts_work_signal_notify"
AFTER INSERT OR UPDATE OF "status" ON "step_attempts"
FOR EACH ROW EXECUTE FUNCTION "kitman_notify_waiting_step_attempt"();

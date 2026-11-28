-- Wake Runners over their RPC signal stream: a StepAttempt offered, re-leased or settled, or a control command issued.
-- Notifications are hints; claims and leases stay authoritative in their transactions.
CREATE OR REPLACE FUNCTION "kitman_notify_work_signal"() RETURNS trigger AS $$
BEGIN
  IF TG_TABLE_NAME = 'step_attempts' THEN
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
CREATE TRIGGER "step_attempts_work_signal"
AFTER INSERT OR UPDATE OF "status", "lease_id", "lease_runner_replica_id" ON "step_attempts"
FOR EACH ROW EXECUTE FUNCTION "kitman_notify_work_signal"();
--> statement-breakpoint
CREATE TRIGGER "control_commands_work_signal"
AFTER INSERT ON "control_commands"
FOR EACH ROW EXECUTE FUNCTION "kitman_notify_work_signal"();

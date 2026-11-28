-- A judge may checkpoint and settle after its Run did; Runners sweep settled checkpoints when told a Run settled, so
-- the judge settling tells them again. The payload is the Run's own, so a transaction that settles both sends one.
CREATE OR REPLACE FUNCTION "kitman_notify_checkpointed_attempt_settled"() RETURNS trigger AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "step_attempt_checkpoints" WHERE "step_attempt_id" = NEW."id") THEN
    PERFORM pg_notify(
      'kitman_work_signal_fanout',
      json_build_object('workspaceId', "runs"."workspace_id", 'projectId', "runs"."project_id", 'runId', "runs"."id", 'runSettled', true)::text
    )
    FROM "runs"
    WHERE "runs"."id" = NEW."run_id" AND "runs"."status" IN ('completed', 'failed', 'canceled');
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "step_attempts_checkpointed_settled_signal" AFTER UPDATE OF "status" ON "step_attempts"
FOR EACH ROW WHEN (OLD."status" NOT IN ('completed', 'failed', 'canceled') AND NEW."status" IN ('completed', 'failed', 'canceled'))
EXECUTE FUNCTION "kitman_notify_checkpointed_attempt_settled"();

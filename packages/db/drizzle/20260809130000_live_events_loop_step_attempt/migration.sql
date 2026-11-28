UPDATE "live_events" event
SET "agent_run_id" = map."loop_step_attempt_id"
FROM "agent_run_cutover_map" map
WHERE event."agent_run_id" = map."agent_run_id";

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "live_events" event
    WHERE event."agent_run_id" IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM "loop_step_attempts" attempt WHERE attempt."id" = event."agent_run_id")
  ) THEN RAISE EXCEPTION 'LiveEvent AgentRun cutover mapping is incomplete'; END IF;
END $$;

ALTER TABLE "live_events" RENAME COLUMN "agent_run_id" TO "loop_step_attempt_id";
ALTER INDEX "live_events_agent_run_created_idx" RENAME TO "live_events_loop_step_attempt_created_idx";

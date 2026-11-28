ALTER TABLE "context_feedback"
  DROP CONSTRAINT IF EXISTS "context_feedback_agent_run_id_agent_runs_id_fk";

DO $$
DECLARE dependency record;
BEGIN
  FOR dependency IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.context_feedback'::regclass
      AND contype = 'f' AND confrelid = 'public.agent_runs'::regclass
  LOOP
    EXECUTE format('ALTER TABLE public.context_feedback DROP CONSTRAINT %I', dependency.conname);
  END LOOP;
END $$;

UPDATE "context_feedback" feedback
SET "agent_run_id" = map."loop_step_attempt_id"
FROM "agent_run_cutover_map" map
WHERE feedback."agent_run_id" = map."agent_run_id";

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "context_feedback" feedback
    WHERE feedback."agent_run_id" IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM "loop_step_attempts" attempt WHERE attempt."id" = feedback."agent_run_id")
  ) THEN RAISE EXCEPTION 'ContextFeedback AgentRun cutover mapping is incomplete'; END IF;
END $$;

ALTER TABLE "context_feedback" RENAME COLUMN "agent_run_id" TO "loop_step_attempt_id";
ALTER INDEX "context_feedback_agent_run_id_idx" RENAME TO "context_feedback_loop_step_attempt_id_idx";

ALTER TABLE "context_feedback"
  ADD CONSTRAINT "context_feedback_loop_step_attempt_id_loop_step_attempts_id_fk"
  FOREIGN KEY ("loop_step_attempt_id") REFERENCES "loop_step_attempts"("id") ON DELETE SET NULL;

ALTER TABLE "change_requests"
  DROP CONSTRAINT IF EXISTS "change_requests_agent_run_id_agent_runs_id_fk",
  DROP CONSTRAINT IF EXISTS "change_requests_agent_run_project_fkey",
  DROP CONSTRAINT IF EXISTS "change_requests_agent_run_task_fkey";

ALTER TABLE "change_request_reviews"
  DROP CONSTRAINT IF EXISTS "change_request_reviews_agent_run_id_agent_runs_id_fk",
  DROP CONSTRAINT IF EXISTS "change_request_reviews_agent_run_project_fkey",
  DROP CONSTRAINT IF EXISTS "change_request_reviews_agent_run_task_fkey";

DO $$
DECLARE dependency record;
BEGIN
  FOR dependency IN
    SELECT conrelid::regclass AS relation_name, conname
    FROM pg_constraint
    WHERE contype = 'f' AND confrelid = 'public.agent_runs'::regclass
      AND conrelid IN ('public.change_requests'::regclass, 'public.change_request_reviews'::regclass)
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', dependency.relation_name, dependency.conname);
  END LOOP;
END $$;

UPDATE "change_requests" request
SET "agent_run_id" = map."loop_step_attempt_id"
FROM "agent_run_cutover_map" map
WHERE request."agent_run_id" = map."agent_run_id";

UPDATE "change_request_reviews" review
SET "agent_run_id" = map."loop_step_attempt_id"
FROM "agent_run_cutover_map" map
WHERE review."agent_run_id" = map."agent_run_id";

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "change_requests" request
    WHERE NOT EXISTS (SELECT 1 FROM "loop_step_attempts" attempt
      WHERE attempt."id" = request."agent_run_id" AND attempt."project_id" = request."project_id" AND attempt."task_id" = request."task_id")
  ) THEN RAISE EXCEPTION 'ChangeRequest AgentRun cutover mapping is incomplete or out of scope'; END IF;
  IF EXISTS (
    SELECT 1 FROM "change_request_reviews" review
    WHERE review."agent_run_id" IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM "loop_step_attempts" attempt
        WHERE attempt."id" = review."agent_run_id" AND attempt."project_id" = review."project_id" AND attempt."task_id" = review."task_id")
  ) THEN RAISE EXCEPTION 'ChangeRequestReview AgentRun cutover mapping is incomplete or out of scope'; END IF;
END $$;

ALTER TABLE "change_requests" RENAME COLUMN "agent_run_id" TO "loop_step_attempt_id";
ALTER INDEX "change_requests_agent_run_id_idx" RENAME TO "change_requests_loop_step_attempt_id_idx";

ALTER TABLE "change_requests"
  ADD CONSTRAINT "change_requests_loop_step_attempt_id_loop_step_attempts_id_fk"
    FOREIGN KEY ("loop_step_attempt_id") REFERENCES "loop_step_attempts"("id"),
  ADD CONSTRAINT "change_requests_loop_step_attempt_project_fkey"
    FOREIGN KEY ("loop_step_attempt_id", "project_id") REFERENCES "loop_step_attempts"("id", "project_id"),
  ADD CONSTRAINT "change_requests_loop_step_attempt_task_fkey"
    FOREIGN KEY ("loop_step_attempt_id", "task_id") REFERENCES "loop_step_attempts"("id", "task_id");

ALTER TABLE "change_request_reviews" RENAME COLUMN "agent_run_id" TO "loop_step_attempt_id";
ALTER INDEX "change_request_reviews_agent_run_id_idx" RENAME TO "change_request_reviews_loop_step_attempt_id_idx";

ALTER TABLE "change_request_reviews"
  ADD CONSTRAINT "change_request_reviews_loop_step_attempt_id_loop_step_attempts_id_fk"
    FOREIGN KEY ("loop_step_attempt_id") REFERENCES "loop_step_attempts"("id") ON DELETE SET NULL,
  ADD CONSTRAINT "change_request_reviews_loop_step_attempt_project_fkey"
    FOREIGN KEY ("loop_step_attempt_id", "project_id") REFERENCES "loop_step_attempts"("id", "project_id"),
  ADD CONSTRAINT "change_request_reviews_loop_step_attempt_task_fkey"
    FOREIGN KEY ("loop_step_attempt_id", "task_id") REFERENCES "loop_step_attempts"("id", "task_id");

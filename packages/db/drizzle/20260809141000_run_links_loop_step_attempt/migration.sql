ALTER TABLE "run_links" DISABLE TRIGGER "run_links_immutable_trg";

ALTER TABLE "run_links"
  DROP CONSTRAINT "run_links_run_kind_check";

UPDATE "run_links" link
SET
  "parent_run_kind" = CASE WHEN link."parent_run_kind" = 'agent_run' THEN 'loop_step_attempt' ELSE link."parent_run_kind" END,
  "parent_run_id" = CASE WHEN link."parent_run_kind" = 'agent_run'
    THEN (SELECT map."loop_step_attempt_id" FROM "agent_run_cutover_map" map WHERE map."agent_run_id" = link."parent_run_id")
    ELSE link."parent_run_id" END,
  "child_run_kind" = CASE WHEN link."child_run_kind" = 'agent_run' THEN 'loop_step_attempt' ELSE link."child_run_kind" END,
  "child_run_id" = CASE WHEN link."child_run_kind" = 'agent_run'
    THEN (SELECT map."loop_step_attempt_id" FROM "agent_run_cutover_map" map WHERE map."agent_run_id" = link."child_run_id")
    ELSE link."child_run_id" END,
  "root_run_id" = COALESCE(
    (SELECT map."loop_run_id" FROM "agent_run_cutover_map" map WHERE map."agent_run_id" = link."root_run_id"),
    link."root_run_id"
  )
WHERE link."parent_run_kind" = 'agent_run' OR link."child_run_kind" = 'agent_run';

ALTER TABLE "run_links" ENABLE TRIGGER "run_links_immutable_trg";

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "run_links" WHERE "parent_run_kind" = 'agent_run' OR "child_run_kind" = 'agent_run') THEN
    RAISE EXCEPTION 'RunLink AgentRun cutover mapping is incomplete';
  END IF;
END $$;

ALTER TABLE "run_links"
  ADD CONSTRAINT "run_links_run_kind_check"
  CHECK (
    "parent_run_kind" IN ('loop_run', 'loop_step_attempt')
    AND "child_run_kind" IN ('loop_run', 'loop_step_attempt')
  );

DO $$
BEGIN
  IF (SELECT count(*) FROM "agent_runs") <> (SELECT count(*) FROM "agent_run_cutover_map")
    OR (SELECT count(*) FROM "agent_runs") <> (SELECT count(*) FROM "loop_step_attempt_history" WHERE "kind" = 'agent_run')
    OR COALESCE((SELECT sum("command_count") FROM "agent_run_cutover_map"), 0) <> (SELECT count(*) FROM "loop_step_attempt_history" WHERE "kind" = 'command')
    OR EXISTS (
      SELECT 1 FROM "agent_run_cutover_map" map
      LEFT JOIN "loop_runs" run ON run."id" = map."loop_run_id"
      LEFT JOIN "loop_step_attempts" attempt ON attempt."id" = map."loop_step_attempt_id"
      WHERE run."id" IS NULL OR attempt."id" IS NULL
    ) THEN
    RAISE EXCEPTION 'AgentRun cutover verification failed before legacy removal';
  END IF;
END $$;

-- Historical databases may retain differently named pre-rename FK objects.
-- Remove only the three verified dependent constraints; anything else is an
-- unknown dependency and must stop the cutover instead of being cascaded.
DO $$
DECLARE dependency record;
BEGIN
  FOR dependency IN
    SELECT conrelid::regclass AS relation_name, conname
    FROM pg_constraint
    WHERE contype = 'f' AND confrelid = 'public.agent_runs'::regclass
  LOOP
    IF dependency.relation_name::text NOT IN ('context_feedback', 'change_requests', 'change_request_reviews') THEN
      RAISE EXCEPTION 'Unexpected AgentRun foreign key dependency: %.%', dependency.relation_name, dependency.conname;
    END IF;
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', dependency.relation_name, dependency.conname);
  END LOOP;
END $$;

DROP TABLE "agent_runs";
DROP TABLE "agent_run_cutover_map";

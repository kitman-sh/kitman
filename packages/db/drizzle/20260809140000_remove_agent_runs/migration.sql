DO $$
BEGIN
  IF (SELECT count(*) FROM "agent_runs") <> (SELECT count(*) FROM "agent_run_cutover_map")
    OR (SELECT count(*) FROM "agent_runs") <> (SELECT count(*) FROM "loop_step_attempt_history" WHERE "kind" = 'agent_run')
    OR EXISTS (
      SELECT 1 FROM "agent_run_cutover_map" map
      LEFT JOIN "loop_runs" run ON run."id" = map."loop_run_id"
      LEFT JOIN "loop_step_attempts" attempt ON attempt."id" = map."loop_step_attempt_id"
      WHERE run."id" IS NULL OR attempt."id" IS NULL
    ) THEN
    RAISE EXCEPTION 'AgentRun cutover verification failed before legacy removal';
  END IF;
END $$;

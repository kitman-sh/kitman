-- Keep a deterministic cutover map until every dependent reference has been
-- rewritten.  Never equate legacy and canonical IDs: their namespaces are
-- unrelated.
CREATE TABLE "agent_run_cutover_map" (
  "agent_run_id" text PRIMARY KEY,
  "loop_run_id" text NOT NULL UNIQUE,
  "loop_step_attempt_id" text NOT NULL UNIQUE,
  "command_count" integer NOT NULL
);

CREATE TABLE "loop_step_attempt_history" (
  "id" text PRIMARY KEY,
  "workspace_id" text NOT NULL,
  "project_id" text NOT NULL REFERENCES "projects"("id") ON DELETE RESTRICT,
  "task_id" text NOT NULL REFERENCES "tasks"("id") ON DELETE RESTRICT,
  "loop_run_id" text NOT NULL REFERENCES "loop_runs"("id") ON DELETE RESTRICT,
  "loop_step_attempt_id" text NOT NULL REFERENCES "loop_step_attempts"("id") ON DELETE RESTRICT,
  "kind" text NOT NULL,
  "source_id" text NOT NULL,
  "payload_json" jsonb NOT NULL,
  "occurred_at" timestamp NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "loop_step_attempt_history_payload_object_check" CHECK (jsonb_typeof("payload_json") = 'object'),
  CONSTRAINT "loop_step_attempt_history_kind_check" CHECK ("kind" IN ('agent_run', 'command')),
  UNIQUE ("kind", "source_id")
);

-- A legacy run can be represented safely only when its immutable task/session
-- scope has a pinned Loop and an immutable first step snapshot.  Stop rather
-- than inventing a scope or silently dropping its audit trail.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "agent_runs" run
    LEFT JOIN "tasks" task
      ON task."id" = run."task_id"
     AND task."workspace_id" = run."workspace_id"
     AND task."project_id" = run."project_id"
    LEFT JOIN "work_sessions" session
      ON session."id" = run."session_id" AND session."task_id" = run."task_id"
    LEFT JOIN "task_loop_bindings" binding
      ON binding."task_id" = run."task_id"
     AND binding."workspace_id" = run."workspace_id"
     AND binding."project_id" = run."project_id"
     AND binding."status" = 'active'
    LEFT JOIN LATERAL (
      SELECT snapshot."id"
      FROM "step_snapshots" snapshot
      WHERE snapshot."loop_id" = binding."loop_id"
        AND snapshot."loop_version_id" = binding."loop_version_id"
      ORDER BY snapshot."sequence", snapshot."id"
      LIMIT 1
    ) snapshot ON true
    WHERE task."id" IS NULL OR session."id" IS NULL OR binding."id" IS NULL OR snapshot."id" IS NULL
  ) THEN
    RAISE EXCEPTION 'AgentRun cutover requires a scoped Task, Session, active Loop binding, and StepSnapshot';
  END IF;
END $$;

INSERT INTO "agent_run_cutover_map" ("agent_run_id", "loop_run_id", "loop_step_attempt_id", "command_count")
SELECT run."id", 'legacy-loop-run:' || run."id", 'legacy-loop-step-attempt:' || run."id",
  (SELECT count(*) FROM "agent_run_commands" command WHERE command."agent_run_id" = run."id")
FROM "agent_runs" run;

INSERT INTO "loop_runs" (
  "id", "workspace_id", "project_id", "task_id", "session_id", "loop_id", "loop_version_id", "resource_version", "claimable",
  "status", "trigger_json", "state_json", "started_at", "completed_at", "created_at", "updated_at"
)
SELECT map."loop_run_id", run."workspace_id", run."project_id", run."task_id", run."session_id",
  binding."loop_id", binding."loop_version_id", 1, false,
  CASE run."status"
    WHEN 'pending' THEN 'pending' WHEN 'claimed' THEN 'running' WHEN 'running' THEN 'running'
    WHEN 'blocked' THEN 'blocked' WHEN 'completed' THEN 'completed' WHEN 'failed' THEN 'failed'
    WHEN 'canceled' THEN 'canceled' ELSE 'expired' END,
  jsonb_build_object('kind', 'legacy_agent_run_cutover', 'agentRunId', run."id"),
  jsonb_build_object('legacyAgentRun', jsonb_build_object(
    'runtimeKind', run."runtime_kind", 'runtimeLabel', run."runtime_label",
    'runtimeMetadata', run."runtime_metadata_json", 'modelMetadata', run."model_metadata_json",
    'agentIdentityId', run."agent_identity_id")),
  run."created_at",
  CASE WHEN run."status" IN ('completed', 'failed', 'canceled', 'expired') THEN run."updated_at" END,
  run."created_at", run."updated_at"
FROM "agent_runs" run
JOIN "agent_run_cutover_map" map ON map."agent_run_id" = run."id"
JOIN "task_loop_bindings" binding ON binding."task_id" = run."task_id" AND binding."status" = 'active';

INSERT INTO "loop_step_attempts" (
  "id", "workspace_id", "project_id", "task_id", "session_id", "loop_run_id", "loop_id", "loop_version_id",
  "step_snapshot_id", "step_key", "sequence", "required", "attempt", "status", "input_manifest_json",
  "execution_json", "output_json", "failure_summary", "review_evidence_json", "started_at", "completed_at", "created_at", "updated_at"
)
SELECT map."loop_step_attempt_id", run."workspace_id", run."project_id", run."task_id", run."session_id", map."loop_run_id",
  binding."loop_id", binding."loop_version_id", snapshot."id", 'legacy-agent-run:' || run."id", snapshot."sequence", snapshot."required", 1,
  CASE run."status"
    WHEN 'pending' THEN 'pending' WHEN 'claimed' THEN 'running' WHEN 'running' THEN 'running'
    WHEN 'blocked' THEN 'blocked' WHEN 'completed' THEN 'completed' WHEN 'failed' THEN 'failed'
    WHEN 'canceled' THEN 'canceled' ELSE 'canceled' END,
  jsonb_build_object('legacyAgentRunId', run."id"),
  jsonb_build_object('legacyAgentRunId', run."id", 'runtimeKind', run."runtime_kind", 'runtimeMetadata', run."runtime_metadata_json", 'modelMetadata', run."model_metadata_json"),
  CASE WHEN run."status" = 'completed' THEN jsonb_build_object('legacyAgentRunId', run."id") END,
  CASE WHEN run."status" = 'failed' THEN 'Migrated legacy AgentRun failure' END,
  '[]'::jsonb, run."created_at",
  CASE WHEN run."status" IN ('completed', 'failed', 'canceled', 'expired') THEN run."updated_at" END,
  run."created_at", run."updated_at"
FROM "agent_runs" run
JOIN "agent_run_cutover_map" map ON map."agent_run_id" = run."id"
JOIN "task_loop_bindings" binding ON binding."task_id" = run."task_id" AND binding."status" = 'active'
JOIN LATERAL (
  SELECT * FROM "step_snapshots" snapshot
  WHERE snapshot."loop_id" = binding."loop_id" AND snapshot."loop_version_id" = binding."loop_version_id"
  ORDER BY snapshot."sequence", snapshot."id" LIMIT 1
) snapshot ON true;

INSERT INTO "loop_step_attempt_history" (
  "id", "workspace_id", "project_id", "task_id", "loop_run_id", "loop_step_attempt_id", "kind", "source_id", "payload_json", "occurred_at", "created_at"
)
SELECT 'legacy-agent-run-history:' || run."id", run."workspace_id", run."project_id", run."task_id", map."loop_run_id", map."loop_step_attempt_id",
  'agent_run', run."id", to_jsonb(run), run."created_at", run."created_at"
FROM "agent_runs" run JOIN "agent_run_cutover_map" map ON map."agent_run_id" = run."id";

INSERT INTO "loop_step_attempt_history" (
  "id", "workspace_id", "project_id", "task_id", "loop_run_id", "loop_step_attempt_id", "kind", "source_id", "payload_json", "occurred_at", "created_at"
)
SELECT 'legacy-agent-run-command-history:' || command."id", command."workspace_id", command."project_id", command."task_id", map."loop_run_id", map."loop_step_attempt_id",
  'command', command."id", to_jsonb(command), command."created_at", command."created_at"
FROM "agent_run_commands" command JOIN "agent_run_cutover_map" map ON map."agent_run_id" = command."agent_run_id";

DO $$
BEGIN
  IF (SELECT count(*) FROM "agent_runs") <> (SELECT count(*) FROM "agent_run_cutover_map")
    OR (SELECT count(*) FROM "agent_runs") <> (SELECT count(*) FROM "loop_step_attempt_history" WHERE "kind" = 'agent_run')
    OR (SELECT sum("command_count") FROM "agent_run_cutover_map") <> (SELECT count(*) FROM "loop_step_attempt_history" WHERE "kind" = 'command') THEN
    RAISE EXCEPTION 'AgentRun cutover verification failed';
  END IF;
END $$;

DROP TABLE "agent_run_commands";

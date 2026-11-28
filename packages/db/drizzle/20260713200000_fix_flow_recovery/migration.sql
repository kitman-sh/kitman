ALTER TABLE "workflow_runs"
  ADD COLUMN IF NOT EXISTS "resource_version" integer NOT NULL DEFAULT 1;

ALTER TABLE "workflow_run_step_states"
  ADD COLUMN IF NOT EXISTS "fix_flow_json" jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'workflow_runs_resource_version_check'
  ) THEN
    ALTER TABLE "workflow_runs"
      ADD CONSTRAINT "workflow_runs_resource_version_check"
      CHECK ("resource_version" > 0);
  END IF;
END
$$;

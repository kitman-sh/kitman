ALTER TABLE "agent_runs"
  ADD COLUMN IF NOT EXISTS "execution_routing_json" jsonb DEFAULT '{"mode":"background"}'::jsonb NOT NULL;

ALTER TABLE "workflow_runs"
  ADD COLUMN IF NOT EXISTS "execution_routing_json" jsonb DEFAULT '{"mode":"background"}'::jsonb NOT NULL;

ALTER TABLE "agent_runs"
  ADD COLUMN IF NOT EXISTS "waiting_reason" text;

UPDATE "agent_runs"
SET "execution_routing_json" = '{"mode":"background"}'::jsonb
WHERE "execution_routing_json" IS NULL;

UPDATE "workflow_runs"
SET "execution_routing_json" = '{"mode":"background"}'::jsonb
WHERE "execution_routing_json" IS NULL;

ALTER TABLE "agent_runs"
  ADD CONSTRAINT "agent_runs_execution_routing_shape_check"
  CHECK (
    jsonb_typeof("execution_routing_json") = 'object' AND
    (
      (
        "execution_routing_json"->>'mode' = 'background' AND
        ("execution_routing_json" - 'mode' - 'requestedByUserId') = '{}'::jsonb
      ) OR
      (
        "execution_routing_json"->>'mode' = 'foreground' AND
        "execution_routing_json"->>'requestedByUserId' IS NOT NULL AND
        "execution_routing_json"->>'targetPersonalRunnerId' IS NOT NULL AND
        "execution_routing_json"->>'interaction' = 'observable' AND
        ("execution_routing_json" - 'mode' - 'requestedByUserId' - 'targetPersonalRunnerId' - 'interaction') = '{}'::jsonb
      )
    )
  );

ALTER TABLE "workflow_runs"
  ADD CONSTRAINT "workflow_runs_execution_routing_shape_check"
  CHECK (
    jsonb_typeof("execution_routing_json") = 'object' AND
    (
      (
        "execution_routing_json"->>'mode' = 'background' AND
        ("execution_routing_json" - 'mode' - 'requestedByUserId') = '{}'::jsonb
      ) OR
      (
        "execution_routing_json"->>'mode' = 'foreground' AND
        "execution_routing_json"->>'requestedByUserId' IS NOT NULL AND
        "execution_routing_json"->>'targetPersonalRunnerId' IS NOT NULL AND
        "execution_routing_json"->>'interaction' = 'observable' AND
        ("execution_routing_json" - 'mode' - 'requestedByUserId' - 'targetPersonalRunnerId' - 'interaction') = '{}'::jsonb
      )
    )
  );

ALTER TABLE "agent_runs"
  ADD CONSTRAINT "agent_runs_waiting_reason_check"
  CHECK ("waiting_reason" IS NULL OR "waiting_reason" = 'waiting_for_personal_runner');

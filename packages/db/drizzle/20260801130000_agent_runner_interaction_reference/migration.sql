ALTER TABLE "agent_runs"
  ADD COLUMN IF NOT EXISTS "interaction_reference_json" jsonb;

ALTER TABLE "agent_runs"
  ADD CONSTRAINT "agent_runs_interaction_reference_shape_check"
  CHECK (
    "interaction_reference_json" IS NULL OR
    (
      jsonb_typeof("interaction_reference_json") = 'object' AND
      "interaction_reference_json"->>'backend' = 'herdr' AND
      "interaction_reference_json"->>'interactionRef' ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,239}$' AND
      ("interaction_reference_json" - 'backend' - 'interactionRef') = '{}'::jsonb
    )
  );

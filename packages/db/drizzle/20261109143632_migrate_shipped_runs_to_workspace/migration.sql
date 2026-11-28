-- Official Kits now belong to a Workspace; keep each Run's pinned code and execution state.
UPDATE "runs" SET "loop_layer" = 'workspace' WHERE "loop_layer" = 'shipped';--> statement-breakpoint
UPDATE "runs" SET "kit_pins" = (
  SELECT jsonb_agg(
    CASE WHEN pin->>'layer' = 'shipped' THEN jsonb_set(pin, '{layer}', '"workspace"'::jsonb) ELSE pin END
    ORDER BY position
  )
  FROM jsonb_array_elements("runs"."kit_pins") WITH ORDINALITY AS pins(pin, position)
)
WHERE "kit_pins" @> '[{"layer":"shipped"}]'::jsonb;

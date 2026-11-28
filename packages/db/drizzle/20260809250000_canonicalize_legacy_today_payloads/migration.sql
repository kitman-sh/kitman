UPDATE "today_projection_occurrences"
SET
  "source_adapter" = 'attention',
  "occurrence_json" = jsonb_set(
    jsonb_set(
      jsonb_set(
        jsonb_set(
          jsonb_set(
            jsonb_set(
              "occurrence_json",
              '{contractVersion}',
              '"today-projection.v1"'::jsonb
            ),
            '{reasonCode}',
            '"attention_task"'::jsonb
          ),
          '{source,contractVersion}',
          '"attention.v1"'::jsonb
        ),
        '{source,adapter}',
        '"attention"'::jsonb
      ),
      '{source,reasonCode}',
      '"attention_task"'::jsonb
    ),
    '{source,evidencePath}',
    to_jsonb('/today?attention=' || ("occurrence_json"#>>'{source,id}'))
  )
WHERE "source_adapter" = 'dashboard_attention'
  AND "occurrence_json"->>'contractVersion' = 'inbox.v1';

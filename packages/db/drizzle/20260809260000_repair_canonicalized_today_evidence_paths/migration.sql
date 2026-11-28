UPDATE "today_projection_occurrences"
SET "occurrence_json" = jsonb_set(
  "occurrence_json",
  '{source,evidencePath}',
  to_jsonb('/today?attention=' || ("occurrence_json"#>>'{source,id}'))
)
WHERE "source_adapter" = 'attention'
  AND "occurrence_json"->'source'->>'dedupeKey' LIKE 'dashboard:%';

-- Built-in Bug, Feature, and Incident profiles no longer require acceptance criteria up front.
UPDATE "task_profiles"
SET "required_fields_json" = '["title"]'::jsonb, "updated_at" = now()
WHERE "key" IN ('bug', 'feature', 'incident')
  AND "required_fields_json" = '["title", "acceptanceCriteria"]'::jsonb;

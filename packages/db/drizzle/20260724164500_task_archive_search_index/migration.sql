DROP INDEX IF EXISTS "tasks_project_archived_updated_idx";

CREATE INDEX "tasks_project_archived_created_idx"
ON "tasks" ("project_id", "status", "created_at" DESC, "id");

CREATE INDEX "tasks_archive_search_idx"
ON "tasks" USING GIN (
  to_tsvector(
    'simple',
    coalesce("title", '') || ' ' ||
    coalesce("description", '') || ' ' ||
    coalesce("source_external_id", '') || ' ' ||
    coalesce("source_url", '') || ' ' ||
    coalesce("tags_json"::text, '')
  )
)
WHERE "status" = 'archived';

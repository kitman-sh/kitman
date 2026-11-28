DROP INDEX IF EXISTS "tasks_project_updated_snapshot_idx";

CREATE INDEX "tasks_project_updated_snapshot_idx"
ON "tasks" ("project_id", "updated_at" DESC, "id" ASC);

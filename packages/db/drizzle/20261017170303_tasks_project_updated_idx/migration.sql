DROP INDEX "tasks_project_updated_snapshot_idx";--> statement-breakpoint
CREATE INDEX "tasks_project_updated_idx" ON "tasks" ("project_id",date_trunc('milliseconds', "updated_at"),"id");
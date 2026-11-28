CREATE INDEX IF NOT EXISTS "tasks_workspace_project_profile_idx"
ON "tasks" ("workspace_id", "project_id", "profile_id");

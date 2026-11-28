CREATE INDEX IF NOT EXISTS "projects_workspace_team_id_idx" ON "projects" ("workspace_id", "team_id", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_team_memberships_workspace_agent_team_idx" ON "agent_team_memberships" ("workspace_id", "agent_id", "team_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inbox_occurrences_open_counts_idx" ON "inbox_occurrences" ("workspace_id", "project_id", "group") WHERE "state" = 'open';

CREATE INDEX "members_userId_organizationId_idx" ON "members" ("user_id", "organization_id");
CREATE INDEX "teamMembers_userId_teamId_idx" ON "team_members" ("user_id", "team_id");
CREATE INDEX "projects_workspace_id_id_idx" ON "projects" ("workspace_id", "id");
CREATE UNIQUE INDEX "teams_id_organizationId_uidx" ON "teams" ("id", "organization_id");
ALTER TABLE "projects" ADD CONSTRAINT "projects_team_workspace_fkey" FOREIGN KEY ("team_id", "workspace_id") REFERENCES "teams"("id", "organization_id") ON DELETE CASCADE;

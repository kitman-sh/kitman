CREATE INDEX "workflow_changes_project_workspace_created_idx"
  ON "workflow_changes" ("project_id", "workspace_id", "created_at" DESC, "id" ASC);

CREATE INDEX "proposals_project_workspace_created_idx"
  ON "proposals" ("project_id", "workspace_id", "created_at" DESC, "id" ASC);

ALTER TABLE "workflow_changes"
  ADD CONSTRAINT "workflow_changes_project_workspace_fkey"
  FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects" ("id", "workspace_id")
  ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "proposals"
  ADD CONSTRAINT "proposals_project_workspace_fkey"
  FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects" ("id", "workspace_id")
  ON DELETE CASCADE ON UPDATE NO ACTION;

CREATE INDEX "workflow_runs_current_version_recent_idx"
ON "workflow_runs" USING btree (
  "project_id",
  "workflow_id",
  "workflow_version",
  "created_at" DESC,
  "id" DESC
);

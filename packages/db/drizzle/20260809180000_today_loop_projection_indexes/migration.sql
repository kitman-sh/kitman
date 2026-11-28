CREATE INDEX "loop_questions_project_status_updated_idx"
  ON "loop_questions" USING btree ("project_id", "status", "updated_at", "id");

CREATE INDEX "loop_runs_project_status_updated_idx"
  ON "loop_runs" USING btree ("project_id", "status", "updated_at", "id");

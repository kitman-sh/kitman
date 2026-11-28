CREATE INDEX IF NOT EXISTS "loop_questions_project_status_updated_idx"
  ON "loop_questions" USING btree ("project_id", "status", "updated_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_runs_project_status_updated_idx"
  ON "loop_runs" USING btree ("project_id", "status", "updated_at", "id");

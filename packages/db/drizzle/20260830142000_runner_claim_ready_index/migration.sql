-- Supports oldest-eligible Work Unit selection without scanning claimed history.
CREATE INDEX "step_attempts_runner_claim_ready_idx"
  ON "step_attempts" USING btree ("project_id", "created_at", "id")
  WHERE "status" = 'waiting';

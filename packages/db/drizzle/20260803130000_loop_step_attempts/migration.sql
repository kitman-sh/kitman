CREATE TABLE "loop_step_attempts" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text NOT NULL REFERENCES "projects"("id") ON DELETE RESTRICT,
  "task_id" text NOT NULL REFERENCES "tasks"("id") ON DELETE RESTRICT,
  "session_id" text NOT NULL REFERENCES "work_sessions"("id") ON DELETE RESTRICT,
  "loop_run_id" text NOT NULL REFERENCES "loop_runs"("id") ON DELETE CASCADE,
  "loop_id" text NOT NULL REFERENCES "loops"("id") ON DELETE RESTRICT,
  "loop_version_id" text NOT NULL REFERENCES "loop_versions"("id") ON DELETE RESTRICT,
  "step_key" text NOT NULL,
  "attempt" integer NOT NULL,
  "retry_of_attempt_id" text,
  "status" text DEFAULT 'pending' NOT NULL,
  "input_manifest_json" jsonb NOT NULL,
  "execution_json" jsonb NOT NULL,
  "output_json" jsonb,
  "failure_summary" text,
  "review_evidence_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "started_at" timestamp,
  "completed_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "loop_step_attempts_task_project_fkey" FOREIGN KEY ("task_id", "project_id") REFERENCES "tasks"("id", "project_id") ON DELETE RESTRICT,
  CONSTRAINT "loop_step_attempts_loop_version_fkey" FOREIGN KEY ("loop_version_id", "loop_id") REFERENCES "loop_versions"("id", "loop_id") ON DELETE RESTRICT,
  CONSTRAINT "loop_step_attempts_retry_fkey" FOREIGN KEY ("retry_of_attempt_id") REFERENCES "loop_step_attempts"("id") ON DELETE RESTRICT,
  CONSTRAINT "loop_step_attempts_attempt_check" CHECK ("attempt" > 0),
  CONSTRAINT "loop_step_attempts_status_check" CHECK ("status" IN ('pending', 'running', 'waiting', 'blocked', 'completed', 'failed', 'canceled')),
  CONSTRAINT "loop_step_attempts_input_manifest_object_check" CHECK (jsonb_typeof("input_manifest_json") = 'object'),
  CONSTRAINT "loop_step_attempts_execution_object_check" CHECK (jsonb_typeof("execution_json") = 'object'),
  CONSTRAINT "loop_step_attempts_review_evidence_array_check" CHECK (jsonb_typeof("review_evidence_json") = 'array')
);
CREATE INDEX "loop_step_attempts_task_created_idx" ON "loop_step_attempts" ("task_id", "created_at", "id");
CREATE INDEX "loop_step_attempts_run_step_status_idx" ON "loop_step_attempts" ("loop_run_id", "step_key", "status", "attempt");
CREATE INDEX "loop_step_attempts_session_created_idx" ON "loop_step_attempts" ("session_id", "created_at", "id");
CREATE INDEX "loop_step_attempts_runner_status_idx" ON "loop_step_attempts" ("status", "updated_at", "id");
CREATE UNIQUE INDEX "loop_step_attempts_run_step_attempt_uidx" ON "loop_step_attempts" ("loop_run_id", "step_key", "attempt");

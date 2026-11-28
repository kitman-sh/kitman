CREATE TABLE "loop_runs" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text NOT NULL REFERENCES "projects"("id") ON DELETE RESTRICT,
  "task_id" text NOT NULL REFERENCES "tasks"("id") ON DELETE RESTRICT,
  "session_id" text REFERENCES "work_sessions"("id") ON DELETE SET NULL,
  "loop_id" text NOT NULL REFERENCES "loops"("id") ON DELETE RESTRICT,
  "loop_version_id" text NOT NULL REFERENCES "loop_versions"("id") ON DELETE RESTRICT,
  "status" text DEFAULT 'pending' NOT NULL,
  "trigger_json" jsonb NOT NULL,
  "state_json" jsonb NOT NULL,
  "started_at" timestamp,
  "completed_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "loop_runs_status_check" CHECK ("status" IN ('pending', 'running', 'blocked', 'completed', 'failed', 'canceled', 'expired')),
  CONSTRAINT "loop_runs_task_project_fkey" FOREIGN KEY ("task_id", "project_id") REFERENCES "tasks"("id", "project_id") ON DELETE RESTRICT,
  CONSTRAINT "loop_runs_loop_version_fkey" FOREIGN KEY ("loop_version_id", "loop_id") REFERENCES "loop_versions"("id", "loop_id") ON DELETE RESTRICT
);
CREATE INDEX "loop_runs_task_status_created_idx" ON "loop_runs" ("task_id", "status", "created_at", "id");
CREATE INDEX "loop_runs_workspace_status_created_idx" ON "loop_runs" ("workspace_id", "status", "created_at", "id");
CREATE UNIQUE INDEX "loop_runs_id_task_uidx" ON "loop_runs" ("id", "task_id");

CREATE TABLE "loop_questions" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text NOT NULL REFERENCES "projects"("id") ON DELETE RESTRICT,
  "task_id" text NOT NULL REFERENCES "tasks"("id") ON DELETE RESTRICT,
  "loop_run_id" text NOT NULL REFERENCES "loop_runs"("id") ON DELETE CASCADE,
  "step_key" text NOT NULL,
  "wait_id" text NOT NULL,
  "task_thread_entry_id" text,
  "prompt" text NOT NULL,
  "responder_policy_json" jsonb NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "answer_json" jsonb,
  "resolution_outcome" text,
  "resolved_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "loop_questions_status_check" CHECK ("status" IN ('open', 'answered', 'resume_requested', 'resumed', 'resume_failed', 'expired', 'cancelled')),
  CONSTRAINT "loop_questions_task_project_fkey" FOREIGN KEY ("task_id", "project_id") REFERENCES "tasks"("id", "project_id") ON DELETE RESTRICT
);
CREATE INDEX "loop_questions_task_status_created_idx" ON "loop_questions" ("task_id", "status", "created_at", "id");
CREATE UNIQUE INDEX "loop_questions_wait_uidx" ON "loop_questions" ("wait_id");

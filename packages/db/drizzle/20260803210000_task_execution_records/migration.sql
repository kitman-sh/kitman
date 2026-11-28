CREATE TABLE "task_execution_records" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text NOT NULL REFERENCES "projects"("id") ON DELETE RESTRICT,
  "task_id" text NOT NULL REFERENCES "tasks"("id") ON DELETE RESTRICT,
  "sequence" bigserial NOT NULL,
  "occurred_at" timestamp NOT NULL,
  "kind" text NOT NULL,
  "source_kind" text NOT NULL,
  "source_id" text NOT NULL,
  "session_id" text REFERENCES "work_sessions"("id") ON DELETE SET NULL,
  "loop_run_id" text REFERENCES "loop_runs"("id") ON DELETE SET NULL,
  "loop_step_attempt_id" text REFERENCES "loop_step_attempts"("id") ON DELETE SET NULL,
  "loop_question_id" text REFERENCES "loop_questions"("id") ON DELETE SET NULL,
  "task_thread_entry_id" text REFERENCES "task_thread_entries"("id") ON DELETE SET NULL,
  "task_asset_id" text REFERENCES "task_assets"("id") ON DELETE SET NULL,
  "audit_event_id" text REFERENCES "audit_events"("id") ON DELETE SET NULL,
  "summary" text NOT NULL,
  "evidence_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "redaction_status" text DEFAULT 'visible' NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "task_execution_records_task_project_fkey" FOREIGN KEY ("task_id", "project_id") REFERENCES "tasks"("id", "project_id") ON DELETE RESTRICT,
  CONSTRAINT "task_execution_records_evidence_object_check" CHECK (jsonb_typeof("evidence_json") = 'object'),
  CONSTRAINT "task_execution_records_redaction_status_check" CHECK ("redaction_status" IN ('visible', 'redacted', 'unavailable'))
);
CREATE UNIQUE INDEX "task_execution_records_task_source_uidx" ON "task_execution_records" ("task_id", "source_kind", "source_id");
CREATE UNIQUE INDEX "task_execution_records_task_sequence_uidx" ON "task_execution_records" ("task_id", "sequence");
CREATE INDEX "task_execution_records_task_occurred_idx" ON "task_execution_records" ("task_id", "occurred_at", "sequence");
CREATE INDEX "task_execution_records_loop_run_idx" ON "task_execution_records" ("loop_run_id");

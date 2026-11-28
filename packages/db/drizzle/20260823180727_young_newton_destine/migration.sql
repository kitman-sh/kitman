ALTER TABLE "loop_questions" RENAME TO "questions";--> statement-breakpoint
ALTER TABLE "loop_runs" RENAME TO "runs";--> statement-breakpoint
ALTER TABLE "loop_step_attempt_history" RENAME TO "step_attempt_history";--> statement-breakpoint
ALTER TABLE "loop_step_attempts" RENAME TO "step_attempts";--> statement-breakpoint
ALTER TABLE "task_loop_bindings" RENAME TO "task_loop_settings";--> statement-breakpoint
ALTER TABLE "trigger_occurrences" RENAME TO "events";--> statement-breakpoint
ALTER INDEX "trigger_occurrences_workspace_received_idx" RENAME TO "events_workspace_received_idx";--> statement-breakpoint
ALTER INDEX "trigger_occurrences_event_subject_idx" RENAME TO "events_event_subject_idx";--> statement-breakpoint
ALTER INDEX "trigger_occurrences_correlation_idx" RENAME TO "events_correlation_idx";--> statement-breakpoint
ALTER INDEX "trigger_occurrences_dedupe_uidx" RENAME TO "events_dedupe_uidx";--> statement-breakpoint
ALTER INDEX "trigger_occurrences_id_workspace_uidx" RENAME TO "events_id_workspace_uidx";--> statement-breakpoint
ALTER TABLE "events" RENAME CONSTRAINT "trigger_occurrences_payload_digest_chk" TO "events_payload_digest_chk";--> statement-breakpoint
ALTER TABLE "events" RENAME CONSTRAINT "trigger_occurrences_dedupe_digest_chk" TO "events_dedupe_digest_chk";--> statement-breakpoint
ALTER TABLE "events" RENAME CONSTRAINT "trigger_occurrences_source_kind_chk" TO "events_source_kind_chk";--> statement-breakpoint
ALTER TABLE "task_loop_settings" RENAME CONSTRAINT "task_loop_bindings_loop_ref_object_check" TO "task_loop_settings_loop_ref_object_check";--> statement-breakpoint
ALTER TABLE "change_request_reviews" DROP CONSTRAINT "change_request_reviews_loop_step_attempt_project_fkey";--> statement-breakpoint
ALTER TABLE "change_request_reviews" DROP CONSTRAINT "change_request_reviews_loop_step_attempt_task_fkey";--> statement-breakpoint
ALTER TABLE "change_requests" DROP CONSTRAINT "change_requests_loop_step_attempt_project_fkey";--> statement-breakpoint
ALTER TABLE "change_requests" DROP CONSTRAINT "change_requests_loop_step_attempt_task_fkey";--> statement-breakpoint
ALTER TABLE "questions" DROP CONSTRAINT "loop_questions_task_project_fkey";--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT "loop_runs_task_project_fkey";--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT "loop_runs_loop_version_fkey";--> statement-breakpoint
ALTER TABLE "step_attempts" DROP CONSTRAINT "loop_step_attempts_task_project_fkey";--> statement-breakpoint
ALTER TABLE "step_attempts" DROP CONSTRAINT "loop_step_attempts_loop_version_fkey";--> statement-breakpoint
ALTER TABLE "step_attempts" DROP CONSTRAINT "loop_step_attempts_lease_replica_workspace_fkey";--> statement-breakpoint
ALTER TABLE "step_attempts" DROP CONSTRAINT "loop_step_attempts_retry_fkey";--> statement-breakpoint
ALTER TABLE "task_loop_settings" DROP CONSTRAINT "task_loop_bindings_task_project_fkey";--> statement-breakpoint
ALTER TABLE "task_loop_settings" DROP CONSTRAINT "task_loop_bindings_task_workspace_fkey";--> statement-breakpoint
ALTER TABLE "task_loop_settings" DROP CONSTRAINT "task_loop_bindings_loop_version_fkey";--> statement-breakpoint
ALTER TABLE "change_request_reviews" RENAME COLUMN "loop_step_attempt_id" TO "step_attempt_id";--> statement-breakpoint
ALTER TABLE "change_requests" RENAME COLUMN "loop_step_attempt_id" TO "step_attempt_id";--> statement-breakpoint
ALTER TABLE "context_feedback" RENAME COLUMN "loop_step_attempt_id" TO "step_attempt_id";--> statement-breakpoint
ALTER TABLE "live_events" RENAME COLUMN "loop_step_attempt_id" TO "step_attempt_id";--> statement-breakpoint
ALTER TABLE "questions" RENAME COLUMN "loop_run_id" TO "run_id";--> statement-breakpoint
ALTER TABLE "step_attempt_history" RENAME COLUMN "loop_run_id" TO "run_id";--> statement-breakpoint
ALTER TABLE "step_attempt_history" RENAME COLUMN "loop_step_attempt_id" TO "step_attempt_id";--> statement-breakpoint
ALTER TABLE "step_attempts" RENAME COLUMN "loop_run_id" TO "run_id";--> statement-breakpoint
ALTER TABLE "task_execution_records" RENAME COLUMN "loop_run_id" TO "run_id";--> statement-breakpoint
ALTER TABLE "task_execution_records" RENAME COLUMN "loop_step_attempt_id" TO "step_attempt_id";--> statement-breakpoint
ALTER TABLE "task_execution_records" RENAME COLUMN "loop_question_id" TO "question_id";--> statement-breakpoint
ALTER TABLE "task_placements" RENAME COLUMN "created_by_loop_run_id" TO "created_by_run_id";--> statement-breakpoint
ALTER TABLE "task_relations" RENAME COLUMN "created_by_loop_run_id" TO "created_by_run_id";--> statement-breakpoint
ALTER TABLE "questions" DROP CONSTRAINT "loop_questions_status_check";--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT "loop_runs_status_check";--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT "loop_runs_resource_version_check";--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT "loop_runs_snapshot_digest_check";--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT "loop_runs_closure_digest_check";--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT "loop_runs_claimable_requires_closure_check";--> statement-breakpoint
ALTER TABLE "step_attempt_history" DROP CONSTRAINT "loop_step_attempt_history_payload_object_check";--> statement-breakpoint
ALTER TABLE "step_attempt_history" DROP CONSTRAINT "loop_step_attempt_history_kind_check";--> statement-breakpoint
ALTER TABLE "step_attempts" DROP CONSTRAINT "loop_step_attempts_attempt_check";--> statement-breakpoint
ALTER TABLE "step_attempts" DROP CONSTRAINT "loop_step_attempts_status_check";--> statement-breakpoint
ALTER TABLE "step_attempts" DROP CONSTRAINT "loop_step_attempts_input_manifest_object_check";--> statement-breakpoint
ALTER TABLE "step_attempts" DROP CONSTRAINT "loop_step_attempts_execution_object_check";--> statement-breakpoint
ALTER TABLE "step_attempts" DROP CONSTRAINT "loop_step_attempts_review_evidence_array_check";--> statement-breakpoint
ALTER TABLE "task_loop_settings" DROP CONSTRAINT "task_loop_bindings_status_check";--> statement-breakpoint
ALTER TABLE "task_loop_settings" DROP CONSTRAINT "task_loop_bindings_configuration_object_check";--> statement-breakpoint
DROP INDEX IF EXISTS "change_request_reviews_loop_step_attempt_id_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "change_requests_loop_step_attempt_id_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "context_feedback_loop_step_attempt_id_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "live_events_loop_step_attempt_created_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "loop_questions_task_status_created_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "loop_questions_project_status_updated_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "loop_questions_wait_uidx";--> statement-breakpoint
DROP INDEX IF EXISTS "loop_runs_task_status_created_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "loop_runs_workspace_status_created_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "loop_runs_project_status_updated_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "loop_runs_id_task_uidx";--> statement-breakpoint
DROP INDEX IF EXISTS "loop_step_attempt_history_kind_source_uidx";--> statement-breakpoint
DROP INDEX IF EXISTS "loop_step_attempt_history_attempt_occurred_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "loop_step_attempts_task_created_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "loop_step_attempts_run_step_status_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "loop_step_attempts_lease_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "loop_step_attempts_fencing_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "loop_step_attempts_session_created_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "loop_step_attempts_runner_status_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "loop_step_attempts_run_step_attempt_uidx";--> statement-breakpoint
DROP INDEX IF EXISTS "loop_step_attempts_id_project_id_uidx";--> statement-breakpoint
DROP INDEX IF EXISTS "loop_step_attempts_id_task_id_uidx";--> statement-breakpoint
DROP INDEX IF EXISTS "task_execution_records_loop_run_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "task_loop_bindings_task_status_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "task_loop_bindings_loop_version_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "task_loop_bindings_active_task_uidx";--> statement-breakpoint
CREATE INDEX "change_request_reviews_step_attempt_id_idx" ON "change_request_reviews" ("step_attempt_id");--> statement-breakpoint
CREATE INDEX "change_requests_step_attempt_id_idx" ON "change_requests" ("step_attempt_id");--> statement-breakpoint
CREATE INDEX "context_feedback_step_attempt_id_idx" ON "context_feedback" ("step_attempt_id");--> statement-breakpoint
CREATE INDEX "live_events_step_attempt_created_idx" ON "live_events" ("step_attempt_id","created_at","id");--> statement-breakpoint
CREATE INDEX "questions_task_status_created_idx" ON "questions" ("task_id","status","created_at","id");--> statement-breakpoint
CREATE INDEX "questions_project_status_updated_idx" ON "questions" ("project_id","status","updated_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "questions_wait_uidx" ON "questions" ("wait_id");--> statement-breakpoint
CREATE INDEX "runs_task_status_created_idx" ON "runs" ("task_id","status","created_at","id");--> statement-breakpoint
CREATE INDEX "runs_workspace_status_created_idx" ON "runs" ("workspace_id","status","created_at","id");--> statement-breakpoint
CREATE INDEX "runs_project_status_updated_idx" ON "runs" ("project_id","status","updated_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "runs_id_task_uidx" ON "runs" ("id","task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "step_attempt_history_kind_source_uidx" ON "step_attempt_history" ("kind","source_id");--> statement-breakpoint
CREATE INDEX "step_attempt_history_attempt_occurred_idx" ON "step_attempt_history" ("step_attempt_id","occurred_at");--> statement-breakpoint
CREATE INDEX "step_attempts_task_created_idx" ON "step_attempts" ("task_id","created_at","id");--> statement-breakpoint
CREATE INDEX "step_attempts_run_step_status_idx" ON "step_attempts" ("run_id","step_key","status","attempt");--> statement-breakpoint
CREATE INDEX "step_attempts_lease_idx" ON "step_attempts" ("status","lease_expires_at");--> statement-breakpoint
CREATE INDEX "step_attempts_fencing_idx" ON "step_attempts" ("run_id","step_key","lease_id","fencing_token");--> statement-breakpoint
CREATE INDEX "step_attempts_session_created_idx" ON "step_attempts" ("session_id","created_at","id");--> statement-breakpoint
CREATE INDEX "step_attempts_runner_status_idx" ON "step_attempts" ("status","updated_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "step_attempts_run_step_attempt_uidx" ON "step_attempts" ("run_id","step_key","attempt");--> statement-breakpoint
CREATE UNIQUE INDEX "step_attempts_id_project_id_uidx" ON "step_attempts" ("id","project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "step_attempts_id_task_id_uidx" ON "step_attempts" ("id","task_id");--> statement-breakpoint
CREATE INDEX "task_execution_records_run_idx" ON "task_execution_records" ("run_id");--> statement-breakpoint
CREATE INDEX "task_loop_settings_task_status_idx" ON "task_loop_settings" ("task_id","status");--> statement-breakpoint
CREATE INDEX "task_loop_settings_loop_version_idx" ON "task_loop_settings" ("loop_id","loop_version_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_loop_settings_active_task_uidx" ON "task_loop_settings" ("task_id") WHERE "status" = 'active';--> statement-breakpoint
ALTER TABLE "change_request_reviews" ADD CONSTRAINT "change_request_reviews_step_attempt_project_fkey" FOREIGN KEY ("step_attempt_id","project_id") REFERENCES "step_attempts"("id","project_id");--> statement-breakpoint
ALTER TABLE "change_request_reviews" ADD CONSTRAINT "change_request_reviews_step_attempt_task_fkey" FOREIGN KEY ("step_attempt_id","task_id") REFERENCES "step_attempts"("id","task_id");--> statement-breakpoint
ALTER TABLE "change_requests" ADD CONSTRAINT "change_requests_step_attempt_project_fkey" FOREIGN KEY ("step_attempt_id","project_id") REFERENCES "step_attempts"("id","project_id");--> statement-breakpoint
ALTER TABLE "change_requests" ADD CONSTRAINT "change_requests_step_attempt_task_fkey" FOREIGN KEY ("step_attempt_id","task_id") REFERENCES "step_attempts"("id","task_id");--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_task_project_fkey" FOREIGN KEY ("task_id","project_id") REFERENCES "tasks"("id","project_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_task_project_fkey" FOREIGN KEY ("task_id","project_id") REFERENCES "tasks"("id","project_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_loop_version_fkey" FOREIGN KEY ("loop_version_id","loop_id") REFERENCES "loop_versions"("id","loop_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "step_attempts" ADD CONSTRAINT "step_attempts_task_project_fkey" FOREIGN KEY ("task_id","project_id") REFERENCES "tasks"("id","project_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "step_attempts" ADD CONSTRAINT "step_attempts_loop_version_fkey" FOREIGN KEY ("loop_version_id","loop_id") REFERENCES "loop_versions"("id","loop_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "step_attempts" ADD CONSTRAINT "step_attempts_lease_replica_workspace_fkey" FOREIGN KEY ("lease_runner_replica_id","workspace_id") REFERENCES "runner_replicas"("id","workspace_id");--> statement-breakpoint
ALTER TABLE "step_attempts" ADD CONSTRAINT "step_attempts_retry_fkey" FOREIGN KEY ("retry_of_attempt_id") REFERENCES "step_attempts"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_loop_settings" ADD CONSTRAINT "task_loop_settings_task_project_fkey" FOREIGN KEY ("task_id","project_id") REFERENCES "tasks"("id","project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_loop_settings" ADD CONSTRAINT "task_loop_settings_task_workspace_fkey" FOREIGN KEY ("task_id","workspace_id") REFERENCES "tasks"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_loop_settings" ADD CONSTRAINT "task_loop_settings_loop_version_fkey" FOREIGN KEY ("loop_version_id","loop_id") REFERENCES "loop_versions"("id","loop_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_status_check" CHECK ("status" IN ('open', 'answered', 'resume_requested', 'resumed', 'resume_failed', 'expired', 'cancelled'));--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_status_check" CHECK ("status" IN ('pending', 'running', 'blocked', 'completed', 'failed', 'canceled', 'expired'));--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_resource_version_check" CHECK ("resource_version" > 0);--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_snapshot_digest_check" CHECK ("snapshot_digest" IS NULL OR "snapshot_digest" ~ '^[a-f0-9]{64}$');--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_closure_digest_check" CHECK ("closure_digest" IS NULL OR "closure_digest" ~ '^[a-f0-9]{64}$');--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_claimable_requires_closure_check" CHECK (NOT "claimable" OR ("snapshot_id" IS NOT NULL AND "snapshot_digest" IS NOT NULL AND "closure_id" IS NOT NULL AND "closure_digest" IS NOT NULL AND "admitted_at" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "step_attempt_history" ADD CONSTRAINT "step_attempt_history_payload_object_check" CHECK (jsonb_typeof("payload_json") = 'object');--> statement-breakpoint
ALTER TABLE "step_attempt_history" ADD CONSTRAINT "step_attempt_history_kind_check" CHECK ("kind" IN ('agent_run', 'command'));--> statement-breakpoint
ALTER TABLE "step_attempts" ADD CONSTRAINT "step_attempts_attempt_check" CHECK ("attempt" > 0);--> statement-breakpoint
ALTER TABLE "step_attempts" ADD CONSTRAINT "step_attempts_status_check" CHECK ("status" IN ('pending', 'running', 'waiting', 'blocked', 'completed', 'failed', 'canceled'));--> statement-breakpoint
ALTER TABLE "step_attempts" ADD CONSTRAINT "step_attempts_input_manifest_object_check" CHECK (jsonb_typeof("input_manifest_json") = 'object');--> statement-breakpoint
ALTER TABLE "step_attempts" ADD CONSTRAINT "step_attempts_execution_object_check" CHECK (jsonb_typeof("execution_json") = 'object');--> statement-breakpoint
ALTER TABLE "step_attempts" ADD CONSTRAINT "step_attempts_review_evidence_array_check" CHECK (jsonb_typeof("review_evidence_json") = 'array');--> statement-breakpoint
ALTER TABLE "task_loop_settings" ADD CONSTRAINT "task_loop_settings_status_check" CHECK ("status" IN ('active', 'disabled'));--> statement-breakpoint
ALTER TABLE "task_loop_settings" ADD CONSTRAINT "task_loop_settings_configuration_object_check" CHECK (jsonb_typeof("configuration_json") = 'object');--> statement-breakpoint
ALTER TABLE "run_links" DISABLE TRIGGER "run_links_immutable_trg";--> statement-breakpoint
ALTER TABLE "run_links" DROP CONSTRAINT "run_links_run_kind_check";--> statement-breakpoint
UPDATE "run_links"
SET
	"parent_run_kind" = CASE "parent_run_kind" WHEN 'loop_run' THEN 'run' WHEN 'loop_step_attempt' THEN 'step_attempt' END,
	"child_run_kind" = CASE "child_run_kind" WHEN 'loop_run' THEN 'run' WHEN 'loop_step_attempt' THEN 'step_attempt' END;--> statement-breakpoint
ALTER TABLE "run_links" ADD CONSTRAINT "run_links_run_kind_check" CHECK ("parent_run_kind" IN ('run', 'step_attempt') AND "child_run_kind" IN ('run', 'step_attempt'));--> statement-breakpoint
ALTER TABLE "run_links" ENABLE TRIGGER "run_links_immutable_trg";

-- This migration's snapshot.json also baselines the 8 existing legacy hand-written tables
-- (approval_queue_snapshots, approval_queue_snapshot_items, hosted_mcp_approvals,
-- schedule_versions, schedule_fire_ledger, schedule_cursors, events, event_sequences)
-- without recreating them.
ALTER TABLE "mission_updates" DROP CONSTRAINT "mission_updates_author_id_users_id_fkey";--> statement-breakpoint
ALTER TABLE "change_requests" DROP CONSTRAINT "change_requests_repo_binding_fkey";--> statement-breakpoint
ALTER TABLE "schedule_versions" DROP CONSTRAINT "schedule_versions_team_id_teams_id_fkey";--> statement-breakpoint
ALTER TABLE "schedule_fire_ledger" DROP CONSTRAINT "schedule_fire_ledger_team_id_teams_id_fkey";--> statement-breakpoint
DROP INDEX "task_keys_workspace_key_uidx";--> statement-breakpoint
DROP INDEX "team_keys_workspace_key_uidx";--> statement-breakpoint
DROP INDEX "kit_records_key_uidx";--> statement-breakpoint
ALTER TABLE "run_diff_stat_jobs" ADD COLUMN "locked_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_keys" ADD PRIMARY KEY ("workspace_id","key");--> statement-breakpoint
ALTER TABLE "team_keys" ADD PRIMARY KEY ("workspace_id","key");--> statement-breakpoint
ALTER TABLE "kit_records" ADD PRIMARY KEY ("kit_id","kind","key");--> statement-breakpoint
CREATE INDEX "feedback_blockers_workspace_idx" ON "feedback_blockers" ("workspace_id");--> statement-breakpoint
CREATE INDEX "feedback_blockers_mission_idx" ON "feedback_blockers" ("mission_id");--> statement-breakpoint
CREATE INDEX "mission_delivery_grants_mission_idx" ON "mission_delivery_grants" ("mission_id");--> statement-breakpoint
CREATE INDEX "mission_pm_post_grants_mission_idx" ON "mission_pm_post_grants" ("mission_id");--> statement-breakpoint
CREATE INDEX "questions_step_attempt_idx" ON "questions" ("step_attempt_id") WHERE "step_attempt_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "step_attempt_history_task_idx" ON "step_attempt_history" ("task_id");--> statement-breakpoint
CREATE INDEX "step_attempt_history_run_idx" ON "step_attempt_history" ("run_id");--> statement-breakpoint
CREATE INDEX "step_attempts_waiting_for_fk_idx" ON "step_attempts" ("waiting_for") WHERE "waiting_for" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "step_attempts_retry_of_idx" ON "step_attempts" ("retry_of_attempt_id") WHERE "retry_of_attempt_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "step_attempts_session_idx" ON "step_attempts" ("session_id") WHERE "session_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_keys_task_idx" ON "task_keys" ("task_id");--> statement-breakpoint
CREATE INDEX "task_releases_task_idx" ON "task_releases" ("task_id");--> statement-breakpoint
CREATE INDEX "task_releases_mission_idx" ON "task_releases" ("mission_id") WHERE "mission_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_releases_vision_idx" ON "task_releases" ("vision_id") WHERE "vision_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_releases_release_idx" ON "task_releases" ("release_id") WHERE "release_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_releases_release_run_idx" ON "task_releases" ("release_run_id") WHERE "release_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "run_diff_stat_jobs_running_lease_idx" ON "run_diff_stat_jobs" ("locked_until") WHERE "status" = 'running';--> statement-breakpoint
CREATE INDEX "run_files_run_idx" ON "run_files" ("run_id");--> statement-breakpoint
CREATE INDEX "run_files_step_attempt_idx" ON "run_files" ("step_attempt_id") WHERE "step_attempt_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "run_files_verification_idx" ON "run_files" ("verification_id") WHERE "verification_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "run_verifications_repo_binding_idx" ON "run_verifications" ("repo_binding_id");--> statement-breakpoint
CREATE INDEX "step_attempt_checkpoints_repo_binding_idx" ON "step_attempt_checkpoints" ("repo_binding_id") WHERE "repo_binding_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "step_attempt_checkpoints_session_file_idx" ON "step_attempt_checkpoints" ("session_file_id") WHERE "session_file_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "work_units_lease_replica_fk_idx" ON "work_units" ("lease_runner_replica_id") WHERE "lease_runner_replica_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "lifecycle_erasures_event_idx" ON "lifecycle_erasures" ("event_id") WHERE "event_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "lifecycle_outbox_event_idx" ON "lifecycle_outbox" ("event_id");--> statement-breakpoint
CREATE INDEX "lifecycle_tombstones_event_ref_idx" ON "lifecycle_tombstones" ("event_ref");--> statement-breakpoint
CREATE INDEX "team_keys_team_idx" ON "team_keys" ("team_id") WHERE "team_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "secrets_team_idx" ON "secrets" ("team_id") WHERE "team_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "secrets_deploy_repo_binding_idx" ON "secrets" ("deploy_repo_binding_id") WHERE "deploy_repo_binding_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "marketplace_additions_team_idx" ON "marketplace_additions" ("team_id") WHERE "team_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "mission_updates" ADD CONSTRAINT "mission_updates_author_id_users_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "mission_pm_post_grants" DROP CONSTRAINT "mission_pm_post_grants_granted_by_user_id_users_id_fkey", ADD CONSTRAINT "mission_pm_post_grants_granted_by_user_id_users_id_fkey" FOREIGN KEY ("granted_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "mission_delivery_grants" DROP CONSTRAINT "mission_delivery_grants_granted_by_user_id_users_id_fkey", ADD CONSTRAINT "mission_delivery_grants_granted_by_user_id_users_id_fkey" FOREIGN KEY ("granted_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "change_requests" ADD CONSTRAINT "change_requests_status_check" CHECK ("status" IN ('draft', 'open', 'closed', 'merged'));--> statement-breakpoint
ALTER TABLE "change_requests" ADD CONSTRAINT "change_requests_merge_revision_counters_check" CHECK ("merge_revision_lookups" >= 0 AND "merge_revision_failures" >= 0);--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_status_check" CHECK ("status" IN ('active', 'superseded', 'deprecated'));--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_status_check" CHECK ("status" IN ('proposed', 'in_review', 'approved', 'rejected', 'applied', 'reverted', 'superseded', 'canceled'));--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_risk_level_check" CHECK ("risk_level" IN ('low', 'medium', 'high'));--> statement-breakpoint
ALTER TABLE "step_attempts" ADD CONSTRAINT "step_attempts_checkout_check" CHECK ("checkout" IS NULL OR "checkout" IN ('none', 'read', 'write'));--> statement-breakpoint
ALTER TABLE "step_attempts" ADD CONSTRAINT "step_attempts_token_counts_non_negative_check" CHECK (("input_tokens" IS NULL OR "input_tokens" >= 0) AND ("output_tokens" IS NULL OR "output_tokens" >= 0) AND ("cached_tokens" IS NULL OR "cached_tokens" >= 0));--> statement-breakpoint
ALTER TABLE "control_commands" ADD CONSTRAINT "control_commands_status_check" CHECK ("status" IN ('accepted', 'queued', 'applied', 'rejected', 'expired', 'superseded'));--> statement-breakpoint
ALTER TABLE "lifecycle_transitions" ADD CONSTRAINT "lifecycle_transitions_from_state_check" CHECK ("from_state" IS NULL OR "from_state" IN ('active', 'requested', 'draining', 'export_evaluated', 'erased', 'tombstoned', 'blocked_by_hold', 'residue_unknown', 'rejected', 'canceled'));--> statement-breakpoint
ALTER TABLE "lifecycle_transitions" ADD CONSTRAINT "lifecycle_transitions_to_state_check" CHECK ("to_state" IN ('active', 'requested', 'draining', 'export_evaluated', 'erased', 'tombstoned', 'blocked_by_hold', 'residue_unknown', 'rejected', 'canceled'));--> statement-breakpoint
ALTER TABLE "run_diff_stat_jobs" DROP CONSTRAINT "run_diff_stat_jobs_status_check", ADD CONSTRAINT "run_diff_stat_jobs_status_check" CHECK ("status" IN ('pending', 'running', 'done', 'failed'));

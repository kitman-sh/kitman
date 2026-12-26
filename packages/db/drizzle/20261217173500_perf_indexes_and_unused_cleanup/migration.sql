DROP INDEX "live_events_task_created_idx";--> statement-breakpoint
DROP INDEX "live_events_step_attempt_created_idx";--> statement-breakpoint
DROP INDEX "step_attempts_program_claim_idx";--> statement-breakpoint
DROP INDEX "step_attempts_program_workspace_claim_idx";--> statement-breakpoint
CREATE INDEX "change_requests_open_observed_idx" ON "change_requests" ("last_observed_at","id") WHERE "status" = 'open';--> statement-breakpoint
CREATE INDEX "change_requests_reconciliation_required_idx" ON "change_requests" ("last_observed_at","id") WHERE ("provider_metadata_json"->>'reconciliationState') = 'required';--> statement-breakpoint
CREATE INDEX "live_events_workspace_commit_position_idx" ON "live_events" ("workspace_id","commit_position");--> statement-breakpoint
CREATE INDEX "runs_workspace_created_idx" ON "runs" ("workspace_id","created_at","id") WHERE "parent_run_id" IS NULL;--> statement-breakpoint
CREATE INDEX "run_files_workspace_object_key_removing_idx" ON "run_files" ("workspace_id","object_key") WHERE "status" = 'removing';--> statement-breakpoint
CREATE INDEX "run_files_workspace_slot_expires_idx" ON "run_files" ("workspace_id","slot_expires_at");--> statement-breakpoint
CREATE INDEX "verification_evidence_repo_tree_idx" ON "verification_evidence" ("repo_binding_id","tree_fingerprint");--> statement-breakpoint
CREATE INDEX "verification_evidence_verification_idx" ON "verification_evidence" ("verification_id") WHERE "verification_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "work_units_run_idx" ON "work_units" ("run_id");--> statement-breakpoint
CREATE INDEX "work_units_active_lease_replica_idx" ON "work_units" ("lease_runner_replica_id") WHERE "status" = 'active' AND "lease_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "oauthAccessTokens_expiresAt_idx" ON "oauth_access_tokens" ("expires_at");--> statement-breakpoint
CREATE INDEX "kit_bundles_referenced_at_idx" ON "kit_bundles" ("referenced_at");
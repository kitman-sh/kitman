-- A write for a deleted Workspace is refused, and one racing its deletion waits for it, so none outlives the Workspace.
CREATE OR REPLACE FUNCTION kitman_fence_erased_workspace() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."workspace_id" IS NULL THEN
    RETURN NEW;
  END IF;

  PERFORM 1 FROM "organizations" WHERE "id" = NEW."workspace_id" FOR KEY SHARE;

  IF FOUND THEN
    RETURN NEW;
  END IF;

  IF EXISTS (
    SELECT 1 FROM "lifecycle_tombstones" WHERE "subject_kind" = 'workspace' AND "subject_id" = NEW."workspace_id"
  ) THEN
    RAISE EXCEPTION 'Workspace % was deleted', NEW."workspace_id" USING ERRCODE = '23503';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "agent_launch_snapshots_workspace_fence" BEFORE INSERT ON "agent_launch_snapshots" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "approval_queue_snapshots_workspace_fence" BEFORE INSERT ON "approval_queue_snapshots" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "approved_verifications_workspace_fence" BEFORE INSERT ON "approved_verifications" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "change_request_observations_workspace_fence" BEFORE INSERT ON "change_request_observations" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "change_request_review_comments_workspace_fence" BEFORE INSERT ON "change_request_review_comments" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "change_request_reviews_workspace_fence" BEFORE INSERT ON "change_request_reviews" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "change_request_tasks_workspace_fence" BEFORE INSERT ON "change_request_tasks" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "change_requests_workspace_fence" BEFORE INSERT ON "change_requests" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "cited_proposals_workspace_fence" BEFORE INSERT ON "cited_proposals" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "context_embeddings_workspace_fence" BEFORE INSERT ON "context_embeddings" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "context_feedback_workspace_fence" BEFORE INSERT ON "context_feedback" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "context_packs_workspace_fence" BEFORE INSERT ON "context_packs" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "control_commands_workspace_fence" BEFORE INSERT ON "control_commands" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "decisions_workspace_fence" BEFORE INSERT ON "decisions" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "delivery_attempt_effects_workspace_fence" BEFORE INSERT ON "delivery_attempt_effects" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "delivery_attempt_observations_workspace_fence" BEFORE INSERT ON "delivery_attempt_observations" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "delivery_attempts_workspace_fence" BEFORE INSERT ON "delivery_attempts" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "delivery_policies_workspace_fence" BEFORE INSERT ON "delivery_policies" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "deploys_workspace_fence" BEFORE INSERT ON "deploys" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "drift_reports_workspace_fence" BEFORE INSERT ON "drift_reports" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "effect_intents_workspace_fence" BEFORE INSERT ON "effect_intents" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "effect_observations_workspace_fence" BEFORE INSERT ON "effect_observations" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "effect_reservations_workspace_fence" BEFORE INSERT ON "effect_reservations" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "epic_delivery_facts_workspace_fence" BEFORE INSERT ON "epic_delivery_facts" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "epic_delivery_writer_leases_workspace_fence" BEFORE INSERT ON "epic_delivery_writer_leases" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "event_loop_starts_workspace_fence" BEFORE INSERT ON "event_loop_starts" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "events_workspace_fence" BEFORE INSERT ON "events" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "external_effects_workspace_fence" BEFORE INSERT ON "external_effects" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "hosted_mcp_approvals_workspace_fence" BEFORE INSERT ON "hosted_mcp_approvals" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "integrations_workspace_fence" BEFORE INSERT ON "integrations" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "kit_resources_workspace_fence" BEFORE INSERT ON "kit_resources" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "live_events_workspace_fence" BEFORE INSERT ON "live_events" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "memories_workspace_fence" BEFORE INSERT ON "memories" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "notifications_workspace_fence" BEFORE INSERT ON "notifications" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "personal_agent_identity_defaults_workspace_fence" BEFORE INSERT ON "personal_agent_identity_defaults" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "proposals_workspace_fence" BEFORE INSERT ON "proposals" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "questions_workspace_fence" BEFORE INSERT ON "questions" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "redaction_findings_workspace_fence" BEFORE INSERT ON "redaction_findings" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "redaction_waivers_workspace_fence" BEFORE INSERT ON "redaction_waivers" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "releases_workspace_fence" BEFORE INSERT ON "releases" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "repo_bindings_workspace_fence" BEFORE INSERT ON "repo_bindings" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "resource_claims_workspace_fence" BEFORE INSERT ON "resource_claims" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "run_artifacts_workspace_fence" BEFORE INSERT ON "run_artifacts" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "run_claim_waits_workspace_fence" BEFORE INSERT ON "run_claim_waits" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "run_events_workspace_fence" BEFORE INSERT ON "run_events" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "run_files_workspace_fence" BEFORE INSERT ON "run_files" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "run_message_observations_workspace_fence" BEFORE INSERT ON "run_message_observations" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "run_messages_workspace_fence" BEFORE INSERT ON "run_messages" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "run_secret_deliveries_workspace_fence" BEFORE INSERT ON "run_secret_deliveries" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "run_verifications_workspace_fence" BEFORE INSERT ON "run_verifications" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "runner_harness_holds_workspace_fence" BEFORE INSERT ON "runner_harness_holds" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "runner_replicas_workspace_fence" BEFORE INSERT ON "runner_replicas" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "runner_team_grants_workspace_fence" BEFORE INSERT ON "runner_team_grants" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "runners_workspace_fence" BEFORE INSERT ON "runners" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "runs_workspace_fence" BEFORE INSERT ON "runs" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "schedule_cursors_workspace_fence" BEFORE INSERT ON "schedule_cursors" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "schedule_fire_ledger_workspace_fence" BEFORE INSERT ON "schedule_fire_ledger" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "schedule_versions_workspace_fence" BEFORE INSERT ON "schedule_versions" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "standing_constraints_workspace_fence" BEFORE INSERT ON "standing_constraints" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "step_attempt_checkpoints_workspace_fence" BEFORE INSERT ON "step_attempt_checkpoints" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "step_attempt_history_workspace_fence" BEFORE INSERT ON "step_attempt_history" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "step_attempts_workspace_fence" BEFORE INSERT ON "step_attempts" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "task_assets_workspace_fence" BEFORE INSERT ON "task_assets" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "task_execution_records_workspace_fence" BEFORE INSERT ON "task_execution_records" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "task_keys_workspace_fence" BEFORE INSERT ON "task_keys" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "task_links_workspace_fence" BEFORE INSERT ON "task_links" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "task_members_workspace_fence" BEFORE INSERT ON "task_members" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "task_relations_workspace_fence" BEFORE INSERT ON "task_relations" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "task_thread_entries_workspace_fence" BEFORE INSERT ON "task_thread_entries" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "tasks_workspace_fence" BEFORE INSERT ON "tasks" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "team_delivery_settings_workspace_fence" BEFORE INSERT ON "team_delivery_settings" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "team_when_clauses_workspace_fence" BEFORE INSERT ON "team_when_clauses" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "transcript_entries_workspace_fence" BEFORE INSERT ON "transcript_entries" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "verification_evidence_workspace_fence" BEFORE INSERT ON "verification_evidence" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "work_follows_workspace_fence" BEFORE INSERT ON "work_follows" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "work_sessions_workspace_fence" BEFORE INSERT ON "work_sessions" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "work_units_workspace_fence" BEFORE INSERT ON "work_units" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "workspace_storage_workspace_fence" BEFORE INSERT ON "workspace_storage" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
CREATE TRIGGER "workspace_transcript_settings_workspace_fence" BEFORE INSERT ON "workspace_transcript_settings" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();

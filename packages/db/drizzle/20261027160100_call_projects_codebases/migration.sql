ALTER TABLE "lifecycle_cases" DROP CONSTRAINT "lifecycle_cases_subject_kind_check";
--> statement-breakpoint
ALTER TABLE "deploy_bindings" DROP CONSTRAINT "deploy_bindings_layer_check";
--> statement-breakpoint
ALTER TABLE "packages" DROP CONSTRAINT "packages_layer_check";
--> statement-breakpoint
ALTER TABLE "runners" DROP CONSTRAINT "runners_scope_shape_check";
--> statement-breakpoint
ALTER TABLE "project_delivery_settings" RENAME TO "codebase_delivery_settings";
--> statement-breakpoint
ALTER TABLE "project_kit_policy_overrides" RENAME TO "codebase_kit_policy_overrides";
--> statement-breakpoint
ALTER TABLE "project_kits" RENAME TO "codebase_kits";
--> statement-breakpoint
ALTER TABLE "projects" RENAME TO "codebases";
--> statement-breakpoint
ALTER TABLE "runner_project_grants" RENAME TO "runner_codebase_grants";
--> statement-breakpoint
ALTER TABLE "agent_launch_snapshots" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "approval_queue_snapshots" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "approved_verifications" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "change_request_observations" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "change_request_ownership_transitions" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "change_request_reviews" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "change_requests" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "context_embeddings" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "context_feedback" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "context_packs" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "control_commands" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "delivery_attempt_effects" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "delivery_attempt_observations" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "delivery_attempts" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "delivery_policies" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "deploy_bindings" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "effect_intents" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "epic_delivery_facts" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "epic_delivery_writer_leases" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "event_loop_starts" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "events" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "external_effects" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "lifecycle_cases" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "lifecycle_tombstones" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "live_events" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "package_resources" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "packages" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "codebase_delivery_settings" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "codebase_kit_policy_overrides" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "codebase_kits" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "proposals" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "questions" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "repo_bindings" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "run_artifacts" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "run_events" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "run_messages" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "run_secret_deliveries" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "run_verifications" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "runner_codebase_grants" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "runners" RENAME COLUMN "project_access_mode" TO "codebase_access_mode";
--> statement-breakpoint
ALTER TABLE "runners" RENAME COLUMN "scope_project_id" TO "scope_codebase_id";
--> statement-breakpoint
ALTER TABLE "runs" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "schedule_fire_ledger" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "schedule_versions" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "secrets" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "standing_constraints" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "step_attempt_history" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "step_attempts" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "tasks" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "verification_evidence" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "work_follows" RENAME COLUMN "target_project_id" TO "target_codebase_id";
--> statement-breakpoint
ALTER TABLE "work_sessions" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "work_units" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "workspace_policy_kit_backfill_outcomes" RENAME COLUMN "project_id" TO "codebase_id";
--> statement-breakpoint
ALTER TABLE "workspace_policy_kit_backfill_outcomes" RENAME COLUMN "project_name" TO "codebase_name";
--> statement-breakpoint
ALTER TABLE "agent_launch_snapshots" RENAME CONSTRAINT "agent_launch_snapshots_project_id_projects_id_fkey" TO "agent_launch_snapshots_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "approved_verifications" RENAME CONSTRAINT "approved_verifications_project_id_projects_id_fkey" TO "approved_verifications_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "change_request_observations" RENAME CONSTRAINT "change_request_observations_project_workspace_fkey" TO "change_request_observations_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "change_request_observations" RENAME CONSTRAINT "change_request_observations_request_project_fkey" TO "change_request_observations_request_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "change_request_ownership_transitions" RENAME CONSTRAINT "change_request_ownership_transitions_request_project_fkey" TO "change_request_ownership_transitions_request_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "change_request_reviews" RENAME CONSTRAINT "change_request_reviews_change_request_project_fkey" TO "change_request_reviews_change_request_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "change_request_reviews" RENAME CONSTRAINT "change_request_reviews_project_id_projects_id_fkey" TO "change_request_reviews_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "change_request_reviews" RENAME CONSTRAINT "change_request_reviews_step_attempt_project_fkey" TO "change_request_reviews_step_attempt_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "change_requests" RENAME CONSTRAINT "change_requests_project_id_projects_id_fkey" TO "change_requests_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "change_requests" RENAME CONSTRAINT "change_requests_repo_binding_project_fkey" TO "change_requests_repo_binding_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "change_requests" RENAME CONSTRAINT "change_requests_step_attempt_project_fkey" TO "change_requests_step_attempt_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "context_embeddings" RENAME CONSTRAINT "context_embeddings_project_id_projects_id_fkey" TO "context_embeddings_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "context_embeddings" RENAME CONSTRAINT "context_embeddings_task_project_fkey" TO "context_embeddings_task_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "context_feedback" RENAME CONSTRAINT "context_feedback_project_id_projects_id_fkey" TO "context_feedback_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "context_packs" RENAME CONSTRAINT "context_packs_project_id_projects_id_fkey" TO "context_packs_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "control_commands" RENAME CONSTRAINT "control_commands_project_id_fkey" TO "control_commands_codebase_id_fkey";
--> statement-breakpoint
ALTER TABLE "delivery_attempt_effects" RENAME CONSTRAINT "delivery_attempt_effects_attempt_project_fkey" TO "delivery_attempt_effects_attempt_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "delivery_attempt_effects" RENAME CONSTRAINT "delivery_attempt_effects_project_workspace_fkey" TO "delivery_attempt_effects_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "delivery_attempt_observations" RENAME CONSTRAINT "delivery_attempt_observations_attempt_project_fkey" TO "delivery_attempt_observations_attempt_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "delivery_attempt_observations" RENAME CONSTRAINT "delivery_attempt_observations_project_workspace_fkey" TO "delivery_attempt_observations_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "delivery_attempts" RENAME CONSTRAINT "delivery_attempts_change_request_project_fkey" TO "delivery_attempts_change_request_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "delivery_attempts" RENAME CONSTRAINT "delivery_attempts_project_workspace_fkey" TO "delivery_attempts_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "delivery_attempts" RENAME CONSTRAINT "delivery_attempts_task_project_fkey" TO "delivery_attempts_task_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "delivery_policies" RENAME CONSTRAINT "delivery_policies_epic_task_project_fkey" TO "delivery_policies_epic_task_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "delivery_policies" RENAME CONSTRAINT "delivery_policies_project_workspace_fkey" TO "delivery_policies_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "delivery_policies" RENAME CONSTRAINT "delivery_policies_repo_binding_project_fkey" TO "delivery_policies_repo_binding_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "deploy_bindings" RENAME CONSTRAINT "deploy_bindings_project_id_projects_id_fkey" TO "deploy_bindings_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "effect_intents" RENAME CONSTRAINT "effect_intents_project_workspace_fkey" TO "effect_intents_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "epic_delivery_facts" RENAME CONSTRAINT "epic_delivery_facts_attempt_project_fkey" TO "epic_delivery_facts_attempt_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "epic_delivery_facts" RENAME CONSTRAINT "epic_delivery_facts_epic_task_project_fkey" TO "epic_delivery_facts_epic_task_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "epic_delivery_facts" RENAME CONSTRAINT "epic_delivery_facts_project_workspace_fkey" TO "epic_delivery_facts_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "epic_delivery_facts" RENAME CONSTRAINT "epic_delivery_facts_task_project_fkey" TO "epic_delivery_facts_task_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "epic_delivery_writer_leases" RENAME CONSTRAINT "epic_delivery_writer_leases_epic_task_project_fkey" TO "epic_delivery_writer_leases_epic_task_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "epic_delivery_writer_leases" RENAME CONSTRAINT "epic_delivery_writer_leases_project_workspace_fkey" TO "epic_delivery_writer_leases_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "epic_delivery_writer_leases" RENAME CONSTRAINT "epic_delivery_writer_leases_repo_binding_project_fkey" TO "epic_delivery_writer_leases_repo_binding_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "events" RENAME CONSTRAINT "trigger_occurrences_project_fkey" TO "trigger_occurrences_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "external_effects" RENAME CONSTRAINT "external_effects_project_workspace_fkey" TO "external_effects_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "lifecycle_cases" RENAME CONSTRAINT "lifecycle_cases_project_fkey" TO "lifecycle_cases_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "lifecycle_cases" RENAME CONSTRAINT "lifecycle_cases_project_workspace_fkey" TO "lifecycle_cases_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "packages" RENAME CONSTRAINT "packages_project_id_projects_id_fkey" TO "packages_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "codebase_delivery_settings" RENAME CONSTRAINT "project_delivery_settings_default_binding_project_fkey" TO "codebase_delivery_settings_default_binding_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "codebase_delivery_settings" RENAME CONSTRAINT "project_delivery_settings_pkey" TO "codebase_delivery_settings_pkey";
--> statement-breakpoint
ALTER TABLE "codebase_delivery_settings" RENAME CONSTRAINT "project_delivery_settings_project_workspace_fkey" TO "codebase_delivery_settings_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "codebase_kit_policy_overrides" RENAME CONSTRAINT "project_kit_policy_overrides_assignment_workspace_fkey" TO "codebase_kit_policy_overrides_assignment_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "codebase_kit_policy_overrides" RENAME CONSTRAINT "project_kit_policy_overrides_kind_check" TO "codebase_kit_policy_overrides_kind_check";
--> statement-breakpoint
ALTER TABLE "codebase_kit_policy_overrides" RENAME CONSTRAINT "project_kit_policy_overrides_pkey" TO "codebase_kit_policy_overrides_pkey";
--> statement-breakpoint
ALTER TABLE "codebase_kit_policy_overrides" RENAME CONSTRAINT "project_kit_policy_overrides_project_workspace_fkey" TO "codebase_kit_policy_overrides_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "codebase_kits" RENAME CONSTRAINT "project_kits_assignment_kit_workspace_fkey" TO "codebase_kits_assignment_kit_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "codebase_kits" RENAME CONSTRAINT "project_kits_kit_id_kits_id_fkey" TO "codebase_kits_kit_id_kits_id_fkey";
--> statement-breakpoint
ALTER TABLE "codebase_kits" RENAME CONSTRAINT "project_kits_kit_workspace_fkey" TO "codebase_kits_kit_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "codebase_kits" RENAME CONSTRAINT "project_kits_pkey" TO "codebase_kits_pkey";
--> statement-breakpoint
ALTER TABLE "codebase_kits" RENAME CONSTRAINT "project_kits_policy_provenance_check" TO "codebase_kits_policy_provenance_check";
--> statement-breakpoint
ALTER TABLE "codebase_kits" RENAME CONSTRAINT "project_kits_project_id_projects_id_fkey" TO "codebase_kits_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "codebase_kits" RENAME CONSTRAINT "project_kits_project_workspace_fkey" TO "codebase_kits_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "codebase_kits" RENAME CONSTRAINT "project_kits_provenance_check" TO "codebase_kits_provenance_check";
--> statement-breakpoint
ALTER TABLE "codebases" RENAME CONSTRAINT "projects_pkey" TO "codebases_pkey";
--> statement-breakpoint
ALTER TABLE "proposals" RENAME CONSTRAINT "proposals_project_id_projects_id_fkey" TO "proposals_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "proposals" RENAME CONSTRAINT "proposals_project_workspace_fkey" TO "proposals_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "questions" RENAME CONSTRAINT "loop_questions_project_id_fkey" TO "loop_questions_codebase_id_fkey";
--> statement-breakpoint
ALTER TABLE "repo_bindings" RENAME CONSTRAINT "repo_bindings_project_id_projects_id_fkey" TO "repo_bindings_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "run_artifacts" RENAME CONSTRAINT "run_artifacts_project_id_projects_id_fkey" TO "run_artifacts_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "run_events" RENAME CONSTRAINT "run_events_project_id_fkey" TO "run_events_codebase_id_fkey";
--> statement-breakpoint
ALTER TABLE "run_messages" RENAME CONSTRAINT "run_messages_project_id_fkey" TO "run_messages_codebase_id_fkey";
--> statement-breakpoint
ALTER TABLE "run_verifications" RENAME CONSTRAINT "run_verifications_project_id_projects_id_fkey" TO "run_verifications_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "runner_codebase_grants" RENAME CONSTRAINT "runner_project_grants_created_by_user_id_users_id_fk" TO "runner_codebase_grants_created_by_user_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "runner_codebase_grants" RENAME CONSTRAINT "runner_project_grants_pkey" TO "runner_codebase_grants_pkey";
--> statement-breakpoint
ALTER TABLE "runner_codebase_grants" RENAME CONSTRAINT "runner_project_grants_project_workspace_fkey" TO "runner_codebase_grants_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "runner_codebase_grants" RENAME CONSTRAINT "runner_project_grants_runner_workspace_fkey" TO "runner_codebase_grants_runner_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "runners" RENAME CONSTRAINT "runners_scope_project_workspace_fkey" TO "runners_scope_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "runs" RENAME CONSTRAINT "loop_runs_project_id_fkey" TO "loop_runs_codebase_id_fkey";
--> statement-breakpoint
ALTER TABLE "schedule_fire_ledger" RENAME CONSTRAINT "schedule_fire_ledger_project_fkey" TO "schedule_fire_ledger_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "schedule_fire_ledger" RENAME CONSTRAINT "schedule_fire_ledger_project_workspace_fkey" TO "schedule_fire_ledger_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "schedule_versions" RENAME CONSTRAINT "schedule_versions_project_fkey" TO "schedule_versions_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "schedule_versions" RENAME CONSTRAINT "schedule_versions_project_workspace_fkey" TO "schedule_versions_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "secrets" RENAME CONSTRAINT "secrets_project_id_projects_id_fkey" TO "secrets_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "standing_constraints" RENAME CONSTRAINT "standing_constraints_project_id_projects_id_fkey" TO "standing_constraints_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "step_attempt_history" RENAME CONSTRAINT "loop_step_attempt_history_project_id_fkey" TO "loop_step_attempt_history_codebase_id_fkey";
--> statement-breakpoint
ALTER TABLE "step_attempts" RENAME CONSTRAINT "loop_step_attempts_project_id_fkey" TO "loop_step_attempts_codebase_id_fkey";
--> statement-breakpoint
ALTER TABLE "tasks" RENAME CONSTRAINT "tasks_project_id_projects_id_fkey" TO "tasks_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "tasks" RENAME CONSTRAINT "tasks_project_workspace_fkey" TO "tasks_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "verification_evidence" RENAME CONSTRAINT "verification_evidence_project_id_projects_id_fkey" TO "verification_evidence_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "work_sessions" RENAME CONSTRAINT "work_sessions_project_id_projects_id_fkey" TO "work_sessions_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "work_units" RENAME CONSTRAINT "work_units_project_id_projects_id_fkey" TO "work_units_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "workspace_policy_kit_backfill_outcomes" RENAME CONSTRAINT "workspace_policy_kit_backfill_outcomes_project_workspace_fkey" TO "workspace_policy_kit_backfill_outcomes_codebase_workspace_fkey";
--> statement-breakpoint
ALTER INDEX "agent_launch_snapshots_project_id_idx" RENAME TO "agent_launch_snapshots_codebase_id_idx";
--> statement-breakpoint
ALTER INDEX "approved_verifications_project_name_idx" RENAME TO "approved_verifications_codebase_name_idx";
--> statement-breakpoint
ALTER INDEX "change_request_reviews_project_id_idx" RENAME TO "change_request_reviews_codebase_id_idx";
--> statement-breakpoint
ALTER INDEX "change_requests_project_status_updated_idx" RENAME TO "change_requests_codebase_status_updated_idx";
--> statement-breakpoint
ALTER INDEX "change_requests_project_updated_idx" RENAME TO "change_requests_codebase_updated_idx";
--> statement-breakpoint
ALTER INDEX "context_embeddings_project_status_idx" RENAME TO "context_embeddings_codebase_status_idx";
--> statement-breakpoint
ALTER INDEX "context_packs_project_id_idx" RENAME TO "context_packs_codebase_id_idx";
--> statement-breakpoint
ALTER INDEX "lifecycle_cases_project_idx" RENAME TO "lifecycle_cases_codebase_idx";
--> statement-breakpoint
ALTER INDEX "live_events_project_created_idx" RENAME TO "live_events_codebase_created_idx";
--> statement-breakpoint
ALTER INDEX "package_resources_project_uidx" RENAME TO "package_resources_codebase_uidx";
--> statement-breakpoint
ALTER INDEX "packages_project_name_uidx" RENAME TO "packages_codebase_name_uidx";
--> statement-breakpoint
ALTER INDEX "project_delivery_settings_workspace_idx" RENAME TO "codebase_delivery_settings_workspace_idx";
--> statement-breakpoint
ALTER INDEX "project_kit_policy_overrides_project_assignment_uidx" RENAME TO "codebase_kit_policy_overrides_codebase_assignment_uidx";
--> statement-breakpoint
ALTER INDEX "project_kit_policy_overrides_workspace_idx" RENAME TO "codebase_kit_policy_overrides_workspace_idx";
--> statement-breakpoint
ALTER INDEX "project_kits_kit_id_idx" RENAME TO "codebase_kits_kit_id_idx";
--> statement-breakpoint
ALTER INDEX "project_kits_project_kit_uidx" RENAME TO "codebase_kits_codebase_kit_uidx";
--> statement-breakpoint
ALTER INDEX "project_kits_workspace_assignment_idx" RENAME TO "codebase_kits_workspace_assignment_idx";
--> statement-breakpoint
ALTER INDEX "projects_workspace_id_id_idx" RENAME TO "codebases_workspace_id_id_idx";
--> statement-breakpoint
ALTER INDEX "projects_workspace_slug_uidx" RENAME TO "codebases_workspace_slug_uidx";
--> statement-breakpoint
ALTER INDEX "proposals_project_created_idx" RENAME TO "proposals_codebase_created_idx";
--> statement-breakpoint
ALTER INDEX "proposals_project_status_created_idx" RENAME TO "proposals_codebase_status_created_idx";
--> statement-breakpoint
ALTER INDEX "proposals_project_workspace_created_idx" RENAME TO "proposals_codebase_workspace_created_idx";
--> statement-breakpoint
ALTER INDEX "questions_project_status_updated_idx" RENAME TO "questions_codebase_status_updated_idx";
--> statement-breakpoint
ALTER INDEX "questions_projectless_status_idx" RENAME TO "questions_codebaseless_status_idx";
--> statement-breakpoint
ALTER INDEX "repo_bindings_project_provider_host_owner_name_uidx" RENAME TO "repo_bindings_codebase_provider_host_owner_name_uidx";
--> statement-breakpoint
ALTER INDEX "run_artifacts_project_created_idx" RENAME TO "run_artifacts_codebase_created_idx";
--> statement-breakpoint
ALTER INDEX "runner_project_grants_runner_project_uidx" RENAME TO "runner_codebase_grants_runner_codebase_uidx";
--> statement-breakpoint
ALTER INDEX "runner_project_grants_workspace_project_idx" RENAME TO "runner_codebase_grants_workspace_codebase_idx";
--> statement-breakpoint
ALTER INDEX "runs_project_created_idx" RENAME TO "runs_codebase_created_idx";
--> statement-breakpoint
ALTER INDEX "runs_project_status_updated_idx" RENAME TO "runs_codebase_status_updated_idx";
--> statement-breakpoint
ALTER INDEX "runs_projectless_status_updated_idx" RENAME TO "runs_codebaseless_status_updated_idx";
--> statement-breakpoint
ALTER INDEX "secrets_project_name_uidx" RENAME TO "secrets_codebase_name_uidx";
--> statement-breakpoint
ALTER INDEX "secrets_workspace_project_name_idx" RENAME TO "secrets_workspace_codebase_name_idx";
--> statement-breakpoint
ALTER INDEX "tasks_project_updated_idx" RENAME TO "tasks_codebase_updated_idx";
--> statement-breakpoint
ALTER INDEX "work_follows_workspace_project_idx" RENAME TO "work_follows_workspace_codebase_idx";
--> statement-breakpoint
ALTER INDEX "work_sessions_project_id_idx" RENAME TO "work_sessions_codebase_id_idx";
--> statement-breakpoint
ALTER INDEX "workspace_policy_kit_backfill_outcomes_batch_project_uidx" RENAME TO "workspace_policy_kit_backfill_outcomes_batch_codebase_uidx";
--> statement-breakpoint
ALTER INDEX "tasks_id_project_id_uidx" RENAME TO "tasks_id_codebase_id_uidx";
--> statement-breakpoint
ALTER INDEX "change_requests_id_project_id_uidx" RENAME TO "change_requests_id_codebase_id_uidx";
--> statement-breakpoint
ALTER INDEX "repo_bindings_id_project_id_uidx" RENAME TO "repo_bindings_id_codebase_id_uidx";
--> statement-breakpoint
ALTER INDEX "projects_id_workspace_id_uidx" RENAME TO "codebases_id_workspace_id_uidx";
--> statement-breakpoint
ALTER INDEX "delivery_attempts_id_project_uidx" RENAME TO "delivery_attempts_id_codebase_uidx";
--> statement-breakpoint
ALTER INDEX "step_attempts_id_project_id_uidx" RENAME TO "step_attempts_id_codebase_id_uidx";
--> statement-breakpoint
ALTER TRIGGER "runner_project_grants_scope_trigger" ON "runner_codebase_grants" RENAME TO "runner_codebase_grants_scope_trigger";
--> statement-breakpoint
ALTER TRIGGER "runners_clear_project_grants_trigger" ON "runners" RENAME TO "runners_clear_codebase_grants_trigger";
--> statement-breakpoint
ALTER FUNCTION "kitman_assert_runner_project_grant_scope"() RENAME TO "kitman_assert_runner_codebase_grant_scope";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_assert_runner_codebase_grant_scope()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  runner_workspace_id text;
  runner_codebase_access_mode text;
BEGIN
  SELECT workspace_id, codebase_access_mode
    INTO runner_workspace_id, runner_codebase_access_mode
    FROM runners
   WHERE id = NEW.runner_id;

  IF runner_workspace_id IS NULL
     OR runner_workspace_id <> NEW.workspace_id
     OR runner_codebase_access_mode IS DISTINCT FROM 'selected' THEN
    RAISE EXCEPTION 'Runner Codebase grants require a same-Workspace Runner with selected Codebase access';
  END IF;

  RETURN NEW;
END;
$function$;
--> statement-breakpoint
ALTER FUNCTION "kitman_clear_runner_project_grants_on_rescope"() RENAME TO "kitman_clear_runner_codebase_grants_on_rescope";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_clear_runner_codebase_grants_on_rescope()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NEW.codebase_access_mode IS DISTINCT FROM 'selected' THEN
    DELETE FROM runner_codebase_grants WHERE runner_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_notify_checkpointed_attempt_settled()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF EXISTS (SELECT 1 FROM "step_attempt_checkpoints" WHERE "step_attempt_id" = NEW."id") THEN
    PERFORM pg_notify(
      'kitman_work_signal_fanout',
      json_build_object('workspaceId', "runs"."workspace_id", 'codebaseId', "runs"."codebase_id", 'runId', "runs"."id", 'runSettled', true)::text
    )
    FROM "runs"
    WHERE "runs"."id" = NEW."run_id" AND "runs"."status" IN ('completed', 'failed', 'canceled');
  END IF;

  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_notify_question_settled()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  PERFORM pg_notify(
    'kitman_work_signal_fanout',
    json_build_object(
      'workspaceId', NEW."workspace_id",
      'codebaseId', NEW."codebase_id",
      'workUnitId', NEW."step_attempt_id",
      'questionId', NEW."id",
      'claimable', false
    )::text
  );

  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_notify_run_settled()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  PERFORM pg_notify(
    'kitman_work_signal_fanout',
    json_build_object('workspaceId', NEW."workspace_id", 'codebaseId', NEW."codebase_id", 'runId', NEW."id", 'runSettled', true)::text
  );

  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_notify_session_update()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  PERFORM pg_notify(
    'kitman_work_signal_fanout',
    json_build_object(
      'workspaceId', "step_attempts"."workspace_id",
      'codebaseId', "step_attempts"."codebase_id",
      'workUnitId', "step_attempts"."id",
      'sessionUpdated', true
    )::text
  )
  FROM "step_attempts"
  WHERE "step_attempts"."id" = NEW."step_attempt_id";

  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_notify_work_signal()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_TABLE_NAME IN ('step_attempts', 'work_units', 'run_verifications') THEN
    PERFORM pg_notify(
      'kitman_work_signal_fanout',
      json_build_object(
        'workspaceId', NEW."workspace_id",
        'codebaseId', NEW."codebase_id",
        'workUnitId', NEW."id",
        'claimable', NEW."status" IN ('active', 'waiting')
          AND (
            TG_OP = 'INSERT'
            OR NEW."status" IS DISTINCT FROM OLD."status"
            OR (NEW."lease_id" IS NULL AND OLD."lease_id" IS NOT NULL)
          )
      )::text
    );
  ELSIF TG_TABLE_NAME = 'run_messages' THEN
    IF NEW."recipient_json"->>'kind' = 'step_attempt' AND NEW."delivery" = 'queued' THEN
      PERFORM pg_notify(
        'kitman_work_signal_fanout',
        json_build_object(
          'workspaceId', NEW."workspace_id",
          'codebaseId', NEW."codebase_id",
          'workUnitId', NEW."recipient_json"->>'id',
          'claimable', false
        )::text
      );
    END IF;
  ELSE
    PERFORM pg_notify(
      'kitman_work_signal_fanout',
      json_build_object(
        'workspaceId', NEW."workspace_id",
        'codebaseId', NEW."codebase_id",
        'runId', CASE WHEN NEW."target_json"->>'kind' = 'run' THEN NEW."target_json"->>'id' END
      )::text
    );
  END IF;

  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_publish_program_run_change()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  "changed" jsonb := to_jsonb(NEW);
  "changed_run_id" text := CASE WHEN TG_TABLE_NAME = 'runs' THEN "changed"->>'id' ELSE "changed"->>'run_id' END;
  "step" text := coalesce("changed"->>'step_key', "changed"->>'step', "changed"->>'name');
  "run" record;
  "event_id" text := gen_random_uuid()::text;
  "published" text := coalesce(current_setting('kitman.live_run_steps', true), '');
  "seen" boolean := position(' ' || "changed_run_id" || ' ' IN "published") > 0;
BEGIN
  IF TG_TABLE_NAME <> 'runs' AND "seen" THEN
    RETURN NULL;
  END IF;

  SELECT "id", "workspace_id", "codebase_id", "task_id", "status", "package_bundle_digest" INTO "run" FROM "runs" WHERE "id" = "changed_run_id";

  IF NOT FOUND OR "run"."package_bundle_digest" IS NULL THEN
    RETURN NULL;
  END IF;

  IF NOT "seen" THEN
    PERFORM set_config('kitman.live_run_steps', "published" || ' ' || "changed_run_id" || ' ', true);
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('kitman.live_events.commit_order', 0));

  INSERT INTO "live_events" ("id", "workspace_id", "codebase_id", "task_id", "type", "source", "subject", "data_json")
  VALUES (
    "event_id",
    "run"."workspace_id",
    "run"."codebase_id",
    "run"."task_id",
    CASE WHEN TG_TABLE_NAME = 'runs' THEN 'dev.kitman.run.status.changed.v1' ELSE 'dev.kitman.run.step.changed.v1' END,
    'kitman.program_run',
    'run:' || "run"."id",
    jsonb_strip_nulls(jsonb_build_object(
      'kind', 'run',
      'operation', CASE WHEN TG_TABLE_NAME = 'runs' THEN 'status_changed' ELSE 'updated' END,
      'workspaceId', "run"."workspace_id",
      'codebaseId', "run"."codebase_id",
      'runId', "run"."id",
      'status', "run"."status",
      'stepKey', CASE WHEN TG_TABLE_NAME = 'runs' THEN NULL ELSE left("step", 160) END
    ))
  );

  PERFORM pg_notify(
    'kitman_live_event_fanout',
    json_build_object('eventId', "event_id", 'workspaceId', "run"."workspace_id")::text
  );

  RETURN NULL;
END;
$function$;
--> statement-breakpoint
ALTER TABLE "context_embeddings" ALTER COLUMN "visibility" SET DEFAULT 'codebase'::text;
--> statement-breakpoint
ALTER TABLE "context_packs" ALTER COLUMN "launch_brief_json" SET DEFAULT '{"mode": "implementation", "summary": "No launch brief recorded.", "taskTitle": "Unknown task", "codebaseName": "Unknown codebase"}'::jsonb
;
--> statement-breakpoint
UPDATE "runners" SET "scope_kind" = 'codebase' WHERE "scope_kind" = 'project';
--> statement-breakpoint
UPDATE "packages" SET "layer" = 'codebase' WHERE "layer" = 'project';
--> statement-breakpoint
UPDATE "deploy_bindings" SET "layer" = 'codebase' WHERE "layer" = 'project';
--> statement-breakpoint
UPDATE "runs" SET "loop_layer" = 'codebase' WHERE "loop_layer" = 'project';
--> statement-breakpoint
UPDATE "lifecycle_cases" SET "subject_kind" = 'codebase' WHERE "subject_kind" = 'project';
--> statement-breakpoint
UPDATE "lifecycle_tombstones" SET "subject_kind" = 'codebase' WHERE "subject_kind" = 'project';
--> statement-breakpoint
UPDATE "lifecycle_export_manifests" SET "subject_kind" = 'codebase' WHERE "subject_kind" = 'project';
--> statement-breakpoint
UPDATE "lifecycle_holds" SET "scope_kind" = 'codebase' WHERE "scope_kind" = 'project';
--> statement-breakpoint
UPDATE "decisions" SET "scope_type" = 'codebase' WHERE "scope_type" = 'project';
--> statement-breakpoint
UPDATE "memories" SET "scope_type" = 'codebase' WHERE "scope_type" = 'project';
--> statement-breakpoint
UPDATE "kit_installations" SET "scope_type" = 'codebase' WHERE "scope_type" = 'project';
--> statement-breakpoint
UPDATE "kit_activations" SET "scope_type" = 'codebase' WHERE "scope_type" = 'project';
--> statement-breakpoint
UPDATE "kit_activations" SET "activation_type" = 'codebase_attachment' WHERE "activation_type" = 'project_attachment';
--> statement-breakpoint
UPDATE "context_embeddings" SET "visibility" = 'codebase' WHERE "visibility" = 'project';
--> statement-breakpoint
UPDATE "context_feedback" SET "kind" = 'codebase_context' WHERE "kind" = 'project_context';
--> statement-breakpoint
UPDATE "proposals" SET "target_type" = 'codebase_context' WHERE "target_type" = 'project_context';
--> statement-breakpoint
UPDATE "proposal_applications" SET "target_type" = 'codebase_context' WHERE "target_type" = 'project_context';
--> statement-breakpoint
UPDATE "audit_events" SET "action" = replace("action", 'project', 'codebase') WHERE "action" LIKE '%project%';
--> statement-breakpoint
UPDATE "audit_events" SET "entity_type" = replace("entity_type", 'project', 'codebase') WHERE "entity_type" LIKE '%project%';
--> statement-breakpoint
UPDATE "agent_capability_grants" SET "capability" = 'kitman_resolve_codebase_context' WHERE "capability" = 'kitman_resolve_project_context';
--> statement-breakpoint
UPDATE "agent_capability_grants" SET "capability" = 'kitman_list_accessible_codebases' WHERE "capability" = 'kitman_list_accessible_projects';
--> statement-breakpoint
UPDATE "agent_hosts" SET "default_capabilities" = replace(replace("default_capabilities", 'kitman_resolve_project_context', 'kitman_resolve_codebase_context'), 'kitman_list_accessible_projects', 'kitman_list_accessible_codebases') WHERE "default_capabilities" LIKE '%project%';
--> statement-breakpoint
UPDATE "approval_requests" SET "capabilities" = replace(replace("capabilities", 'kitman_resolve_project_context', 'kitman_resolve_codebase_context'), 'kitman_list_accessible_projects', 'kitman_list_accessible_codebases') WHERE "capabilities" LIKE '%project%';
--> statement-breakpoint
UPDATE "context_packs" SET "launch_brief_json" = ("launch_brief_json" - 'projectName') || jsonb_build_object('codebaseName', "launch_brief_json" -> 'projectName') WHERE "launch_brief_json" ? 'projectName';
--> statement-breakpoint
UPDATE "task_history" SET "event" = 'TaskCodebaseSet', "payload_json" = ("payload_json" - 'projectId' - 'previousProjectId')
  || CASE WHEN "payload_json" ? 'projectId' THEN jsonb_build_object('codebaseId', "payload_json" -> 'projectId') ELSE '{}'::jsonb END
  || CASE WHEN "payload_json" ? 'previousProjectId' THEN jsonb_build_object('previousCodebaseId', "payload_json" -> 'previousProjectId') ELSE '{}'::jsonb END
  WHERE "event" = 'TaskProjectSet';
--> statement-breakpoint
UPDATE "triage_rules" SET "conditions_json" = (
    SELECT jsonb_agg(CASE WHEN condition ->> 'field' = 'project'
      THEN (condition - 'field' - 'projectIds') || jsonb_build_object('field', 'codebase', 'codebaseIds', condition -> 'projectIds')
      ELSE condition END ORDER BY position)
    FROM jsonb_array_elements("conditions_json") WITH ORDINALITY AS conditions(condition, position))
  WHERE "conditions_json" @> '[{"field": "project"}]';
--> statement-breakpoint
UPDATE "triage_rules" SET "actions_json" = (
    SELECT jsonb_agg(CASE WHEN action ->> 'kind' = 'setProject'
      THEN (action - 'kind' - 'projectId') || jsonb_build_object('kind', 'setCodebase')
        || CASE WHEN action ? 'projectId' THEN jsonb_build_object('codebaseId', action -> 'projectId') ELSE '{}'::jsonb END
      ELSE action END ORDER BY position)
    FROM jsonb_array_elements("actions_json") WITH ORDINALITY AS actions(action, position))
  WHERE "actions_json" @> '[{"kind": "setProject"}]';
--> statement-breakpoint
UPDATE "saved_views" SET "query_json" = jsonb_set(
    CASE WHEN "query_json" ->> 'grouping' = 'project' THEN jsonb_set("query_json", '{grouping}', '"codebase"') ELSE "query_json" END,
    '{filter,conditions}',
    (SELECT coalesce(jsonb_agg(CASE WHEN condition ->> 'field' = 'project' THEN jsonb_set(condition, '{field}', '"codebase"') ELSE condition END ORDER BY position), '[]'::jsonb)
      FROM jsonb_array_elements("query_json" -> 'filter' -> 'conditions') WITH ORDINALITY AS conditions(condition, position)))
  WHERE "query_json" ->> 'grouping' = 'project' OR "query_json" -> 'filter' -> 'conditions' @> '[{"field": "project"}]';
--> statement-breakpoint
UPDATE "step_attempts" SET "input_manifest_json" = jsonb_set("input_manifest_json", '{entries}', (
    SELECT jsonb_agg(CASE WHEN entry #>> '{sourceScope,kind}' = 'project' THEN jsonb_set(entry, '{sourceScope,kind}', '"codebase"') ELSE entry END ORDER BY position)
    FROM jsonb_array_elements("input_manifest_json" -> 'entries') WITH ORDINALITY AS entries(entry, position)))
  WHERE "input_manifest_json" -> 'entries' @> '[{"sourceScope": {"kind": "project"}}]';
--> statement-breakpoint
ALTER TABLE "lifecycle_cases" ADD CONSTRAINT "lifecycle_cases_subject_kind_check" CHECK ((subject_kind = ANY (ARRAY['workspace'::text, 'codebase'::text, 'task'::text, 'runner'::text, 'runner_replica'::text])));
--> statement-breakpoint
ALTER TABLE "deploy_bindings" ADD CONSTRAINT "deploy_bindings_layer_check" CHECK ((((layer = 'codebase'::text) = (codebase_id IS NOT NULL)) AND (layer = ANY (ARRAY['codebase'::text, 'workspace'::text]))));
--> statement-breakpoint
ALTER TABLE "packages" ADD CONSTRAINT "packages_layer_check" CHECK ((((layer = 'codebase'::text) = (codebase_id IS NOT NULL)) AND ((layer = 'shipped'::text) = (workspace_id IS NULL)) AND (layer = ANY (ARRAY['codebase'::text, 'workspace'::text, 'shipped'::text]))));
--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_scope_shape_check" CHECK ((((scope_kind = 'workspace'::text) AND (scope_codebase_id IS NULL) AND (owner_user_id IS NULL) AND (codebase_access_mode = ANY (ARRAY['all'::text, 'selected'::text]))) OR ((scope_kind = 'codebase'::text) AND (scope_codebase_id IS NOT NULL) AND (owner_user_id IS NULL) AND (codebase_access_mode IS NULL)) OR ((scope_kind = 'personal'::text) AND (scope_codebase_id IS NULL) AND (owner_user_id IS NOT NULL) AND (codebase_access_mode IS NOT NULL) AND (codebase_access_mode = ANY (ARRAY['all'::text, 'selected'::text])))))
;

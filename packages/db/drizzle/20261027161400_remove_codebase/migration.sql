-- Rows of append-only tables are rewritten below; their triggers would refuse it.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT DISTINCT tgrelid::regclass AS tbl FROM pg_trigger WHERE NOT tgisinternal AND tgrelid::regclass::text NOT LIKE 'pg_%'
  LOOP
    EXECUTE format('ALTER TABLE %s DISABLE TRIGGER USER', r.tbl);
  END LOOP;
END $$;
--> statement-breakpoint
-- Each Codebase goes to the Team owning most of its Tasks (ties: the oldest), else the Workspace's oldest Team, else the Workspace.
CREATE TEMP TABLE "codebase_team" AS
SELECT c."id" AS "codebase_id", c."workspace_id",
  coalesce(
    (SELECT t."team_id" FROM "tasks" t JOIN "teams" tm ON tm."id" = t."team_id"
      WHERE t."codebase_id" = c."id"
      GROUP BY t."team_id", tm."created_at" ORDER BY count(*) DESC, tm."created_at", t."team_id" LIMIT 1),
    (SELECT tm."id" FROM "teams" tm JOIN "task_teams" tt ON tt."team_id" = tm."id"
      WHERE tm."organization_id" = c."workspace_id" ORDER BY tm."created_at", tm."id" LIMIT 1)
  ) AS "team_id"
FROM "codebases" c;
--> statement-breakpoint
-- A repository bound in several Codebases of one Workspace becomes one: the active one, else the oldest.
CREATE TEMP TABLE "repo_survivor" AS
SELECT "loser", "survivor" FROM (
  SELECT "id" AS "loser", first_value("id") OVER (
    PARTITION BY "workspace_id", "provider", "host", "owner", "name"
    ORDER BY ("status" = 'active') DESC, "created_at", "id") AS "survivor"
  FROM "repo_bindings") ranked
WHERE "loser" <> "survivor";
--> statement-breakpoint
-- A Codebase's Tasks name its default repository, else its only one.
CREATE TEMP TABLE "codebase_repo" AS
SELECT c."id" AS "codebase_id", coalesce(s."survivor", picked."id") AS "repo_binding_id"
FROM "codebases" c
CROSS JOIN LATERAL (
  SELECT coalesce(
    (SELECT d."default_repo_binding_id" FROM "codebase_delivery_settings" d WHERE d."codebase_id" = c."id"),
    (SELECT min(r."id") FROM "repo_bindings" r WHERE r."codebase_id" = c."id" HAVING count(*) = 1)
  ) AS "id"
) picked
LEFT JOIN "repo_survivor" s ON s."loser" = picked."id";
--> statement-breakpoint
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT conrelid::regclass AS tbl, conname FROM pg_constraint
    WHERE connamespace = 'public'::regnamespace AND contype = 'f'
      AND (confrelid = 'codebases'::regclass OR pg_get_constraintdef(oid) ~ 'codebase')
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.tbl, r.conname);
  END LOOP;
END $$;
--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "repo_binding_id" text;
--> statement-breakpoint
UPDATE "tasks" t SET "repo_binding_id" = r."repo_binding_id" FROM "codebase_repo" r WHERE r."codebase_id" = t."codebase_id";
--> statement-breakpoint
ALTER TABLE "runner_codebase_grants" RENAME TO "runner_team_grants";
--> statement-breakpoint
ALTER TABLE "codebase_delivery_settings" RENAME TO "team_delivery_settings";
--> statement-breakpoint
ALTER TABLE "codebase_kit_policy_overrides" RENAME TO "team_kit_policy_overrides";
--> statement-breakpoint
ALTER TABLE "codebase_kits" RENAME TO "team_kits";
--> statement-breakpoint
ALTER TABLE "agent_launch_snapshots" DROP CONSTRAINT IF EXISTS "agent_launch_snapshots_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "change_request_observations" DROP CONSTRAINT IF EXISTS "change_request_observations_request_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "change_request_observations" DROP CONSTRAINT IF EXISTS "change_request_observations_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "change_request_ownership_transitions" DROP CONSTRAINT IF EXISTS "change_request_ownership_transitions_request_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "change_request_reviews" DROP CONSTRAINT IF EXISTS "change_request_reviews_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "change_request_reviews" DROP CONSTRAINT IF EXISTS "change_request_reviews_change_request_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "change_request_reviews" DROP CONSTRAINT IF EXISTS "change_request_reviews_step_attempt_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "change_requests" DROP CONSTRAINT IF EXISTS "change_requests_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "change_requests" DROP CONSTRAINT IF EXISTS "change_requests_step_attempt_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "change_requests" DROP CONSTRAINT IF EXISTS "change_requests_repo_binding_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "context_embeddings" DROP CONSTRAINT IF EXISTS "context_embeddings_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "context_embeddings" DROP CONSTRAINT IF EXISTS "context_embeddings_task_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "context_feedback" DROP CONSTRAINT IF EXISTS "context_feedback_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "context_packs" DROP CONSTRAINT IF EXISTS "context_packs_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "effect_intents" DROP CONSTRAINT IF EXISTS "effect_intents_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "external_effects" DROP CONSTRAINT IF EXISTS "external_effects_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "proposals" DROP CONSTRAINT IF EXISTS "proposals_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "proposals" DROP CONSTRAINT IF EXISTS "proposals_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "questions" DROP CONSTRAINT IF EXISTS "questions_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "repo_bindings" DROP CONSTRAINT IF EXISTS "repo_bindings_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "runner_team_grants" DROP CONSTRAINT IF EXISTS "runner_codebase_grants_runner_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "runner_team_grants" DROP CONSTRAINT IF EXISTS "runner_codebase_grants_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "runners" DROP CONSTRAINT IF EXISTS "runners_scope_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT IF EXISTS "runs_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "step_attempt_history" DROP CONSTRAINT IF EXISTS "step_attempt_history_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "step_attempts" DROP CONSTRAINT IF EXISTS "step_attempts_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "tasks" DROP CONSTRAINT IF EXISTS "tasks_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "tasks" DROP CONSTRAINT IF EXISTS "tasks_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "team_delivery_settings" DROP CONSTRAINT IF EXISTS "codebase_delivery_settings_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "team_delivery_settings" DROP CONSTRAINT IF EXISTS "codebase_delivery_settings_default_binding_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "team_kit_policy_overrides" DROP CONSTRAINT IF EXISTS "codebase_kit_policy_overrides_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "team_kit_policy_overrides" DROP CONSTRAINT IF EXISTS "codebase_kit_policy_overrides_assignment_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "team_kits" DROP CONSTRAINT IF EXISTS "codebase_kits_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "team_kits" DROP CONSTRAINT IF EXISTS "codebase_kits_kit_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "team_kits" DROP CONSTRAINT IF EXISTS "codebase_kits_assignment_kit_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "work_sessions" DROP CONSTRAINT IF EXISTS "work_sessions_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "workspace_policy_kit_backfill_outcomes" DROP CONSTRAINT IF EXISTS "workspace_policy_kit_backfill_outcomes_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "delivery_attempt_effects" DROP CONSTRAINT IF EXISTS "delivery_attempt_effects_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "delivery_attempt_effects" DROP CONSTRAINT IF EXISTS "delivery_attempt_effects_attempt_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "delivery_attempt_observations" DROP CONSTRAINT IF EXISTS "delivery_attempt_observations_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "delivery_attempt_observations" DROP CONSTRAINT IF EXISTS "delivery_attempt_observations_attempt_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "delivery_attempts" DROP CONSTRAINT IF EXISTS "delivery_attempts_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "delivery_attempts" DROP CONSTRAINT IF EXISTS "delivery_attempts_task_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "delivery_attempts" DROP CONSTRAINT IF EXISTS "delivery_attempts_change_request_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "delivery_policies" DROP CONSTRAINT IF EXISTS "delivery_policies_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "delivery_policies" DROP CONSTRAINT IF EXISTS "delivery_policies_repo_binding_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "delivery_policies" DROP CONSTRAINT IF EXISTS "delivery_policies_epic_task_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "epic_delivery_facts" DROP CONSTRAINT IF EXISTS "epic_delivery_facts_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "epic_delivery_facts" DROP CONSTRAINT IF EXISTS "epic_delivery_facts_epic_task_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "epic_delivery_facts" DROP CONSTRAINT IF EXISTS "epic_delivery_facts_task_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "epic_delivery_facts" DROP CONSTRAINT IF EXISTS "epic_delivery_facts_attempt_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "epic_delivery_writer_leases" DROP CONSTRAINT IF EXISTS "epic_delivery_writer_leases_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "epic_delivery_writer_leases" DROP CONSTRAINT IF EXISTS "epic_delivery_writer_leases_epic_task_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "epic_delivery_writer_leases" DROP CONSTRAINT IF EXISTS "epic_delivery_writer_leases_repo_binding_codebase_fkey";
--> statement-breakpoint
ALTER TABLE "approved_verifications" DROP CONSTRAINT IF EXISTS "approved_verifications_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "control_commands" DROP CONSTRAINT IF EXISTS "control_commands_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "run_artifacts" DROP CONSTRAINT IF EXISTS "run_artifacts_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "run_events" DROP CONSTRAINT IF EXISTS "run_events_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "run_messages" DROP CONSTRAINT IF EXISTS "run_messages_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "run_verifications" DROP CONSTRAINT IF EXISTS "run_verifications_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "standing_constraints" DROP CONSTRAINT IF EXISTS "standing_constraints_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "verification_evidence" DROP CONSTRAINT IF EXISTS "verification_evidence_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "work_units" DROP CONSTRAINT IF EXISTS "work_units_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "lifecycle_cases" DROP CONSTRAINT IF EXISTS "lifecycle_cases_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "lifecycle_cases" DROP CONSTRAINT IF EXISTS "lifecycle_cases_codebase_workspace_fkey";
--> statement-breakpoint
ALTER TABLE "secrets" DROP CONSTRAINT IF EXISTS "secrets_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "deploy_bindings" DROP CONSTRAINT IF EXISTS "deploy_bindings_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "marketplace_additions" DROP CONSTRAINT IF EXISTS "marketplace_additions_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "packages" DROP CONSTRAINT IF EXISTS "packages_codebase_id_codebases_id_fkey";
--> statement-breakpoint
ALTER TABLE "runners" DROP CONSTRAINT IF EXISTS "runners_scope_shape_check";
--> statement-breakpoint
ALTER TABLE "lifecycle_cases" DROP CONSTRAINT IF EXISTS "lifecycle_cases_subject_kind_check";
--> statement-breakpoint
ALTER TABLE "deploy_bindings" DROP CONSTRAINT IF EXISTS "deploy_bindings_layer_check";
--> statement-breakpoint
ALTER TABLE "packages" DROP CONSTRAINT IF EXISTS "packages_layer_check";
--> statement-breakpoint
ALTER TABLE "agent_launch_snapshots" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "change_request_observations" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "change_request_ownership_transitions" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "change_request_reviews" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "change_requests" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "context_embeddings" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "context_feedback" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "context_packs" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "effect_intents" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "external_effects" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "proposals" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "questions" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "repo_bindings" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "runner_team_grants" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "runners" RENAME COLUMN "scope_codebase_id" TO "scope_team_id";
--> statement-breakpoint
ALTER TABLE "runners" RENAME COLUMN "codebase_access_mode" TO "team_access_mode";
--> statement-breakpoint
ALTER TABLE "runs" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "step_attempt_history" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "step_attempts" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "team_delivery_settings" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "team_kit_policy_overrides" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "team_kits" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "work_sessions" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "workspace_policy_kit_backfill_outcomes" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "workspace_policy_kit_backfill_outcomes" RENAME COLUMN "codebase_name" TO "team_name";
--> statement-breakpoint
ALTER TABLE "delivery_attempt_effects" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "delivery_attempt_observations" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "delivery_attempts" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "delivery_policies" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "epic_delivery_facts" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "epic_delivery_writer_leases" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "approved_verifications" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "control_commands" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "event_loop_starts" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "run_artifacts" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "run_events" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "run_messages" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "run_verifications" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "standing_constraints" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "verification_evidence" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "work_units" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "lifecycle_cases" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "lifecycle_tombstones" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "work_follows" RENAME COLUMN "target_codebase_id" TO "target_team_id";
--> statement-breakpoint
ALTER TABLE "run_secret_deliveries" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "secrets" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "deploy_bindings" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "marketplace_additions" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "package_resources" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "packages" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "team_kit_policy_overrides" RENAME CONSTRAINT "codebase_kit_policy_overrides_kind_check" TO "team_kit_policy_overrides_kind_check";
--> statement-breakpoint
ALTER TABLE "team_kits" RENAME CONSTRAINT "codebase_kits_provenance_check" TO "team_kits_provenance_check";
--> statement-breakpoint
ALTER TABLE "team_kits" RENAME CONSTRAINT "codebase_kits_policy_provenance_check" TO "team_kits_policy_provenance_check";
--> statement-breakpoint
ALTER INDEX "agent_launch_snapshots_codebase_id_idx" RENAME TO "agent_launch_snapshots_team_id_idx";
--> statement-breakpoint
ALTER INDEX "change_request_reviews_codebase_id_idx" RENAME TO "change_request_reviews_team_id_idx";
--> statement-breakpoint
ALTER INDEX "change_requests_codebase_status_updated_idx" RENAME TO "change_requests_team_status_updated_idx";
--> statement-breakpoint
ALTER INDEX "change_requests_codebase_updated_idx" RENAME TO "change_requests_team_updated_idx";
--> statement-breakpoint
ALTER INDEX "change_requests_id_codebase_id_uidx" RENAME TO "change_requests_id_team_id_uidx";
--> statement-breakpoint
ALTER INDEX "context_embeddings_codebase_status_idx" RENAME TO "context_embeddings_team_status_idx";
--> statement-breakpoint
ALTER INDEX "context_packs_codebase_id_idx" RENAME TO "context_packs_team_id_idx";
--> statement-breakpoint
ALTER INDEX "proposals_codebase_status_created_idx" RENAME TO "proposals_team_status_created_idx";
--> statement-breakpoint
ALTER INDEX "proposals_codebase_created_idx" RENAME TO "proposals_team_created_idx";
--> statement-breakpoint
ALTER INDEX "proposals_codebase_workspace_created_idx" RENAME TO "proposals_team_workspace_created_idx";
--> statement-breakpoint
ALTER INDEX "questions_codebase_status_updated_idx" RENAME TO "questions_team_status_updated_idx";
--> statement-breakpoint
ALTER INDEX "questions_codebaseless_status_idx" RENAME TO "questions_teamless_status_idx";
--> statement-breakpoint
ALTER INDEX "runner_codebase_grants_runner_codebase_uidx" RENAME TO "runner_team_grants_runner_team_uidx";
--> statement-breakpoint
ALTER INDEX "runner_codebase_grants_workspace_codebase_idx" RENAME TO "runner_team_grants_workspace_team_idx";
--> statement-breakpoint
ALTER INDEX "runs_codebase_status_updated_idx" RENAME TO "runs_team_status_updated_idx";
--> statement-breakpoint
ALTER INDEX "runs_codebase_created_idx" RENAME TO "runs_team_created_idx";
--> statement-breakpoint
ALTER INDEX "runs_codebaseless_status_updated_idx" RENAME TO "runs_teamless_status_updated_idx";
--> statement-breakpoint
ALTER INDEX "step_attempts_id_codebase_id_uidx" RENAME TO "step_attempts_id_team_id_uidx";
--> statement-breakpoint
ALTER INDEX "tasks_codebase_updated_idx" RENAME TO "tasks_team_updated_idx";
--> statement-breakpoint
ALTER INDEX "tasks_id_codebase_id_uidx" RENAME TO "tasks_id_team_id_uidx";
--> statement-breakpoint
ALTER INDEX "codebase_delivery_settings_workspace_idx" RENAME TO "team_delivery_settings_workspace_idx";
--> statement-breakpoint
ALTER INDEX "codebase_kit_policy_overrides_workspace_idx" RENAME TO "team_kit_policy_overrides_workspace_idx";
--> statement-breakpoint
ALTER INDEX "codebase_kit_policy_overrides_codebase_assignment_uidx" RENAME TO "team_kit_policy_overrides_team_assignment_uidx";
--> statement-breakpoint
ALTER INDEX "codebase_kits_kit_id_idx" RENAME TO "team_kits_kit_id_idx";
--> statement-breakpoint
ALTER INDEX "codebase_kits_workspace_assignment_idx" RENAME TO "team_kits_workspace_assignment_idx";
--> statement-breakpoint
ALTER INDEX "codebase_kits_codebase_kit_uidx" RENAME TO "team_kits_team_kit_uidx";
--> statement-breakpoint
ALTER INDEX "work_sessions_codebase_id_idx" RENAME TO "work_sessions_team_id_idx";
--> statement-breakpoint
ALTER INDEX "workspace_policy_kit_backfill_outcomes_batch_codebase_uidx" RENAME TO "workspace_policy_kit_backfill_outcomes_batch_team_uidx";
--> statement-breakpoint
ALTER INDEX "delivery_attempts_id_codebase_uidx" RENAME TO "delivery_attempts_id_team_uidx";
--> statement-breakpoint
ALTER INDEX "approved_verifications_codebase_name_idx" RENAME TO "approved_verifications_team_name_idx";
--> statement-breakpoint
ALTER INDEX "run_artifacts_codebase_created_idx" RENAME TO "run_artifacts_team_created_idx";
--> statement-breakpoint
ALTER INDEX "lifecycle_cases_codebase_idx" RENAME TO "lifecycle_cases_team_idx";
--> statement-breakpoint
ALTER INDEX "work_follows_workspace_codebase_idx" RENAME TO "work_follows_workspace_team_idx";
--> statement-breakpoint
ALTER INDEX "secrets_codebase_name_uidx" RENAME TO "secrets_team_name_uidx";
--> statement-breakpoint
ALTER INDEX "secrets_workspace_codebase_name_idx" RENAME TO "secrets_workspace_team_name_idx";
--> statement-breakpoint
ALTER INDEX "marketplace_additions_codebase_open_uidx" RENAME TO "marketplace_additions_team_open_uidx";
--> statement-breakpoint
ALTER INDEX "package_resources_codebase_uidx" RENAME TO "package_resources_team_uidx";
--> statement-breakpoint
ALTER INDEX "packages_codebase_name_uidx" RENAME TO "packages_team_name_uidx";
--> statement-breakpoint
ALTER TABLE "approval_queue_snapshots" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "events" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "schedule_fire_ledger" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "schedule_versions" RENAME COLUMN "codebase_id" TO "team_id";
--> statement-breakpoint
ALTER TABLE "approval_queue_snapshots" ALTER COLUMN "team_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "change_request_observations" ALTER COLUMN "team_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "change_request_ownership_transitions" ALTER COLUMN "team_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "change_request_reviews" ALTER COLUMN "team_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "change_requests" ALTER COLUMN "team_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "repo_bindings" ALTER COLUMN "team_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "approved_verifications" ALTER COLUMN "team_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "run_verifications" ALTER COLUMN "team_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "standing_constraints" ALTER COLUMN "team_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "verification_evidence" ALTER COLUMN "team_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TRIGGER "runner_codebase_grants_scope_trigger" ON "runner_team_grants" RENAME TO "runner_team_grants_scope_trigger";
--> statement-breakpoint
ALTER TRIGGER "runners_clear_codebase_grants_trigger" ON "runners" RENAME TO "runners_clear_team_grants_trigger";
--> statement-breakpoint
ALTER FUNCTION "kitman_assert_runner_codebase_grant_scope"() RENAME TO "kitman_assert_runner_team_grant_scope";
--> statement-breakpoint
ALTER FUNCTION "kitman_clear_runner_codebase_grants_on_rescope"() RENAME TO "kitman_clear_runner_team_grants_on_rescope";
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
      'teamId', NEW."team_id",
      'workUnitId', NEW."step_attempt_id",
      'questionId', NEW."id",
      'claimable', false
    )::text
  );

  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_assert_runner_team_grant_scope()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  runner_workspace_id text;
  runner_team_access_mode text;
BEGIN
  SELECT workspace_id, team_access_mode
    INTO runner_workspace_id, runner_team_access_mode
    FROM runners
   WHERE id = NEW.runner_id;

  IF runner_workspace_id IS NULL
     OR runner_workspace_id <> NEW.workspace_id
     OR runner_team_access_mode IS DISTINCT FROM 'selected' THEN
    RAISE EXCEPTION 'Runner Team grants require a same-Workspace Runner with selected Team access';
  END IF;

  RETURN NEW;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_clear_runner_team_grants_on_rescope()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NEW.team_access_mode IS DISTINCT FROM 'selected' THEN
    DELETE FROM runner_team_grants WHERE runner_id = NEW.id;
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
      json_build_object('workspaceId', "runs"."workspace_id", 'teamId', "runs"."team_id", 'runId', "runs"."id", 'runSettled', true)::text
    )
    FROM "runs"
    WHERE "runs"."id" = NEW."run_id" AND "runs"."status" IN ('completed', 'failed', 'canceled');
  END IF;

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
    json_build_object('workspaceId', NEW."workspace_id", 'teamId', NEW."team_id", 'runId', NEW."id", 'runSettled', true)::text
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
      'teamId', "step_attempts"."team_id",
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
        'teamId', NEW."team_id",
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
          'teamId', NEW."team_id",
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
        'teamId', NEW."team_id",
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

  SELECT "id", "workspace_id", "team_id", "task_id", "status", "package_bundle_digest" INTO "run" FROM "runs" WHERE "id" = "changed_run_id";

  IF NOT FOUND OR "run"."package_bundle_digest" IS NULL THEN
    RETURN NULL;
  END IF;

  IF NOT "seen" THEN
    PERFORM set_config('kitman.live_run_steps', "published" || ' ' || "changed_run_id" || ' ', true);
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('kitman.live_events.commit_order', 0));

  INSERT INTO "live_events" ("id", "workspace_id", "team_id", "task_id", "type", "source", "subject", "data_json")
  VALUES (
    "event_id",
    "run"."workspace_id",
    "run"."team_id",
    "run"."task_id",
    CASE WHEN TG_TABLE_NAME = 'runs' THEN 'dev.kitman.run.status.changed.v1' ELSE 'dev.kitman.run.step.changed.v1' END,
    'kitman.program_run',
    'run:' || "run"."id",
    jsonb_strip_nulls(jsonb_build_object(
      'kind', 'run',
      'operation', CASE WHEN TG_TABLE_NAME = 'runs' THEN 'status_changed' ELSE 'updated' END,
      'workspaceId', "run"."workspace_id",
      'teamId', "run"."team_id",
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
DELETE FROM "change_requests" WHERE ctid IN (
  SELECT ctid FROM (
    SELECT t.ctid, row_number() OVER (PARTITION BY coalesce(s."survivor", t."repo_binding_id"), t."provider", t."host", t."provider_repository_id", t."external_id" ORDER BY (s."loser" IS NULL) DESC, t."created_at", t."id") AS n
    FROM "change_requests" t LEFT JOIN "repo_survivor" s ON s."loser" = t."repo_binding_id"
    WHERE t."repo_binding_id" IS NOT NULL) ranked
  WHERE n > 1);
--> statement-breakpoint
UPDATE "change_requests" t SET "repo_binding_id" = s."survivor" FROM "repo_survivor" s WHERE t."repo_binding_id" = s."loser";
--> statement-breakpoint
DELETE FROM "delivery_policies" WHERE ctid IN (
  SELECT ctid FROM (
    SELECT t.ctid, row_number() OVER (PARTITION BY coalesce(s."survivor", t."repo_binding_id"), t."workspace_id", t."epic_task_id", t."version" ORDER BY (s."loser" IS NULL) DESC, t."id") AS n
    FROM "delivery_policies" t LEFT JOIN "repo_survivor" s ON s."loser" = t."repo_binding_id"
    WHERE t."repo_binding_id" IS NOT NULL) ranked
  WHERE n > 1);
--> statement-breakpoint
UPDATE "delivery_policies" t SET "repo_binding_id" = s."survivor" FROM "repo_survivor" s WHERE t."repo_binding_id" = s."loser";
--> statement-breakpoint
DELETE FROM "approved_verifications" WHERE ctid IN (
  SELECT ctid FROM (
    SELECT t.ctid, row_number() OVER (PARTITION BY coalesce(s."survivor", t."repo_binding_id"), t."name" ORDER BY (s."loser" IS NULL) DESC, t."created_at", t."id") AS n
    FROM "approved_verifications" t LEFT JOIN "repo_survivor" s ON s."loser" = t."repo_binding_id"
    WHERE t."repo_binding_id" IS NOT NULL) ranked
  WHERE n > 1);
--> statement-breakpoint
UPDATE "approved_verifications" t SET "repo_binding_id" = s."survivor" FROM "repo_survivor" s WHERE t."repo_binding_id" = s."loser";
--> statement-breakpoint
DELETE FROM "standing_constraints" WHERE ctid IN (
  SELECT ctid FROM (
    SELECT t.ctid, row_number() OVER (PARTITION BY coalesce(s."survivor", t."repo_binding_id"), t."text" ORDER BY (s."loser" IS NULL) DESC, t."id") AS n
    FROM "standing_constraints" t LEFT JOIN "repo_survivor" s ON s."loser" = t."repo_binding_id"
    WHERE t."repo_binding_id" IS NOT NULL) ranked
  WHERE n > 1);
--> statement-breakpoint
UPDATE "standing_constraints" t SET "repo_binding_id" = s."survivor" FROM "repo_survivor" s WHERE t."repo_binding_id" = s."loser";
--> statement-breakpoint
DELETE FROM "verification_evidence" WHERE ctid IN (
  SELECT ctid FROM (
    SELECT t.ctid, row_number() OVER (PARTITION BY coalesce(s."survivor", t."repo_binding_id"), t."tree_fingerprint", t."name", t."command" ORDER BY (s."loser" IS NULL) DESC, t."id") AS n
    FROM "verification_evidence" t LEFT JOIN "repo_survivor" s ON s."loser" = t."repo_binding_id"
    WHERE t."repo_binding_id" IS NOT NULL) ranked
  WHERE n > 1);
--> statement-breakpoint
UPDATE "verification_evidence" t SET "repo_binding_id" = s."survivor" FROM "repo_survivor" s WHERE t."repo_binding_id" = s."loser";
--> statement-breakpoint
DELETE FROM "deploy_bindings" WHERE ctid IN (
  SELECT ctid FROM (
    SELECT t.ctid, row_number() OVER (PARTITION BY coalesce(s."survivor", t."repo_binding_id"), t."branch", t."package_name", t."layer", t."team_id" ORDER BY (s."loser" IS NULL) DESC, t."created_at", t."id") AS n
    FROM "deploy_bindings" t LEFT JOIN "repo_survivor" s ON s."loser" = t."repo_binding_id"
    WHERE t."repo_binding_id" IS NOT NULL) ranked
  WHERE n > 1);
--> statement-breakpoint
UPDATE "deploy_bindings" t SET "repo_binding_id" = s."survivor" FROM "repo_survivor" s WHERE t."repo_binding_id" = s."loser";
--> statement-breakpoint
UPDATE "runs" t SET "repo_binding_id" = s."survivor" FROM "repo_survivor" s WHERE t."repo_binding_id" = s."loser";
--> statement-breakpoint
UPDATE "step_attempts" t SET "repo_binding_id" = s."survivor" FROM "repo_survivor" s WHERE t."repo_binding_id" = s."loser";
--> statement-breakpoint
UPDATE "epic_delivery_writer_leases" t SET "repo_binding_id" = s."survivor" FROM "repo_survivor" s WHERE t."repo_binding_id" = s."loser";
--> statement-breakpoint
UPDATE "run_verifications" t SET "repo_binding_id" = s."survivor" FROM "repo_survivor" s WHERE t."repo_binding_id" = s."loser";
--> statement-breakpoint
UPDATE "step_attempt_checkpoints" t SET "repo_binding_id" = s."survivor" FROM "repo_survivor" s WHERE t."repo_binding_id" = s."loser";
--> statement-breakpoint
UPDATE "marketplace_additions" t SET "repo_binding_id" = s."survivor" FROM "repo_survivor" s WHERE t."repo_binding_id" = s."loser";
--> statement-breakpoint
UPDATE "team_delivery_settings" t SET "default_repo_binding_id" = s."survivor" FROM "repo_survivor" s WHERE t."default_repo_binding_id" = s."loser";
--> statement-breakpoint
DELETE FROM "repo_bindings" WHERE "id" IN (SELECT "loser" FROM "repo_survivor");
--> statement-breakpoint
DELETE FROM "runner_team_grants" WHERE ctid IN (
  SELECT ctid FROM (
    SELECT t.ctid, row_number() OVER (PARTITION BY t."workspace_id", m."team_id", t."runner_id" ORDER BY t."created_at", t."id") AS n
    FROM "runner_team_grants" t LEFT JOIN "codebase_team" m ON m."codebase_id" = t."team_id") ranked
  WHERE n > 1);
--> statement-breakpoint
DELETE FROM "team_kits" WHERE ctid IN (
  SELECT ctid FROM (
    SELECT t.ctid, row_number() OVER (PARTITION BY t."workspace_id", m."team_id", t."kit_id" ORDER BY (t."provenance" = 'explicit') DESC, t."created_at", t."id") AS n
    FROM "team_kits" t LEFT JOIN "codebase_team" m ON m."codebase_id" = t."team_id") ranked
  WHERE n > 1);
--> statement-breakpoint
DELETE FROM "team_kit_policy_overrides" WHERE ctid IN (
  SELECT ctid FROM (
    SELECT t.ctid, row_number() OVER (PARTITION BY t."workspace_id", m."team_id", t."workspace_kit_assignment_id" ORDER BY t."created_at", t."id") AS n
    FROM "team_kit_policy_overrides" t LEFT JOIN "codebase_team" m ON m."codebase_id" = t."team_id") ranked
  WHERE n > 1);
--> statement-breakpoint
DELETE FROM "workspace_policy_kit_backfill_outcomes" WHERE ctid IN (
  SELECT ctid FROM (
    SELECT t.ctid, row_number() OVER (PARTITION BY t."workspace_id", m."team_id", t."backfill_id" ORDER BY t."updated_at" DESC, t."id") AS n
    FROM "workspace_policy_kit_backfill_outcomes" t LEFT JOIN "codebase_team" m ON m."codebase_id" = t."team_id") ranked
  WHERE n > 1);
--> statement-breakpoint
DELETE FROM "team_delivery_settings" WHERE ctid IN (
  SELECT ctid FROM (
    SELECT t.ctid, row_number() OVER (PARTITION BY t."workspace_id", m."team_id" ORDER BY t."updated_at" DESC, t."team_id") AS n
    FROM "team_delivery_settings" t LEFT JOIN "codebase_team" m ON m."codebase_id" = t."team_id") ranked
  WHERE n > 1);
--> statement-breakpoint
DELETE FROM "secrets" WHERE ctid IN (
  SELECT ctid FROM (
    SELECT t.ctid, row_number() OVER (PARTITION BY t."workspace_id", m."team_id", t."name" ORDER BY t."set_at" DESC, t."id") AS n
    FROM "secrets" t LEFT JOIN "codebase_team" m ON m."codebase_id" = t."team_id") ranked
  WHERE n > 1);
--> statement-breakpoint
DELETE FROM "packages" WHERE ctid IN (
  SELECT ctid FROM (
    SELECT t.ctid, row_number() OVER (PARTITION BY t."workspace_id", m."team_id", t."name" ORDER BY (SELECT max(v."deployed_at") FROM "package_versions" v WHERE v."package_id" = t."id") DESC NULLS LAST, t."created_at" DESC, t."id") AS n
    FROM "packages" t LEFT JOIN "codebase_team" m ON m."codebase_id" = t."team_id") ranked
  WHERE n > 1);
--> statement-breakpoint
DELETE FROM "package_resources" WHERE ctid IN (
  SELECT ctid FROM (
    SELECT t.ctid, row_number() OVER (PARTITION BY t."workspace_id", m."team_id", t."kind", t."resource_id" ORDER BY t."package_id") AS n
    FROM "package_resources" t LEFT JOIN "codebase_team" m ON m."codebase_id" = t."team_id") ranked
  WHERE n > 1);
--> statement-breakpoint
DELETE FROM "marketplace_additions" WHERE ctid IN (
  SELECT ctid FROM (
    SELECT t.ctid, row_number() OVER (PARTITION BY t."workspace_id", m."team_id", t."item_id", (t."status" = 'open'), CASE WHEN t."status" = 'open' THEN '' ELSE t."id" END ORDER BY t."created_at", t."id") AS n
    FROM "marketplace_additions" t LEFT JOIN "codebase_team" m ON m."codebase_id" = t."team_id") ranked
  WHERE n > 1);
--> statement-breakpoint
DELETE FROM "deploy_bindings" WHERE ctid IN (
  SELECT ctid FROM (
    SELECT t.ctid, row_number() OVER (PARTITION BY t."workspace_id", m."team_id", t."repo_binding_id", t."branch", t."package_name" ORDER BY t."created_at", t."id") AS n
    FROM "deploy_bindings" t LEFT JOIN "codebase_team" m ON m."codebase_id" = t."team_id") ranked
  WHERE n > 1);
--> statement-breakpoint
UPDATE "agent_launch_snapshots" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "change_request_observations" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "change_request_ownership_transitions" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "change_request_reviews" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "change_requests" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "context_embeddings" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "context_feedback" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "context_packs" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "effect_intents" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "external_effects" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "proposals" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "questions" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "repo_bindings" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "runners" t SET "scope_team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."scope_team_id";
--> statement-breakpoint
UPDATE "runs" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "step_attempt_history" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "step_attempts" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "work_sessions" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
DELETE FROM "workspace_policy_kit_backfill_outcomes" t USING "codebase_team" m WHERE m."codebase_id" = t."team_id" AND m."team_id" IS NULL;
--> statement-breakpoint
UPDATE "workspace_policy_kit_backfill_outcomes" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
DELETE FROM "delivery_attempt_effects" t USING "codebase_team" m WHERE m."codebase_id" = t."team_id" AND m."team_id" IS NULL;
--> statement-breakpoint
UPDATE "delivery_attempt_effects" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
DELETE FROM "delivery_attempt_observations" t USING "codebase_team" m WHERE m."codebase_id" = t."team_id" AND m."team_id" IS NULL;
--> statement-breakpoint
UPDATE "delivery_attempt_observations" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
DELETE FROM "delivery_attempts" t USING "codebase_team" m WHERE m."codebase_id" = t."team_id" AND m."team_id" IS NULL;
--> statement-breakpoint
UPDATE "delivery_attempts" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "delivery_policies" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
DELETE FROM "epic_delivery_facts" t USING "codebase_team" m WHERE m."codebase_id" = t."team_id" AND m."team_id" IS NULL;
--> statement-breakpoint
UPDATE "epic_delivery_facts" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
DELETE FROM "epic_delivery_writer_leases" t USING "codebase_team" m WHERE m."codebase_id" = t."team_id" AND m."team_id" IS NULL;
--> statement-breakpoint
UPDATE "epic_delivery_writer_leases" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "approved_verifications" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "control_commands" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "event_loop_starts" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "run_artifacts" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "run_events" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "run_messages" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "run_verifications" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "standing_constraints" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "verification_evidence" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "work_units" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "lifecycle_cases" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "lifecycle_tombstones" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "work_follows" t SET "target_team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."target_team_id";
--> statement-breakpoint
UPDATE "run_secret_deliveries" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "secrets" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "deploy_bindings" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "marketplace_additions" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "package_resources" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "packages" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
DELETE FROM "runner_team_grants" t USING "codebase_team" m WHERE m."codebase_id" = t."team_id" AND m."team_id" IS NULL;
--> statement-breakpoint
UPDATE "runner_team_grants" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
DELETE FROM "team_delivery_settings" t USING "codebase_team" m WHERE m."codebase_id" = t."team_id" AND m."team_id" IS NULL;
--> statement-breakpoint
UPDATE "team_delivery_settings" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
DELETE FROM "team_kit_policy_overrides" t USING "codebase_team" m WHERE m."codebase_id" = t."team_id" AND m."team_id" IS NULL;
--> statement-breakpoint
UPDATE "team_kit_policy_overrides" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
DELETE FROM "team_kits" t USING "codebase_team" m WHERE m."codebase_id" = t."team_id" AND m."team_id" IS NULL;
--> statement-breakpoint
UPDATE "team_kits" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "approval_queue_snapshots" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "events" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "schedule_fire_ledger" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "schedule_versions" t SET "team_id" = m."team_id" FROM "codebase_team" m WHERE m."codebase_id" = t."team_id";
--> statement-breakpoint
UPDATE "runners" SET "scope_kind" = CASE WHEN "scope_team_id" IS NULL THEN 'workspace' ELSE 'team' END,
  "team_access_mode" = CASE WHEN "scope_team_id" IS NULL THEN 'selected' END
WHERE "scope_kind" = 'codebase';
--> statement-breakpoint
UPDATE "packages" SET "layer" = CASE WHEN "team_id" IS NULL THEN 'workspace' ELSE 'team' END WHERE "layer" = 'codebase';
--> statement-breakpoint
UPDATE "deploy_bindings" SET "layer" = CASE WHEN "team_id" IS NULL THEN 'workspace' ELSE 'team' END WHERE "layer" = 'codebase';
--> statement-breakpoint
UPDATE "runs" SET "loop_layer" = CASE WHEN "team_id" IS NULL THEN 'workspace' ELSE 'team' END WHERE "loop_layer" = 'codebase';
--> statement-breakpoint
UPDATE "context_embeddings" SET "visibility" = 'team' WHERE "visibility" = 'codebase';
--> statement-breakpoint
UPDATE "proposals" SET "target_type" = 'team_context' WHERE "target_type" = 'codebase_context';
--> statement-breakpoint
UPDATE "proposal_applications" SET "target_type" = 'team_context' WHERE "target_type" = 'codebase_context';
--> statement-breakpoint
UPDATE "memories" t SET "scope_type" = CASE WHEN m."team_id" IS NULL THEN 'workspace' ELSE 'team' END,
  "scope_id" = coalesce(m."team_id", m."workspace_id")
FROM "codebase_team" m WHERE t."scope_type" = 'codebase' AND t."scope_id" = m."codebase_id";
--> statement-breakpoint
UPDATE "decisions" t SET "scope_type" = CASE WHEN m."team_id" IS NULL THEN 'workspace' ELSE 'team' END,
  "scope_id" = coalesce(m."team_id", m."workspace_id")
FROM "codebase_team" m WHERE t."scope_type" = 'codebase' AND t."scope_id" = m."codebase_id";
--> statement-breakpoint
UPDATE "kit_installations" t SET "scope_type" = CASE WHEN m."team_id" IS NULL THEN 'workspace' ELSE 'team' END,
  "scope_id" = coalesce(m."team_id", m."workspace_id")
FROM "codebase_team" m WHERE t."scope_type" = 'codebase' AND t."scope_id" = m."codebase_id";
--> statement-breakpoint
UPDATE "kit_activations" t SET "scope_type" = CASE WHEN m."team_id" IS NULL THEN 'workspace' ELSE 'team' END,
  "scope_id" = coalesce(m."team_id", m."workspace_id")
FROM "codebase_team" m WHERE t."scope_type" = 'codebase' AND t."scope_id" = m."codebase_id";
--> statement-breakpoint
UPDATE "lifecycle_cases" t SET "subject_kind" = CASE WHEN m."team_id" IS NULL THEN 'workspace' ELSE 'team' END,
  "subject_id" = coalesce(m."team_id", m."workspace_id")
FROM "codebase_team" m WHERE t."subject_kind" = 'codebase' AND t."subject_id" = m."codebase_id";
--> statement-breakpoint
UPDATE "lifecycle_export_manifests" t SET "subject_kind" = CASE WHEN m."team_id" IS NULL THEN 'workspace' ELSE 'team' END,
  "subject_id" = coalesce(m."team_id", m."workspace_id")
FROM "codebase_team" m WHERE t."subject_kind" = 'codebase' AND t."subject_id" = m."codebase_id";
--> statement-breakpoint
UPDATE "lifecycle_tombstones" t SET "subject_kind" = CASE WHEN m."team_id" IS NULL THEN 'workspace' ELSE 'team' END,
  "subject_id" = coalesce(m."team_id", m."workspace_id")
FROM "codebase_team" m WHERE t."subject_kind" = 'codebase' AND t."subject_id" = m."codebase_id";
--> statement-breakpoint
UPDATE "lifecycle_holds" t SET "scope_kind" = CASE WHEN m."team_id" IS NULL THEN 'workspace' ELSE 'team' END,
  "scope_ref" = coalesce(m."team_id", m."workspace_id")
FROM "codebase_team" m WHERE t."scope_kind" = 'codebase' AND t."scope_ref" = m."codebase_id";
--> statement-breakpoint
UPDATE "notifications" t SET "subject_kind" = CASE WHEN m."team_id" IS NULL THEN 'workspace' ELSE 'team' END,
  "subject_id" = coalesce(m."team_id", m."workspace_id")
FROM "codebase_team" m WHERE t."subject_kind" = 'codebase' AND t."subject_id" = m."codebase_id";
--> statement-breakpoint
UPDATE "audit_events" t SET "entity_type" = CASE WHEN m."team_id" IS NULL THEN 'workspace' ELSE 'team' END,
  "entity_id" = coalesce(m."team_id", m."workspace_id")
FROM "codebase_team" m WHERE t."entity_type" = 'codebase' AND t."entity_id" = m."codebase_id";
--> statement-breakpoint
UPDATE "kit_activations" SET "activation_type" = 'team_attachment' WHERE "activation_type" = 'codebase_attachment';
--> statement-breakpoint
UPDATE "audit_events" SET "entity_type" = replace("entity_type", 'codebase', 'team') WHERE "entity_type" LIKE '%codebase%';
--> statement-breakpoint
UPDATE "audit_events" SET "action" = replace("action", 'codebase', 'team') WHERE "action" LIKE '%codebase%';
--> statement-breakpoint
CREATE FUNCTION pg_temp.codebase_repository(codebase text) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT to_jsonb(r."repo_binding_id") FROM "codebase_repo" r WHERE r."codebase_id" = codebase
$$;
--> statement-breakpoint
UPDATE "task_history" SET "event" = 'TaskRepositorySet', "payload_json" = jsonb_strip_nulls(jsonb_build_object(
  'event', 'TaskRepositorySet',
  'repoBindingId', pg_temp.codebase_repository("payload_json"->>'codebaseId'),
  'previousRepoBindingId', pg_temp.codebase_repository("payload_json"->>'previousCodebaseId')))
WHERE "event" = 'TaskCodebaseSet';
--> statement-breakpoint
UPDATE "saved_views" v SET "query_json" = jsonb_set(
  jsonb_set(v."query_json", '{filter,conditions}', coalesce((
    SELECT jsonb_agg(CASE WHEN c->>'field' = 'codebase' THEN jsonb_set(c || '{"field":"repository"}', '{value}', coalesce((
      SELECT jsonb_agg(DISTINCT x) FROM (
        SELECT CASE WHEN value = 'none' THEN to_jsonb(value) ELSE pg_temp.codebase_repository(value) END AS x
        FROM jsonb_array_elements_text(c->'value')) mapped WHERE x IS NOT NULL AND x <> 'null'::jsonb), '[]'::jsonb))
      ELSE c END ORDER BY ord)
    FROM jsonb_array_elements(v."query_json"->'filter'->'conditions') WITH ORDINALITY AS e(c, ord)), '[]'::jsonb)),
  '{grouping}', CASE WHEN v."query_json"->>'grouping' = 'codebase' THEN '"repository"'::jsonb ELSE v."query_json"->'grouping' END)
WHERE v."query_json"::text LIKE '%"codebase"%';
--> statement-breakpoint
CREATE TEMP TABLE "triage_rewrite" AS
SELECT r."id",
  coalesce((
    SELECT jsonb_agg(CASE WHEN c->>'field' = 'codebase'
      THEN jsonb_build_object('field', 'repository', 'repoBindingIds', coalesce((
        SELECT jsonb_agg(DISTINCT pg_temp.codebase_repository(id)) FROM jsonb_array_elements_text(c->'codebaseIds') AS ids(id)
        WHERE pg_temp.codebase_repository(id) IS NOT NULL), '[]'::jsonb), 'none', c->'none', 'negate', c->'negate')
      ELSE c END ORDER BY ord)
    FROM jsonb_array_elements(r."conditions_json") WITH ORDINALITY AS e(c, ord)), '[]'::jsonb) AS "conditions",
  coalesce((
    SELECT jsonb_agg(CASE WHEN a->>'kind' = 'setCodebase'
      THEN jsonb_strip_nulls(jsonb_build_object('kind', 'setRepository', 'repoBindingId', pg_temp.codebase_repository(a->>'codebaseId')))
      ELSE a END ORDER BY ord)
    FROM jsonb_array_elements(r."actions_json") WITH ORDINALITY AS e(a, ord)), '[]'::jsonb) AS "actions"
FROM "triage_rules" r
WHERE r."conditions_json"::text LIKE '%"codebase"%' OR r."actions_json"::text LIKE '%"setCodebase"%';
--> statement-breakpoint
-- A rule whose Codebases name no repository, or that set a Codebase with none, would now match or do something else: it is kept, turned off.
UPDATE "triage_rules" r SET
  "conditions_json" = coalesce((
    SELECT jsonb_agg(c ORDER BY ord) FROM jsonb_array_elements(w."conditions") WITH ORDINALITY AS e(c, ord)
    WHERE NOT (c->>'field' = 'repository' AND jsonb_array_length(c->'repoBindingIds') = 0 AND NOT (c->>'none')::boolean)), '[]'::jsonb),
  "actions_json" = w."actions",
  "enabled" = r."enabled" AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(w."conditions") c
      WHERE c->>'field' = 'repository' AND jsonb_array_length(c->'repoBindingIds') = 0 AND NOT (c->>'none')::boolean)
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(r."actions_json") a
      WHERE a->>'kind' = 'setCodebase' AND a ? 'codebaseId' AND pg_temp.codebase_repository(a->>'codebaseId') IS NULL)
FROM "triage_rewrite" w WHERE w."id" = r."id";
--> statement-breakpoint
-- What other records say about a Codebase in JSON now says it of its Team.
CREATE FUNCTION pg_temp.team_json(value text) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE m record;
BEGIN
  value := regexp_replace(value, '"codebase([A-Za-z_]*)"(\s*):', '"team\1"\2:', 'g');
  value := regexp_replace(value, '"([a-z]+)Codebase([A-Za-z]*)"(\s*):', '"\1Team\2"\3:', 'g');
  value := regexp_replace(value, '"codebase"(?!\s*:)', '"team"', 'g');
  value := regexp_replace(value, '"codebase_([a-z_]+)"(?!\s*:)', '"team_\1"', 'g');
  value := regexp_replace(value, '"([a-z_]+)_codebase_([a-z_]+)"(?!\s*:)', '"\1_team_\2"', 'g');
  FOR m IN SELECT "codebase_id", "team_id" FROM "codebase_team" WHERE "team_id" IS NOT NULL LOOP
    value := replace(value, '"' || m."codebase_id" || '"', '"' || m."team_id" || '"');
  END LOOP;
  RETURN value;
END $$;
--> statement-breakpoint
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT c.table_name, c.column_name FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
    WHERE c.table_schema = 'public' AND c.data_type = 'jsonb'
  LOOP
    EXECUTE format('UPDATE %I SET %I = pg_temp.team_json(%I::text)::jsonb WHERE %I::text ~ %L',
      r.table_name, r.column_name, r.column_name, r.column_name, '[cC]odebase');
  END LOOP;
END $$;
--> statement-breakpoint
DROP TABLE "codebases";
--> statement-breakpoint
DROP INDEX "repo_bindings_id_codebase_id_uidx";
--> statement-breakpoint
DROP INDEX "repo_bindings_codebase_provider_host_owner_name_uidx";
--> statement-breakpoint
DROP INDEX "live_events_codebase_created_idx";
--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "codebase_id";
--> statement-breakpoint
ALTER TABLE "live_events" DROP COLUMN "codebase_id";
--> statement-breakpoint
ALTER TABLE "context_embeddings" ALTER COLUMN "visibility" SET DEFAULT 'team';
--> statement-breakpoint
ALTER TABLE "context_packs" ALTER COLUMN "launch_brief_json" SET DEFAULT '{"mode":"implementation","taskTitle":"Unknown task","teamName":"Unknown team","summary":"No launch brief recorded."}';
--> statement-breakpoint
DROP INDEX "marketplace_additions_workspace_open_uidx";
--> statement-breakpoint
CREATE UNIQUE INDEX "marketplace_additions_workspace_open_uidx" ON "marketplace_additions" ("workspace_id","item_id") WHERE "status" = 'open' AND "team_id" IS NULL;
--> statement-breakpoint
DROP INDEX "marketplace_additions_team_open_uidx";
--> statement-breakpoint
CREATE UNIQUE INDEX "marketplace_additions_team_open_uidx" ON "marketplace_additions" ("team_id","item_id") WHERE "status" = 'open' AND "team_id" IS NOT NULL;
--> statement-breakpoint
DROP INDEX "secrets_workspace_name_uidx";
--> statement-breakpoint
CREATE UNIQUE INDEX "secrets_workspace_name_uidx" ON "secrets" ("workspace_id","name") WHERE "team_id" IS NULL;
--> statement-breakpoint
DROP INDEX "package_resources_workspace_uidx";
--> statement-breakpoint
CREATE UNIQUE INDEX "package_resources_workspace_uidx" ON "package_resources" ("workspace_id","kind","resource_id") WHERE "team_id" IS NULL;
--> statement-breakpoint
DROP INDEX "packages_workspace_name_uidx";
--> statement-breakpoint
CREATE UNIQUE INDEX "packages_workspace_name_uidx" ON "packages" ("workspace_id","name") WHERE "team_id" IS NULL;
--> statement-breakpoint
DROP INDEX "questions_teamless_status_idx";
--> statement-breakpoint
CREATE INDEX "questions_teamless_status_idx" ON "questions" ("workspace_id","status") WHERE "team_id" IS NULL;
--> statement-breakpoint
DROP INDEX "runs_teamless_status_updated_idx";
--> statement-breakpoint
CREATE INDEX "runs_teamless_status_updated_idx" ON "runs" ("workspace_id","status","updated_at") WHERE "team_id" IS NULL;
--> statement-breakpoint
CREATE INDEX "tasks_team_updated_idx" ON "tasks" ("team_id",date_trunc('milliseconds', "updated_at"),"id");
--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_id_team_id_uidx" ON "tasks" ("id","team_id");
--> statement-breakpoint
DROP INDEX "secrets_team_name_uidx";
--> statement-breakpoint
CREATE UNIQUE INDEX "secrets_team_name_uidx" ON "secrets" ("team_id","name") WHERE "team_id" IS NOT NULL;
--> statement-breakpoint
DROP INDEX "package_resources_team_uidx";
--> statement-breakpoint
CREATE UNIQUE INDEX "package_resources_team_uidx" ON "package_resources" ("team_id","kind","resource_id") WHERE "team_id" IS NOT NULL;
--> statement-breakpoint
DROP INDEX "packages_team_name_uidx";
--> statement-breakpoint
CREATE UNIQUE INDEX "packages_team_name_uidx" ON "packages" ("team_id","name") WHERE "team_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "repo_bindings_team_idx" ON "repo_bindings" ("team_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "repo_bindings_workspace_provider_host_owner_name_uidx" ON "repo_bindings" ("workspace_id","provider","host","owner","name");
--> statement-breakpoint
ALTER TABLE "agent_launch_snapshots" ADD CONSTRAINT "agent_launch_snapshots_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "change_request_observations" ADD CONSTRAINT "change_request_observations_request_team_fkey" FOREIGN KEY ("change_request_id","team_id") REFERENCES "change_requests"("id","team_id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "change_request_observations" ADD CONSTRAINT "change_request_observations_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "change_request_ownership_transitions" ADD CONSTRAINT "change_request_ownership_transitions_request_team_fkey" FOREIGN KEY ("change_request_id","team_id") REFERENCES "change_requests"("id","team_id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "change_request_reviews" ADD CONSTRAINT "change_request_reviews_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "change_request_reviews" ADD CONSTRAINT "change_request_reviews_change_request_team_fkey" FOREIGN KEY ("change_request_id","team_id") REFERENCES "change_requests"("id","team_id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "change_request_reviews" ADD CONSTRAINT "change_request_reviews_step_attempt_team_fkey" FOREIGN KEY ("step_attempt_id","team_id") REFERENCES "step_attempts"("id","team_id");
--> statement-breakpoint
ALTER TABLE "change_requests" ADD CONSTRAINT "change_requests_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "change_requests" ADD CONSTRAINT "change_requests_step_attempt_team_fkey" FOREIGN KEY ("step_attempt_id","team_id") REFERENCES "step_attempts"("id","team_id");
--> statement-breakpoint
ALTER TABLE "change_requests" ADD CONSTRAINT "change_requests_repo_binding_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id");
--> statement-breakpoint
ALTER TABLE "context_embeddings" ADD CONSTRAINT "context_embeddings_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "context_embeddings" ADD CONSTRAINT "context_embeddings_task_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id");
--> statement-breakpoint
ALTER TABLE "context_feedback" ADD CONSTRAINT "context_feedback_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "context_packs" ADD CONSTRAINT "context_packs_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "effect_intents" ADD CONSTRAINT "effect_intents_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "external_effects" ADD CONSTRAINT "external_effects_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "repo_bindings" ADD CONSTRAINT "repo_bindings_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "runner_team_grants" ADD CONSTRAINT "runner_team_grants_runner_workspace_fkey" FOREIGN KEY ("runner_id","workspace_id") REFERENCES "runners"("id","workspace_id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "runner_team_grants" ADD CONSTRAINT "runner_team_grants_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_scope_team_workspace_fkey" FOREIGN KEY ("scope_team_id","workspace_id") REFERENCES "teams"("id","organization_id");
--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "step_attempt_history" ADD CONSTRAINT "step_attempt_history_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "step_attempts" ADD CONSTRAINT "step_attempts_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_repo_binding_id_repo_bindings_id_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "team_delivery_settings" ADD CONSTRAINT "team_delivery_settings_s137CGxybMpD_fkey" FOREIGN KEY ("default_repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "team_delivery_settings" ADD CONSTRAINT "team_delivery_settings_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "team_kit_policy_overrides" ADD CONSTRAINT "team_kit_policy_overrides_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "team_kit_policy_overrides" ADD CONSTRAINT "team_kit_policy_overrides_assignment_workspace_fkey" FOREIGN KEY ("workspace_kit_assignment_id","workspace_id") REFERENCES "workspace_kit_assignments"("id","workspace_id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "team_kits" ADD CONSTRAINT "team_kits_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "team_kits" ADD CONSTRAINT "team_kits_kit_workspace_fkey" FOREIGN KEY ("kit_id","workspace_id") REFERENCES "kits"("id","workspace_id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "team_kits" ADD CONSTRAINT "team_kits_assignment_kit_workspace_fkey" FOREIGN KEY ("workspace_kit_assignment_id","workspace_id","kit_id") REFERENCES "workspace_kit_assignments"("id","workspace_id","kit_id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "work_sessions" ADD CONSTRAINT "work_sessions_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "workspace_policy_kit_backfill_outcomes" ADD CONSTRAINT "workspace_policy_kit_backfill_outcomes_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "delivery_attempt_effects" ADD CONSTRAINT "delivery_attempt_effects_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "delivery_attempt_effects" ADD CONSTRAINT "delivery_attempt_effects_attempt_team_fkey" FOREIGN KEY ("delivery_attempt_id","team_id") REFERENCES "delivery_attempts"("id","team_id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "delivery_attempt_observations" ADD CONSTRAINT "delivery_attempt_observations_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "delivery_attempt_observations" ADD CONSTRAINT "delivery_attempt_observations_attempt_team_fkey" FOREIGN KEY ("delivery_attempt_id","team_id") REFERENCES "delivery_attempts"("id","team_id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "delivery_attempts" ADD CONSTRAINT "delivery_attempts_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "delivery_attempts" ADD CONSTRAINT "delivery_attempts_task_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "delivery_attempts" ADD CONSTRAINT "delivery_attempts_change_request_team_fkey" FOREIGN KEY ("change_request_id","team_id") REFERENCES "change_requests"("id","team_id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "delivery_policies" ADD CONSTRAINT "delivery_policies_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "delivery_policies" ADD CONSTRAINT "delivery_policies_repo_binding_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "delivery_policies" ADD CONSTRAINT "delivery_policies_epic_task_fkey" FOREIGN KEY ("epic_task_id") REFERENCES "tasks"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "epic_delivery_facts" ADD CONSTRAINT "epic_delivery_facts_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "epic_delivery_facts" ADD CONSTRAINT "epic_delivery_facts_epic_task_fkey" FOREIGN KEY ("epic_task_id") REFERENCES "tasks"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "epic_delivery_facts" ADD CONSTRAINT "epic_delivery_facts_task_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "epic_delivery_facts" ADD CONSTRAINT "epic_delivery_facts_attempt_team_fkey" FOREIGN KEY ("delivery_attempt_id","team_id") REFERENCES "delivery_attempts"("id","team_id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "epic_delivery_writer_leases" ADD CONSTRAINT "epic_delivery_writer_leases_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "epic_delivery_writer_leases" ADD CONSTRAINT "epic_delivery_writer_leases_epic_task_fkey" FOREIGN KEY ("epic_task_id") REFERENCES "tasks"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "epic_delivery_writer_leases" ADD CONSTRAINT "epic_delivery_writer_leases_repo_binding_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "approved_verifications" ADD CONSTRAINT "approved_verifications_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "control_commands" ADD CONSTRAINT "control_commands_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "run_artifacts" ADD CONSTRAINT "run_artifacts_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "run_events" ADD CONSTRAINT "run_events_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "run_messages" ADD CONSTRAINT "run_messages_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "run_verifications" ADD CONSTRAINT "run_verifications_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "standing_constraints" ADD CONSTRAINT "standing_constraints_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "verification_evidence" ADD CONSTRAINT "verification_evidence_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "work_units" ADD CONSTRAINT "work_units_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "lifecycle_cases" ADD CONSTRAINT "lifecycle_cases_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "lifecycle_cases" ADD CONSTRAINT "lifecycle_cases_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "secrets" ADD CONSTRAINT "secrets_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "deploy_bindings" ADD CONSTRAINT "deploy_bindings_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "marketplace_additions" ADD CONSTRAINT "marketplace_additions_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "packages" ADD CONSTRAINT "packages_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_scope_shape_check" CHECK ((
        ("scope_kind" = 'workspace' AND "scope_team_id" IS NULL AND "owner_user_id" IS NULL AND "team_access_mode" IN ('all', 'selected')) OR
        ("scope_kind" = 'team' AND "scope_team_id" IS NOT NULL AND "owner_user_id" IS NULL AND "team_access_mode" IS NULL) OR
        ("scope_kind" = 'personal' AND "scope_team_id" IS NULL AND "owner_user_id" IS NOT NULL AND "team_access_mode" IS NOT NULL AND "team_access_mode" IN ('all', 'selected'))
      ));
--> statement-breakpoint
ALTER TABLE "lifecycle_cases" ADD CONSTRAINT "lifecycle_cases_subject_kind_check" CHECK ("subject_kind" IN ('workspace', 'team', 'task', 'runner', 'runner_replica'));
--> statement-breakpoint
ALTER TABLE "deploy_bindings" ADD CONSTRAINT "deploy_bindings_layer_check" CHECK (("layer" = 'team') = ("team_id" IS NOT NULL) AND "layer" IN ('team', 'workspace'));
--> statement-breakpoint
ALTER TABLE "packages" ADD CONSTRAINT "packages_layer_check" CHECK (("layer" = 'team') = ("team_id" IS NOT NULL) AND ("layer" = 'shipped') = ("workspace_id" IS NULL) AND "layer" IN ('team', 'workspace', 'shipped'));
--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "schedule_fire_ledger" ADD CONSTRAINT "schedule_fire_ledger_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "schedule_versions" ADD CONSTRAINT "schedule_versions_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "schedule_fire_ledger" ADD CONSTRAINT "schedule_fire_ledger_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "schedule_versions" ADD CONSTRAINT "schedule_versions_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE RESTRICT;
--> statement-breakpoint
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT DISTINCT tgrelid::regclass AS tbl FROM pg_trigger WHERE NOT tgisinternal AND tgrelid::regclass::text NOT LIKE 'pg_%'
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE TRIGGER USER', r.tbl);
  END LOOP;
END $$;
--> statement-breakpoint
DROP TABLE "codebase_team", "repo_survivor", "codebase_repo", "triage_rewrite";

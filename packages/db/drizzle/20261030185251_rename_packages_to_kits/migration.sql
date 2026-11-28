-- Package becomes Kit (ADR-0081): same rows, digests, pins and installs under the Kit names.
ALTER TABLE "packages" RENAME TO "kits";--> statement-breakpoint
ALTER TABLE "package_bundles" RENAME TO "kit_bundles";--> statement-breakpoint
ALTER TABLE "package_versions" RENAME TO "kit_versions";--> statement-breakpoint
ALTER TABLE "package_records" RENAME TO "kit_records";--> statement-breakpoint
ALTER TABLE "package_resources" RENAME TO "kit_resources";--> statement-breakpoint
ALTER TABLE "runs" RENAME COLUMN "package_version_id" TO "kit_version_id";--> statement-breakpoint
ALTER TABLE "runs" RENAME COLUMN "package_bundle_digest" TO "kit_bundle_digest";--> statement-breakpoint
ALTER TABLE "deploy_bindings" RENAME COLUMN "package_name" TO "kit_name";--> statement-breakpoint
ALTER TABLE "kit_records" RENAME COLUMN "package_id" TO "kit_id";--> statement-breakpoint
ALTER TABLE "kit_resources" RENAME COLUMN "package_id" TO "kit_id";--> statement-breakpoint
ALTER TABLE "kit_versions" RENAME COLUMN "package_id" TO "kit_id";--> statement-breakpoint
ALTER INDEX "runs_package_version_idx" RENAME TO "runs_kit_version_idx";--> statement-breakpoint
ALTER INDEX "runs_package_bundle_idx" RENAME TO "runs_kit_bundle_idx";--> statement-breakpoint
ALTER INDEX "deploy_bindings_workspace_package_idx" RENAME TO "deploy_bindings_workspace_kit_idx";--> statement-breakpoint
ALTER INDEX "package_records_key_uidx" RENAME TO "kit_records_key_uidx";--> statement-breakpoint
ALTER INDEX "package_records_record_uidx" RENAME TO "kit_records_record_uidx";--> statement-breakpoint
ALTER INDEX "package_resources_shipped_idx" RENAME TO "kit_resources_shipped_idx";--> statement-breakpoint
ALTER INDEX "package_resources_workspace_idx" RENAME TO "kit_resources_workspace_idx";--> statement-breakpoint
ALTER INDEX "package_resources_team_idx" RENAME TO "kit_resources_team_idx";--> statement-breakpoint
ALTER INDEX "package_resources_package_idx" RENAME TO "kit_resources_kit_idx";--> statement-breakpoint
ALTER INDEX "package_versions_number_uidx" RENAME TO "kit_versions_number_uidx";--> statement-breakpoint
ALTER INDEX "package_versions_current_uidx" RENAME TO "kit_versions_current_uidx";--> statement-breakpoint
ALTER INDEX "package_versions_bundle_idx" RENAME TO "kit_versions_bundle_idx";--> statement-breakpoint
ALTER INDEX "packages_shipped_name_uidx" RENAME TO "kits_shipped_name_uidx";--> statement-breakpoint
ALTER INDEX "packages_workspace_name_uidx" RENAME TO "kits_workspace_name_uidx";--> statement-breakpoint
ALTER INDEX "packages_team_name_uidx" RENAME TO "kits_team_name_uidx";--> statement-breakpoint
ALTER INDEX "packages_personal_name_uidx" RENAME TO "kits_personal_name_uidx";--> statement-breakpoint
ALTER INDEX "packages_workspace_idx" RENAME TO "kits_workspace_idx";--> statement-breakpoint
ALTER INDEX "packages_check_queued_idx" RENAME TO "kits_check_queued_idx";--> statement-breakpoint
ALTER TABLE "runs" RENAME CONSTRAINT "runs_package_bundle_digest_package_bundles_digest_fkey" TO "runs_kit_bundle_digest_kit_bundles_digest_fkey";--> statement-breakpoint
ALTER TABLE "npm_kit_versions" RENAME CONSTRAINT "npm_kit_versions_bundle_digest_package_bundles_digest_fkey" TO "npm_kit_versions_bundle_digest_kit_bundles_digest_fkey";--> statement-breakpoint
ALTER TABLE "kit_records" RENAME CONSTRAINT "package_records_package_id_packages_id_fkey" TO "kit_records_kit_id_kits_id_fkey";--> statement-breakpoint
ALTER TABLE "kit_resources" RENAME CONSTRAINT "package_resources_package_id_packages_id_fkey" TO "kit_resources_kit_id_kits_id_fkey";--> statement-breakpoint
ALTER TABLE "kit_versions" RENAME CONSTRAINT "package_versions_package_id_packages_id_fkey" TO "kit_versions_kit_id_kits_id_fkey";--> statement-breakpoint
ALTER TABLE "kit_versions" RENAME CONSTRAINT "package_versions_workspace_id_organizations_id_fkey" TO "kit_versions_workspace_id_organizations_id_fkey";--> statement-breakpoint
ALTER TABLE "kit_versions" RENAME CONSTRAINT "package_versions_bundle_digest_package_bundles_digest_fkey" TO "kit_versions_bundle_digest_kit_bundles_digest_fkey";--> statement-breakpoint
ALTER TABLE "kits" RENAME CONSTRAINT "packages_workspace_id_organizations_id_fkey" TO "kits_workspace_id_organizations_id_fkey";--> statement-breakpoint
ALTER TABLE "kits" RENAME CONSTRAINT "packages_team_id_teams_id_fkey" TO "kits_team_id_teams_id_fkey";--> statement-breakpoint
ALTER TABLE "kits" RENAME CONSTRAINT "packages_user_id_users_id_fkey" TO "kits_user_id_users_id_fkey";--> statement-breakpoint
ALTER TABLE "kits" RENAME CONSTRAINT "packages_carried_for_user_id_users_id_fkey" TO "kits_carried_for_user_id_users_id_fkey";--> statement-breakpoint
ALTER TABLE "kit_bundles" RENAME CONSTRAINT "package_bundles_pkey" TO "kit_bundles_pkey";--> statement-breakpoint
ALTER TABLE "kit_versions" RENAME CONSTRAINT "package_versions_pkey" TO "kit_versions_pkey";--> statement-breakpoint
ALTER TABLE "kits" RENAME CONSTRAINT "packages_pkey" TO "kits_pkey";--> statement-breakpoint
ALTER TABLE "kit_bundles" RENAME CONSTRAINT "package_bundles_digest_check" TO "kit_bundles_digest_check";--> statement-breakpoint
ALTER TABLE "kit_records" RENAME CONSTRAINT "package_records_kind_check" TO "kit_records_kind_check";--> statement-breakpoint
ALTER TABLE "kit_resources" RENAME CONSTRAINT "package_resources_kind_check" TO "kit_resources_kind_check";--> statement-breakpoint
ALTER TABLE "kit_versions" RENAME CONSTRAINT "package_versions_status_check" TO "kit_versions_status_check";--> statement-breakpoint
ALTER TABLE "kits" RENAME CONSTRAINT "packages_layer_check" TO "kits_layer_check";--> statement-breakpoint
UPDATE "audit_events" SET "entity_type" = 'kit' WHERE "entity_type" = 'package';--> statement-breakpoint
UPDATE "audit_events" SET "action" = 'kit.' || substring("action" FROM 9) WHERE "action" LIKE 'package.%';--> statement-breakpoint
-- A plpgsql body is text, so a column rename does not reach it.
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

  SELECT "id", "workspace_id", "team_id", "task_id", "status", "kit_bundle_digest" INTO "run" FROM "runs" WHERE "id" = "changed_run_id";

  IF NOT FOUND OR "run"."kit_bundle_digest" IS NULL THEN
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

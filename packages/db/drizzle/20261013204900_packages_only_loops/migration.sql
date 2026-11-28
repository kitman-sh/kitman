-- Loops and Agents now live only in Packages; the stored catalog is development data and is not carried over.
UPDATE "runs" SET "status" = 'canceled', "failure_summary" = 'This Loop is no longer stored in Kitman; redeploy it as a Package to run it again', "claimable" = false, "resume_requested" = false, "completed_at" = now(), "updated_at" = now(), "resource_version" = "resource_version" + 1
WHERE "package_version_id" IS NULL AND "status" IN ('pending', 'running', 'blocked');--> statement-breakpoint
UPDATE "work_units" SET "status" = 'canceled', "settled_at" = now(), "updated_at" = now()
WHERE "status" = 'active' AND "run_id" IN (SELECT "id" FROM "runs" WHERE "package_version_id" IS NULL);--> statement-breakpoint
UPDATE "step_attempts" SET "status" = 'canceled', "completed_at" = now(), "updated_at" = now()
WHERE "status" IN ('pending', 'running', 'waiting', 'blocked') AND "run_id" IN (SELECT "id" FROM "runs" WHERE "package_version_id" IS NULL);--> statement-breakpoint
-- Every Run now runs a Package's bundle, so live events and the settled signal key on it.
DROP TRIGGER "runs_program_live_insert" ON "runs";--> statement-breakpoint
DROP TRIGGER "runs_program_live_status" ON "runs";--> statement-breakpoint
DROP TRIGGER "runs_settled_signal" ON "runs";--> statement-breakpoint
CREATE OR REPLACE FUNCTION "kitman_publish_program_run_change"() RETURNS trigger AS $$
DECLARE
  "changed" jsonb := to_jsonb(NEW);
  "changed_run_id" text := CASE WHEN TG_TABLE_NAME = 'runs' THEN "changed"->>'id' ELSE "changed"->>'run_id' END;
  "step" text := coalesce("changed"->>'step_key', "changed"->>'step', "changed"->>'name');
  "run" record;
  "event_id" text := gen_random_uuid()::text;
BEGIN
  SELECT "id", "workspace_id", "project_id", "task_id", "status", "package_bundle_digest" INTO "run" FROM "runs" WHERE "id" = "changed_run_id";

  IF NOT FOUND OR "run"."package_bundle_digest" IS NULL THEN
    RETURN NULL;
  END IF;

  INSERT INTO "live_events" ("id", "workspace_id", "project_id", "task_id", "type", "source", "subject", "data_json")
  VALUES (
    "event_id",
    "run"."workspace_id",
    "run"."project_id",
    "run"."task_id",
    CASE WHEN TG_TABLE_NAME = 'runs' THEN 'dev.kitman.run.status.changed.v1' ELSE 'dev.kitman.run.step.changed.v1' END,
    'kitman.program_run',
    'run:' || "run"."id",
    jsonb_strip_nulls(jsonb_build_object(
      'kind', 'run',
      'operation', CASE WHEN TG_TABLE_NAME = 'runs' THEN 'status_changed' ELSE 'updated' END,
      'workspaceId', "run"."workspace_id",
      'projectId', "run"."project_id",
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
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "runs_program_live_insert" AFTER INSERT ON "runs"
FOR EACH ROW WHEN (NEW."package_bundle_digest" IS NOT NULL)
EXECUTE FUNCTION "kitman_publish_program_run_change"();--> statement-breakpoint
CREATE TRIGGER "runs_program_live_status" AFTER UPDATE OF "status" ON "runs"
FOR EACH ROW WHEN (NEW."package_bundle_digest" IS NOT NULL AND OLD."status" IS DISTINCT FROM NEW."status")
EXECUTE FUNCTION "kitman_publish_program_run_change"();--> statement-breakpoint
CREATE TRIGGER "runs_settled_signal" AFTER UPDATE OF "status" ON "runs"
FOR EACH ROW WHEN (NEW."package_bundle_digest" IS NOT NULL AND OLD."status" = 'running' AND NEW."status" IN ('completed', 'failed', 'canceled'))
EXECUTE FUNCTION "kitman_notify_run_settled"();--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT IF EXISTS "loop_runs_loop_id_fkey";--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT IF EXISTS "runs_loop_version_fkey";--> statement-breakpoint
UPDATE "runs" SET "loop_id" = "loops"."slug" FROM "loops" WHERE "runs"."loop_id" = "loops"."id";--> statement-breakpoint
ALTER TABLE "schedule_versions" DROP CONSTRAINT IF EXISTS "schedule_versions_loop_workspace_fkey";--> statement-breakpoint
ALTER TABLE "schedule_versions" DISABLE TRIGGER schedule_versions_immutable_trg;--> statement-breakpoint
UPDATE "schedule_versions" SET "loop_id" = "loops"."slug" FROM "loops" WHERE "schedule_versions"."loop_id" = "loops"."id";--> statement-breakpoint
ALTER TABLE "schedule_versions" ENABLE TRIGGER schedule_versions_immutable_trg;--> statement-breakpoint
ALTER TABLE "definition_proposal_candidates" DISABLE TRIGGER definition_proposal_candidates_immutable_trg;--> statement-breakpoint
DELETE FROM "definition_proposal_candidates";--> statement-breakpoint
DELETE FROM "proposals" WHERE "target_type" IN ('loop', 'agent');--> statement-breakpoint
DELETE FROM "kit_sources" WHERE "resource_kind" <> 'kit';--> statement-breakpoint
ALTER TABLE "loop_version_aliases" DROP CONSTRAINT IF EXISTS "loop_version_aliases_loop_workspace_fkey";--> statement-breakpoint
ALTER TABLE "loop_version_aliases" DROP CONSTRAINT IF EXISTS "loop_version_aliases_version_loop_fkey";--> statement-breakpoint
ALTER TABLE "loop_versions" DROP CONSTRAINT IF EXISTS "loop_versions_bundle_digest_loop_bundles_digest_fkey";--> statement-breakpoint
ALTER TABLE "loop_versions" DROP CONSTRAINT IF EXISTS "loop_versions_loop_workspace_fkey";--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT IF EXISTS "loop_runs_loop_id_loops_id_fkey";--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT IF EXISTS "loop_runs_loop_version_id_loop_versions_id_fkey";--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT IF EXISTS "runs_loop_digest_loop_bundles_digest_fkey";--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT IF EXISTS "runs_loop_version_fkey";--> statement-breakpoint
ALTER TABLE "step_attempts" DROP CONSTRAINT IF EXISTS "loop_step_attempts_loop_id_loops_id_fkey";--> statement-breakpoint
ALTER TABLE "step_attempts" DROP CONSTRAINT IF EXISTS "loop_step_attempts_loop_version_id_loop_versions_id_fkey";--> statement-breakpoint
ALTER TABLE "step_attempts" DROP CONSTRAINT IF EXISTS "step_attempts_loop_version_fkey";--> statement-breakpoint
ALTER TABLE "agent_activations" DROP CONSTRAINT IF EXISTS "agent_activations_agent_workspace_fkey";--> statement-breakpoint
ALTER TABLE "agent_activations" DROP CONSTRAINT IF EXISTS "agent_activations_to_version_fkey";--> statement-breakpoint
ALTER TABLE "agent_aliases" DROP CONSTRAINT IF EXISTS "agent_aliases_agent_id_agent_personas_id_fkey";--> statement-breakpoint
ALTER TABLE "agent_aliases" DROP CONSTRAINT IF EXISTS "agent_aliases_agent_workspace_fkey";--> statement-breakpoint
ALTER TABLE "agent_aliases" DROP CONSTRAINT IF EXISTS "agent_aliases_version_fkey";--> statement-breakpoint
ALTER TABLE "agent_versions" DROP CONSTRAINT IF EXISTS "agent_versions_agent_id_agent_personas_id_fkey";--> statement-breakpoint
ALTER TABLE "agent_versions" DROP CONSTRAINT IF EXISTS "agent_versions_agent_workspace_fkey";--> statement-breakpoint
ALTER TABLE "loop_sources" DROP CONSTRAINT IF EXISTS "loop_sources_bundle_digest_loop_bundles_digest_fkey";--> statement-breakpoint
DROP TABLE "definition_proposal_candidates" CASCADE;--> statement-breakpoint
DROP TABLE "loop_bundles" CASCADE;--> statement-breakpoint
DROP TABLE "loop_version_aliases" CASCADE;--> statement-breakpoint
DROP TABLE "loop_versions" CASCADE;--> statement-breakpoint
DROP TABLE "loops" CASCADE;--> statement-breakpoint
DROP TABLE "agent_activations" CASCADE;--> statement-breakpoint
DROP TABLE "agent_aliases" CASCADE;--> statement-breakpoint
DROP TABLE "agent_definitions" CASCADE;--> statement-breakpoint
DROP TABLE "agent_personas" CASCADE;--> statement-breakpoint
DROP TABLE "agent_versions" CASCADE;--> statement-breakpoint
DROP TABLE "loop_sources" CASCADE;--> statement-breakpoint
ALTER TABLE "kit_sources" DROP CONSTRAINT IF EXISTS "kit_sources_resource_kind_check";--> statement-breakpoint
ALTER TABLE "kit_versions" DROP CONSTRAINT IF EXISTS "kit_versions_resource_kind_check";--> statement-breakpoint
ALTER TABLE "kit_versions" DROP CONSTRAINT IF EXISTS "kit_versions_resource_payload_check";--> statement-breakpoint
DROP INDEX IF EXISTS "kit_sources_resource_kind_idx";--> statement-breakpoint
ALTER TABLE "kit_sources" DROP COLUMN "resource_kind";--> statement-breakpoint
ALTER TABLE "kit_versions" DROP COLUMN "resource_kind";--> statement-breakpoint
ALTER TABLE "kit_versions" DROP COLUMN "resource_payload_json";--> statement-breakpoint
ALTER TABLE "runs" DROP COLUMN "loop_version_id";--> statement-breakpoint
ALTER TABLE "runs" DROP COLUMN "loop_digest";--> statement-breakpoint
ALTER TABLE "runs" DROP COLUMN "activation_proposal_id";--> statement-breakpoint
ALTER TABLE "step_attempts" DROP COLUMN "loop_id";--> statement-breakpoint
ALTER TABLE "step_attempts" DROP COLUMN "loop_version_id";
DO $$
DECLARE
  shipped text[] := ARRAY['ponytail', 'matt-pocock-process', 'addy-osmani-process', 'engineering-practice', 'backend', 'frontend', 'devops', 'go-to-market', 'stripe'];
BEGIN
  -- A Kit's name: its shipped or npm package's (kitman's skill moved into @kitman-sh/loops), else the slug its export keeps.
  CREATE TEMP TABLE kit_names ON COMMIT DROP AS
  SELECT DISTINCT ON (kits.id) kits.id AS kit_id, kits.workspace_id, coalesce(carried.name, kits.slug) AS name
  FROM kits
  LEFT JOIN (
    SELECT kit_versions.content_kit_id AS kit_id,
      CASE
        WHEN kit_sources.source_type = 'package' THEN kit_sources.provenance_json->>'packageName'
        WHEN substring(kit_sources.slug FROM 13) = 'kitman' THEN '@kitman-sh/loops'
        ELSE '@kitman-sh/' || substring(kit_sources.slug FROM 13)
      END AS name
    FROM kit_versions JOIN kit_sources ON kit_sources.id = kit_versions.kit_source_id
    WHERE (kit_sources.id LIKE 'source-engineering-%' AND substring(kit_sources.slug FROM 13) = ANY(shipped || 'kitman'::text))
      OR (kit_sources.source_type = 'package' AND kit_sources.provenance_json->>'packageName' IS NOT NULL)
  ) carried ON carried.kit_id = kits.id
  ORDER BY kits.id, carried.name;

  UPDATE memories SET scope_id = kit_names.name
  FROM kit_names
  WHERE memories.scope_type = 'kit' AND memories.scope_id = kit_names.kit_id AND memories.workspace_id = kit_names.workspace_id;

  UPDATE decisions SET scope_id = kit_names.name
  FROM kit_names
  WHERE decisions.scope_type = 'kit' AND decisions.scope_id = kit_names.kit_id AND decisions.workspace_id = kit_names.workspace_id;
END $$;
--> statement-breakpoint
INSERT INTO "proposal_comments" ("id", "proposal_id", "body", "actor_type", "actor_id", "created_at")
SELECT gen_random_uuid()::text, "id", 'Kits are no longer edited in Kitman; change the Kit''s source', 'agent', 'kitman', now()
FROM "proposals"
WHERE "target_type" IN ('kit', 'kit_source', 'kit_version', 'kit_installation', 'kit_activation', 'kit_trust_policy')
  AND "status" IN ('proposed', 'in_review', 'approved');--> statement-breakpoint
UPDATE "proposals" SET "status" = 'canceled', "updated_at" = now()
WHERE "target_type" IN ('kit', 'kit_source', 'kit_version', 'kit_installation', 'kit_activation', 'kit_trust_policy')
  AND "status" IN ('proposed', 'in_review', 'approved');--> statement-breakpoint
DELETE FROM "package_records" WHERE "kind" <> 'schedule';--> statement-breakpoint
DROP TABLE "kit_activations";--> statement-breakpoint
DROP TABLE "kit_installations";--> statement-breakpoint
DROP TABLE "kit_versions";--> statement-breakpoint
DROP TABLE "kit_sources";--> statement-breakpoint
DROP TABLE "team_kit_policy_overrides";--> statement-breakpoint
DROP TABLE "team_kits";--> statement-breakpoint
DROP TABLE "workspace_kit_assignments";--> statement-breakpoint
DROP TABLE "kits";--> statement-breakpoint
DROP TABLE "workspace_policy_kit_backfill_outcomes";--> statement-breakpoint
DROP TABLE "workspace_policy_kit_backfills";--> statement-breakpoint
DROP TABLE "agent_sync_profiles";--> statement-breakpoint
ALTER TABLE "user_agent_preferences" DROP COLUMN "per_harness_kit_activations_json";--> statement-breakpoint
ALTER TABLE "user_agent_preferences" DROP COLUMN "agent_environment_json";--> statement-breakpoint
ALTER TABLE "package_records" DROP CONSTRAINT "package_records_kind_check", ADD CONSTRAINT "package_records_kind_check" CHECK ("kind" = 'schedule');
ALTER TABLE "packages" ADD COLUMN "carried_for_user_id" text;--> statement-breakpoint
ALTER TABLE "packages" ADD CONSTRAINT "packages_carried_for_user_id_users_id_fkey" FOREIGN KEY ("carried_for_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
DO $$
DECLARE
  shipped text[] := ARRAY['ponytail', 'matt-pocock-process', 'addy-osmani-process', 'engineering-practice', 'backend', 'frontend', 'devops', 'go-to-market', 'stripe'];
  workspace_count integer;
  team_count integer;
  personal_count integer;
  uncarried record;
BEGIN
  -- The npm Kit each old Kit source is: a shipped catalog Kit's, or an npm package source's.
  CREATE TEMP TABLE carried_sources ON COMMIT DROP AS
  SELECT id AS source_id, workspace_id, '@kitman-sh/' || substring(slug FROM 13) AS name
  FROM kit_sources
  WHERE id LIKE 'source-engineering-%' AND substring(slug FROM 13) = ANY(shipped)
  UNION ALL
  SELECT id, workspace_id, provenance_json->>'packageName'
  FROM kit_sources
  WHERE source_type = 'package' AND provenance_json->>'packageName' IS NOT NULL;

  CREATE TEMP TABLE carried_kits ON COMMIT DROP AS
  SELECT DISTINCT kit_versions.content_kit_id AS kit_id, carried_sources.name
  FROM kit_versions JOIN carried_sources ON carried_sources.source_id = kit_versions.kit_source_id
  WHERE kit_versions.content_kit_id IS NOT NULL;

  CREATE TEMP TABLE carried ON COMMIT DROP AS
  -- Enabled installations; a Workspace that opted out of a shipped Kit disabled its installation.
  SELECT organizations.id AS workspace_id, teams.id AS team_id, members.user_id, carried_sources.name,
    CASE WHEN kit_installations.installed_by_actor_type = 'human' THEN kit_installations.installed_by_actor_id END AS acts_for
  FROM kit_installations
  JOIN carried_sources ON carried_sources.source_id = kit_installations.kit_source_id
  LEFT JOIN teams ON kit_installations.scope_type = 'team' AND teams.id = kit_installations.scope_id
  LEFT JOIN members ON kit_installations.scope_type = 'user' AND members.user_id = kit_installations.scope_id
    AND (carried_sources.workspace_id IS NULL OR members.organization_id = carried_sources.workspace_id)
  JOIN organizations ON organizations.id = CASE kit_installations.scope_type
    WHEN 'workspace' THEN kit_installations.scope_id
    WHEN 'team' THEN teams.organization_id
    WHEN 'user' THEN members.organization_id
  END
  WHERE kit_installations.enabled
  UNION ALL
  -- Team attachments made by hand; those from Workspace policy follow the Workspace's installation.
  SELECT team_kits.workspace_id, team_kits.team_id, NULL, carried_kits.name, NULL
  FROM team_kits JOIN carried_kits ON carried_kits.kit_id = team_kits.kit_id
  WHERE team_kits.provenance = 'explicit'
  UNION ALL
  SELECT kits.workspace_id, NULL, preferences.user_id, carried_kits.name, preferences.user_id
  FROM user_agent_preferences preferences
  CROSS JOIN LATERAL jsonb_array_elements(preferences.per_harness_kit_activations_json) toggle
  JOIN carried_kits ON carried_kits.kit_id = toggle->>'kitId'
  JOIN kits ON kits.id = carried_kits.kit_id
  JOIN members ON members.organization_id = kits.workspace_id AND members.user_id = preferences.user_id
  WHERE (toggle->>'enabled')::boolean;

  WITH inserted AS (
  INSERT INTO packages (id, workspace_id, team_id, user_id, name, layer, source, carried_for_user_id, created_at)
  SELECT DISTINCT ON (carried.workspace_id, carried.team_id, carried.user_id, carried.name)
    gen_random_uuid()::text, carried.workspace_id, carried.team_id, carried.user_id, carried.name,
    CASE WHEN carried.team_id IS NOT NULL THEN 'team' WHEN carried.user_id IS NOT NULL THEN 'personal' ELSE 'workspace' END,
    'npm', users.id, now()
  FROM carried LEFT JOIN users ON users.id = carried.acts_for
  ORDER BY carried.workspace_id, carried.team_id, carried.user_id, carried.name, users.id NULLS LAST
  ON CONFLICT DO NOTHING
  RETURNING layer
  )
  SELECT count(*) FILTER (WHERE layer = 'workspace'), count(*) FILTER (WHERE layer = 'team'), count(*) FILTER (WHERE layer = 'personal')
  INTO workspace_count, team_count, personal_count
  FROM inserted;

  RAISE NOTICE 'Carried % Workspace, % Team and % personal Kit installs', workspace_count, team_count, personal_count;

  FOR uncarried IN
    SELECT kits.slug, organizations.slug AS workspace FROM kits JOIN organizations ON organizations.id = kits.workspace_id
    WHERE kits.id NOT IN (SELECT kit_id FROM carried_kits) AND kits.id NOT LIKE 'kit-engineering-%'
    ORDER BY organizations.slug, kits.slug
  LOOP
    RAISE NOTICE 'Kit % in Workspace % was not carried; export it with: kitman kit export % --out <dir>', uncarried.slug, uncarried.workspace, uncarried.slug;
  END LOOP;
END $$;

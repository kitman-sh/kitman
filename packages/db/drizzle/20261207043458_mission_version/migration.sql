CREATE OR REPLACE FUNCTION pg_temp.names_project_name(value jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $fn$
	SELECT coalesce(jsonb_path_exists(value, '$.** ? (@ == "project-name")'), false)
$fn$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION pg_temp.default_names_project_name(schema jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $fn$
	SELECT coalesce(jsonb_path_exists(schema, '$.** ? (exists (@.default.** ? (@ == "project-name")))'), false)
$fn$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION pg_temp.object_or_empty(value jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $fn$
	SELECT CASE jsonb_typeof(value) WHEN 'object' THEN value ELSE '{}'::jsonb END
$fn$;--> statement-breakpoint
-- The Runs bun run db:mission-cutover-check --scope version lists: their Input names project-name, or their pinned Loop defaults a field they took from its schema to it, or nests such a default.
CREATE OR REPLACE FUNCTION pg_temp.run_names_project_name(input jsonb, sources jsonb, schema jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $fn$
	SELECT pg_temp.names_project_name(input) OR (jsonb_typeof(schema) = 'object' AND (
		EXISTS (
			SELECT 1 FROM jsonb_each(pg_temp.object_or_empty(pg_temp.object_or_empty(
				CASE WHEN jsonb_typeof(schema->'$ref') = 'string' AND schema->>'$ref' LIKE '#/$defs/%' AND jsonb_typeof(schema->'$defs') = 'object'
					THEN schema->'$defs'->substring(schema->>'$ref' from 9) ELSE schema END)->'properties')) AS field (name, property)
			WHERE pg_temp.names_project_name(field.property->'default') AND CASE WHEN sources IS NULL
				THEN jsonb_typeof(input) IS DISTINCT FROM 'object' OR NOT input ? field.name
				ELSE EXISTS (SELECT 1 FROM jsonb_array_elements(CASE jsonb_typeof(sources) WHEN 'array' THEN sources ELSE '[]'::jsonb END) AS source (entry)
					WHERE source.entry->>'field' = field.name AND source.entry->>'layer' = 'schema') END)
		OR EXISTS (
			SELECT 1 FROM jsonb_each(pg_temp.object_or_empty(schema->'properties')) AS field (name, property),
				jsonb_each(pg_temp.object_or_empty(field.property)) AS entry (key, value)
			WHERE entry.key <> 'default' AND pg_temp.default_names_project_name(entry.value))
		OR pg_temp.default_names_project_name(coalesce(nullif(schema->'$defs', 'null'::jsonb), schema->'definitions'))))
$fn$;--> statement-breakpoint
DROP TABLE IF EXISTS "project_name_runs";--> statement-breakpoint
CREATE TEMP TABLE "project_name_runs" AS
SELECT run.id, run.workspace_id, run.created_at, run.status, run.paused_at IS NOT NULL AS paused
FROM runs AS run
LEFT JOIN kit_versions AS version ON version.id = run.kit_version_id
WHERE pg_temp.run_names_project_name(run.input_json, run.input_sources_json, (SELECT pinned_loop->'input'
	FROM jsonb_array_elements(CASE jsonb_typeof(version.declarations_json->'loops') WHEN 'array' THEN version.declarations_json->'loops' ELSE '[]'::jsonb END) AS pinned_loops (pinned_loop)
	WHERE pinned_loop->>'id' = run.loop_id LIMIT 1));--> statement-breakpoint
DO $$
DECLARE "blocking" text;
BEGIN
	SELECT string_agg(id || ' (' || status || CASE WHEN paused THEN ', paused' ELSE '' END || ')', ', ' ORDER BY workspace_id, created_at, id)
	INTO "blocking"
	FROM "project_name_runs" WHERE status IN ('pending', 'running', 'blocked');
	IF "blocking" IS NOT NULL THEN
		RAISE EXCEPTION 'Unsettled Runs name project-name, which mission-version replaces; drain them as bun run db:mission-cutover-check --scope version lists them: %', "blocking";
	END IF;
END $$;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "planned_version" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "not_resumable_reason" text;--> statement-breakpoint
WITH "read" AS (
	SELECT "id", substring(regexp_replace("name", '^\s+|\s+$', '', 'g') from '^(v?\d+\.\d+\.\d+)(?![\w.+]|-\w)') AS "version",
		regexp_replace("name", '^\s+|\s+$', '', 'g') AS "trimmed"
	FROM "projects"
), "moved" AS (
	SELECT "id", "version",
		regexp_replace(regexp_replace(substring("trimmed" from char_length("version") + 1), '^\s*[-–:]?', ''), '^\s+', '') AS "title"
	FROM "read" WHERE "version" IS NOT NULL
)
UPDATE "projects" SET "planned_version" = "moved"."version",
	"name" = CASE WHEN "moved"."title" = '' THEN 'Unnamed Mission' ELSE "moved"."title" END
FROM "moved" WHERE "moved"."id" = "projects"."id";--> statement-breakpoint
CREATE OR REPLACE FUNCTION pg_temp.with_mission_version(value jsonb) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $fn$
BEGIN
	RETURN CASE jsonb_typeof(value)
		WHEN 'string' THEN CASE WHEN value = '"project-name"'::jsonb THEN '"mission-version"'::jsonb ELSE value END
		WHEN 'array' THEN (SELECT coalesce(jsonb_agg(pg_temp.with_mission_version(item) ORDER BY position), '[]'::jsonb)
			FROM jsonb_array_elements(value) WITH ORDINALITY AS items (item, position))
		WHEN 'object' THEN (SELECT coalesce(jsonb_object_agg(entry.key, pg_temp.with_mission_version(entry.value)), '{}'::jsonb)
			FROM jsonb_each(value) AS entry)
		ELSE value END;
END
$fn$;--> statement-breakpoint
UPDATE "loop_input_defaults" SET "values_json" = pg_temp.with_mission_version("values_json")
WHERE pg_temp.names_project_name("values_json");--> statement-breakpoint
UPDATE "runs" SET "not_resumable_reason" = 'Started before the planned version; start it again'
WHERE "id" IN (SELECT id FROM "project_name_runs" WHERE status IN ('failed', 'canceled', 'expired'));--> statement-breakpoint
DROP TABLE "project_name_runs";
-- mission-rename: Projects are Missions in every persisted value, with no aliases. It refuses to run while a Run is unsettled, as bun run db:mission-cutover-check lists them; drain them first (docs/agents/breaking-rename-cutover.md).
DO $$
DECLARE "blocking" text;
BEGIN
	SELECT string_agg(id || ' (' || status || CASE WHEN paused_at IS NOT NULL THEN ', paused' ELSE '' END || ')', ', ' ORDER BY workspace_id, created_at, id)
	INTO "blocking"
	FROM "runs" WHERE status IN ('pending', 'running', 'blocked');
	IF "blocking" IS NOT NULL THEN
		RAISE EXCEPTION 'Unsettled Runs block the Mission rename; drain them as bun run db:mission-cutover-check lists them: %', "blocking";
	END IF;
END $$;--> statement-breakpoint
-- Each function mirrors its converter in packages/core/src/mission-cutover-converters.ts.
CREATE OR REPLACE FUNCTION pg_temp.to_mission_value(value text) RETURNS text LANGUAGE sql IMMUTABLE AS $fn$
	SELECT CASE WHEN value = 'project' THEN 'mission' ELSE value END
$fn$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION pg_temp.to_mission_loop_slug(slug text) RETURNS text LANGUAGE sql IMMUTABLE AS $fn$
	SELECT CASE WHEN slug = 'project-update' THEN 'mission-update' ELSE slug END
$fn$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION pg_temp.to_mission_fallback_reason(reason text) RETURNS text LANGUAGE sql IMMUTABLE AS $fn$
	SELECT CASE WHEN reason = 'no_project' THEN 'no_mission' ELSE reason END
$fn$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION pg_temp.with_field(object jsonb, key text, convert text) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $fn$
	SELECT CASE WHEN jsonb_typeof(object) = 'object' AND jsonb_typeof(object->key) = 'string'
		THEN jsonb_set(object, ARRAY[key], to_jsonb(CASE convert
			WHEN 'value' THEN pg_temp.to_mission_value(object->>key)
			WHEN 'reason' THEN pg_temp.to_mission_fallback_reason(object->>key) END))
		ELSE object END
$fn$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION pg_temp.convert_leaf(value jsonb, convert text) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $fn$
	SELECT CASE jsonb_typeof(value)
		WHEN 'string' THEN to_jsonb(CASE convert WHEN 'value' THEN pg_temp.to_mission_value(value #>> '{}')
			ELSE pg_temp.to_mission_fallback_reason(value #>> '{}') END)
		WHEN 'array' THEN (SELECT coalesce(jsonb_agg(CASE WHEN jsonb_typeof(item) = 'string' THEN to_jsonb(CASE convert
				WHEN 'value' THEN pg_temp.to_mission_value(item #>> '{}') ELSE pg_temp.to_mission_fallback_reason(item #>> '{}') END)
			ELSE item END ORDER BY position), '[]'::jsonb) FROM jsonb_array_elements(value) WITH ORDINALITY AS items (item, position))
		ELSE value END
$fn$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION pg_temp.release_name(segment text) RETURNS text LANGUAGE sql IMMUTABLE AS $fn$
	SELECT CASE segment WHEN 'projectId' THEN 'missionId' WHEN 'projectName' THEN 'missionName'
		WHEN 'closesProject' THEN 'closesMission' ELSE segment END
$fn$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION pg_temp.to_mission_release_names(value jsonb, path text[] DEFAULT '{}') RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $fn$
DECLARE
	scope_names_mission boolean;
	result jsonb := '{}'::jsonb;
	entry record;
	renamed text;
	name text;
	field_path text[];
	last text;
	parent text;
	convert text;
BEGIN
	IF jsonb_typeof(value) = 'array' THEN
		RETURN (SELECT coalesce(jsonb_agg(pg_temp.to_mission_release_names(item, path) ORDER BY position), '[]'::jsonb)
			FROM jsonb_array_elements(value) WITH ORDINALITY AS items (item, position));
	END IF;
	IF jsonb_typeof(value) IS DISTINCT FROM 'object' THEN RETURN value; END IF;
	scope_names_mission := value ? 'projectId' OR value ? 'missionId';
	FOR entry IN SELECT * FROM jsonb_each(value) LOOP
		renamed := (SELECT string_agg(pg_temp.release_name(segment), '.' ORDER BY position)
			FROM unnest(string_to_array(entry.key, '.')) WITH ORDINALITY AS segments (segment, position));
		name := CASE WHEN renamed <> entry.key AND value ? renamed THEN entry.key ELSE renamed END;
		field_path := path || string_to_array(name, '.');
		last := field_path[cardinality(field_path)];
		parent := CASE WHEN cardinality(field_path) > 1 THEN field_path[cardinality(field_path) - 1] END;
		convert := CASE
			WHEN last = 'kind' AND (scope_names_mission OR parent IN ('releaseScope', 'shipped')) THEN 'value'
			WHEN parent = 'releaseWhen' AND last IN ('trigger', 'layer') THEN 'value'
			WHEN cardinality(field_path) >= 3 AND array_to_string(field_path[cardinality(field_path) - 2:], '.') = 'releaseWhen.fallback.reason' THEN 'reason'
		END;
		result := result || jsonb_build_object(name, CASE WHEN convert IS NULL
			THEN pg_temp.to_mission_release_names(entry.value, field_path) ELSE pg_temp.convert_leaf(entry.value, convert) END);
	END LOOP;
	RETURN result;
END
$fn$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION pg_temp.to_mission_release_trigger(resolved jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $fn$
	SELECT CASE WHEN jsonb_typeof(resolved) IS DISTINCT FROM 'object' THEN resolved
		WHEN jsonb_typeof(resolved->'fallback') = 'object'
			THEN jsonb_set(pg_temp.with_field(pg_temp.with_field(resolved, 'trigger', 'value'), 'layer', 'value'), '{fallback}',
				pg_temp.with_field(resolved->'fallback', 'reason', 'reason'))
		ELSE pg_temp.with_field(pg_temp.with_field(resolved, 'trigger', 'value'), 'layer', 'value') END
$fn$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION pg_temp.to_mission_starter(starter jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $fn$
	SELECT CASE WHEN jsonb_typeof(starter) IS DISTINCT FROM 'object' OR starter->>'kind' IS DISTINCT FROM 'event' THEN starter
		WHEN starter->>'type' = 'release.due' AND starter ? 'payload'
			THEN jsonb_set(pg_temp.with_field(starter, 'whenClause', 'value'), '{payload}', pg_temp.to_mission_release_names(starter->'payload'))
		ELSE pg_temp.with_field(starter, 'whenClause', 'value') END
$fn$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION pg_temp.to_mission_run_context(context jsonb) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $fn$
DECLARE converted jsonb := context;
BEGIN
	IF jsonb_typeof(context) IS DISTINCT FROM 'object' THEN RETURN context; END IF;
	IF converted ? 'project' AND NOT converted ? 'mission' THEN
		converted := (converted - 'project') || jsonb_build_object('mission', context->'project');
	END IF;
	IF converted ? 'releaseTrigger' THEN
		converted := jsonb_set(converted, '{releaseTrigger}', pg_temp.to_mission_release_trigger(converted->'releaseTrigger'));
	END IF;
	IF jsonb_typeof(converted->'baseBranch') = 'object' THEN
		converted := jsonb_set(converted, '{baseBranch}', pg_temp.with_field(converted->'baseBranch', 'layer', 'value'));
	END IF;
	IF converted ? 'startedBy' THEN
		converted := jsonb_set(converted, '{startedBy}', pg_temp.to_mission_starter(converted->'startedBy'));
	END IF;
	RETURN converted;
END
$fn$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION pg_temp.to_mission_input_sources(sources jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $fn$
	SELECT CASE WHEN jsonb_typeof(sources) IS DISTINCT FROM 'array' THEN sources
		ELSE (SELECT coalesce(jsonb_agg(pg_temp.with_field(pg_temp.with_field(source, 'layer', 'value'), 'when', 'value') ORDER BY position), '[]'::jsonb)
			FROM jsonb_array_elements(sources) WITH ORDINALITY AS items (source, position)) END
$fn$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION pg_temp.to_mission_wait_alternatives(alternatives jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $fn$
	SELECT CASE WHEN jsonb_typeof(alternatives) IS DISTINCT FROM 'array' THEN alternatives
		ELSE (SELECT coalesce(jsonb_agg(CASE WHEN jsonb_typeof(alternative) = 'object' AND alternative ? 'filter'
				THEN jsonb_set(alternative, '{filter}', pg_temp.to_mission_release_names(alternative->'filter')) ELSE alternative END
			ORDER BY position), '[]'::jsonb)
			FROM jsonb_array_elements(alternatives) WITH ORDINALITY AS items (alternative, position)) END
$fn$;--> statement-breakpoint
ALTER TABLE "missions" DROP CONSTRAINT "missions_release_trigger_check";--> statement-breakpoint
ALTER TABLE "team_delivery_settings" DROP CONSTRAINT "team_delivery_settings_release_trigger_check";--> statement-breakpoint
ALTER TABLE "workspace_release_settings" DROP CONSTRAINT "workspace_release_settings_release_trigger_check";--> statement-breakpoint
UPDATE "missions" SET "release_trigger" = 'mission' WHERE "release_trigger" = 'project';--> statement-breakpoint
UPDATE "team_delivery_settings" SET "release_trigger" = 'mission' WHERE "release_trigger" = 'project';--> statement-breakpoint
UPDATE "workspace_release_settings" SET "release_trigger" = 'mission' WHERE "release_trigger" = 'project';--> statement-breakpoint
ALTER TABLE "missions" ADD CONSTRAINT "missions_release_trigger_check" CHECK ("release_trigger" IN ('merge', 'milestone', 'mission', 'manual'));--> statement-breakpoint
ALTER TABLE "team_delivery_settings" ADD CONSTRAINT "team_delivery_settings_release_trigger_check" CHECK ("release_trigger" IN ('merge', 'milestone', 'mission', 'manual'));--> statement-breakpoint
ALTER TABLE "workspace_release_settings" ADD CONSTRAINT "workspace_release_settings_release_trigger_check" CHECK ("release_trigger" IN ('merge', 'milestone', 'mission', 'manual'));--> statement-breakpoint
UPDATE "loop_input_defaults" SET "loop_slug" = pg_temp.to_mission_loop_slug("loop_slug"), "when_clause" = pg_temp.to_mission_value("when_clause")
WHERE "loop_slug" = 'project-update' OR "when_clause" = 'project';--> statement-breakpoint
UPDATE "team_when_clauses" SET "loop_slug" = 'mission-update' WHERE "loop_slug" = 'project-update';--> statement-breakpoint
ALTER TABLE "schedule_versions" DISABLE TRIGGER schedule_versions_immutable_trg;--> statement-breakpoint
UPDATE "schedule_versions" SET "loop_id" = 'mission-update' WHERE "loop_id" = 'project-update';--> statement-breakpoint
ALTER TABLE "schedule_versions" ENABLE TRIGGER schedule_versions_immutable_trg;--> statement-breakpoint
UPDATE "event_loop_starts" SET "loop_slug" = 'mission-update' WHERE "loop_slug" = 'project-update';--> statement-breakpoint
UPDATE "task_types" SET "default_loop" = 'mission-update' WHERE "default_loop" = 'project-update';--> statement-breakpoint
UPDATE "task_templates" SET "loop" = 'mission-update' WHERE "loop" = 'project-update';--> statement-breakpoint
UPDATE "runs" SET "loop_id" = 'mission-update' WHERE "loop_id" = 'project-update';--> statement-breakpoint
UPDATE "runs" SET "granted_capabilities" = array_replace("granted_capabilities", 'read_project', 'read_mission')
WHERE 'read_project' = ANY("granted_capabilities");--> statement-breakpoint
UPDATE "notifications" SET "subject_kind" = CASE "subject_kind" WHEN 'project_update' THEN 'mission_update' ELSE 'mission' END
WHERE "subject_kind" IN ('project_update', 'project');--> statement-breakpoint
UPDATE "push_outbox" SET "subject_kind" = CASE "subject_kind" WHEN 'project_update' THEN 'mission_update' ELSE 'mission' END
WHERE "subject_kind" IN ('project_update', 'project');--> statement-breakpoint
UPDATE "runs" SET "context_json" = pg_temp.to_mission_run_context("context_json"),
	"input_sources_json" = pg_temp.to_mission_input_sources("input_sources_json");--> statement-breakpoint
UPDATE "runs" SET "input_json" = pg_temp.to_mission_release_names("input_json"), "output_json" = pg_temp.to_mission_release_names("output_json")
WHERE jsonb_typeof("input_json") = 'object' AND "input_json" ? 'releaseScope'
	OR jsonb_typeof("output_json") = 'object' AND ("output_json" ? 'releaseScope' OR "output_json" ? 'shipped');--> statement-breakpoint
ALTER TABLE "events" DISABLE TRIGGER trigger_occurrences_immutable_trg;--> statement-breakpoint
UPDATE "events" SET "payload_json" = pg_temp.to_mission_release_names("payload_json"),
	"correlation_json" = pg_temp.to_mission_release_names("correlation_json"),
	"source_json" = CASE WHEN "source_json" #>> '{aggregate,kind}' = 'project'
		THEN jsonb_set("source_json", '{aggregate,kind}', '"mission"') ELSE "source_json" END,
	"subject_json" = CASE WHEN "subject_json" ->> 'kind' = 'project'
		THEN jsonb_set("subject_json", '{kind}', '"mission"') ELSE "subject_json" END,
	"ordering_json" = CASE WHEN "ordering_json" ->> 'key' LIKE 'project:%'
		THEN jsonb_set("ordering_json", '{key}', to_jsonb('mission:' || substr("ordering_json" ->> 'key', 9))) ELSE "ordering_json" END
WHERE "event_type" = 'release.due';--> statement-breakpoint
ALTER TABLE "events" ENABLE TRIGGER trigger_occurrences_immutable_trg;--> statement-breakpoint
UPDATE "run_event_waits" SET "filter_json" = pg_temp.to_mission_release_names("filter_json"),
	"or_json" = pg_temp.to_mission_wait_alternatives("or_json")
WHERE "settled_at" IS NULL;--> statement-breakpoint
UPDATE "runs" SET "not_resumable_reason" = 'Started before the Mission rename; start it again'
WHERE "status" IN ('failed', 'canceled', 'expired') AND "not_resumable_reason" IS NULL;

CREATE OR REPLACE FUNCTION pg_temp.to_read_mission(capabilities jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $fn$
	SELECT CASE WHEN jsonb_typeof(capabilities) = 'array' THEN coalesce(
		(SELECT jsonb_agg(CASE WHEN capability = '"read_project"' THEN '"read_mission"'::jsonb ELSE capability END ORDER BY position)
			FROM jsonb_array_elements(capabilities) WITH ORDINALITY AS items (capability, position)), '[]'::jsonb)
	ELSE capabilities END
$fn$;--> statement-breakpoint
UPDATE "kit_versions" SET "declarations_json" = jsonb_set("declarations_json", '{loops}', (
	SELECT jsonb_agg(CASE WHEN jsonb_typeof(loop) = 'object' THEN loop
		|| CASE WHEN loop ? 'capabilities' THEN jsonb_build_object('capabilities', pg_temp.to_read_mission(loop -> 'capabilities')) ELSE '{}' END
		|| CASE WHEN loop ? 'ownCapabilities' THEN jsonb_build_object('ownCapabilities', pg_temp.to_read_mission(loop -> 'ownCapabilities')) ELSE '{}' END
		ELSE loop END ORDER BY position)
	FROM jsonb_array_elements("declarations_json" -> 'loops') WITH ORDINALITY AS items (loop, position)))
WHERE jsonb_typeof("declarations_json" -> 'loops') = 'array'
	AND jsonb_path_exists("declarations_json", '$.loops[*] ? (@.capabilities[*] == "read_project" || @.ownCapabilities[*] == "read_project")');
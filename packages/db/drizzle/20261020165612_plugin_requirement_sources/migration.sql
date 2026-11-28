-- Seeded engineering Ponytail Kits are insert-only, so they take the catalog's sources here.
UPDATE "kits"
SET "agent_environment_json" = '{"plugins":[{"name":"ponytail","policy":"required","sources":[{"kind":"package","packageName":"@dietrichgebert/ponytail","version":"4.9.0"},{"kind":"git","url":"https://github.com/DietrichGebert/ponytail.git","ref":"0a4dd63ad4541f4f655c4108a295916f3c1d8fda"}]}]}'::jsonb
WHERE "id" LIKE 'kit-engineering-%'
  AND "slug" = 'ponytail'
  AND jsonb_typeof("agent_environment_json" -> 'plugins') = 'array'
  AND EXISTS (
    SELECT 1 FROM jsonb_array_elements("agent_environment_json" -> 'plugins') AS "plugin"
    WHERE "plugin" ->> 'name' = 'ponytail'
      AND "plugin" -> 'source' ->> 'kind' = 'package'
      AND "plugin" -> 'source' ->> 'packageName' = '@dietrichgebert/ponytail'
  );
--> statement-breakpoint
UPDATE "kits"
SET "agent_environment_json" = jsonb_set("agent_environment_json", '{plugins}', (
  SELECT jsonb_agg(
    CASE WHEN "plugin" ? 'source'
      THEN ("plugin" - 'source') || jsonb_build_object('sources', jsonb_build_array("plugin" -> 'source'))
      ELSE "plugin"
    END ORDER BY "position")
  FROM jsonb_array_elements("agent_environment_json" -> 'plugins') WITH ORDINALITY AS "item"("plugin", "position")
))
WHERE jsonb_typeof("agent_environment_json" -> 'plugins') = 'array'
  AND EXISTS (SELECT 1 FROM jsonb_array_elements("agent_environment_json" -> 'plugins') AS "plugin" WHERE "plugin" ? 'source');
--> statement-breakpoint
UPDATE "user_agent_preferences"
SET "agent_environment_json" = jsonb_set("agent_environment_json", '{plugins}', (
  SELECT jsonb_agg(
    CASE WHEN "plugin" ? 'source'
      THEN ("plugin" - 'source') || jsonb_build_object('sources', jsonb_build_array("plugin" -> 'source'))
      ELSE "plugin"
    END ORDER BY "position")
  FROM jsonb_array_elements("agent_environment_json" -> 'plugins') WITH ORDINALITY AS "item"("plugin", "position")
))
WHERE jsonb_typeof("agent_environment_json" -> 'plugins') = 'array'
  AND EXISTS (SELECT 1 FROM jsonb_array_elements("agent_environment_json" -> 'plugins') AS "plugin" WHERE "plugin" ? 'source');

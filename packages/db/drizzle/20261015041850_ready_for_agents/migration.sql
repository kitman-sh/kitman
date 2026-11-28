ALTER TABLE "workflow_states" ADD COLUMN "agent_pickup" boolean DEFAULT false NOT NULL;--> statement-breakpoint
INSERT INTO "workflow_states" ("id", "team_id", "name", "category", "position", "color", "agent_pickup")
SELECT gen_random_uuid()::text, "team_id", 'Ready for agents', 'unstarted', -1, '#0ea5e9', true
FROM "task_teams"
WHERE NOT EXISTS (
	SELECT 1 FROM "workflow_states" WHERE "workflow_states"."team_id" = "task_teams"."team_id" AND "workflow_states"."name" = 'Ready for agents'
);--> statement-breakpoint
UPDATE "workflow_states" SET "position" = "ordered"."position"
FROM (
	SELECT "id", row_number() OVER (
		PARTITION BY "team_id"
		ORDER BY array_position(ARRAY['triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled', 'duplicate'], "category"), "position" < 0, "position"
	) - 1 AS "position"
	FROM "workflow_states"
) AS "ordered"
WHERE "ordered"."id" = "workflow_states"."id" AND "ordered"."position" <> "workflow_states"."position";

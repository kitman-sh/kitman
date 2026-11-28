INSERT INTO "workflow_states" ("id", "team_id", "name", "category", "position", "color", "agent_pickup")
SELECT gen_random_uuid()::text, "team_id", 'Blocked', 'started', -1, '#ef4444', false
FROM "task_teams"
WHERE NOT EXISTS (
	SELECT 1 FROM "workflow_states" WHERE "workflow_states"."team_id" = "task_teams"."team_id" AND "workflow_states"."name" = 'Blocked'
);--> statement-breakpoint
UPDATE "workflow_states" SET "position" = "ordered"."position"
FROM (
	SELECT "id", row_number() OVER (
		PARTITION BY "team_id"
		ORDER BY array_position(ARRAY['triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled', 'duplicate'], "category"), "position" < 0, "position"
	) - 1 AS "position"
	FROM "workflow_states"
) AS "ordered"
WHERE "ordered"."id" = "workflow_states"."id" AND "ordered"."position" <> "workflow_states"."position";--> statement-breakpoint
UPDATE "task_teams" SET "milestone_mapping" = "task_teams"."milestone_mapping" || jsonb_build_object('blocked', "blocked"."id")
FROM (
	SELECT DISTINCT ON ("team_id") "team_id", "id" FROM "workflow_states"
	WHERE "name" = 'Blocked' AND "category" <> 'triage'
	ORDER BY "team_id", "position"
) AS "blocked"
WHERE "blocked"."team_id" = "task_teams"."team_id" AND NOT "task_teams"."milestone_mapping" ? 'blocked';

-- Performance joins the seeded Task Types, so agent pickup can start Hillclimb.
CREATE OR REPLACE FUNCTION "kitman_seed_task_types"(workspace text) RETURNS void LANGUAGE sql AS $$
	INSERT INTO "task_types" ("id", "workspace_id", "name", "color", "outcome", "default_loop", "position", "is_default")
	SELECT gen_random_uuid()::text, workspace, seeded.name, seeded.color, seeded.outcome, seeded.loop, seeded.position, seeded.position = 0
	FROM (VALUES
		('Feature', '#5e6ad2', 'feature', 'build', 0),
		('Bug', '#eb5757', 'bug', 'build', 1),
		('Refactor', '#bb87fc', 'refactor', 'build', 2),
		('Docs', '#26b5ce', 'docs', 'build', 3),
		('Migration', '#f2994a', 'migration', 'build', 4),
		('Investigation', '#4cb782', 'investigation', 'research', 5),
		('Performance', '#f2c94c', 'performance', 'hillclimb', 6)
	) AS seeded(name, color, outcome, loop, position)
$$;--> statement-breakpoint
-- A Workspace that already named a Type Performance keeps its own.
INSERT INTO "task_types" ("id", "workspace_id", "name", "color", "outcome", "default_loop", "position", "is_default")
SELECT gen_random_uuid()::text, "organizations"."id", 'Performance', '#f2c94c', 'performance', 'hillclimb',
	COALESCE((SELECT max("position") + 1 FROM "task_types" WHERE "workspace_id" = "organizations"."id"), 0), false
FROM "organizations"
ON CONFLICT ("workspace_id", lower("name")) DO NOTHING;

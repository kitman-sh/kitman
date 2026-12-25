ALTER TABLE "tasks" ADD COLUMN "category_since" timestamp;--> statement-breakpoint
-- The latest move that may have changed the category; one whose categories cannot be told leaves the time unknown.
UPDATE "tasks" SET "category_since" = "moved"."since"
FROM (
	SELECT DISTINCT ON ("task_id") "task_id", CASE WHEN "from_category" <> "to_category" THEN "occurred_at" END AS "since"
	FROM (
		SELECT "history"."task_id", "history"."sequence", "history"."occurred_at",
			coalesce("history"."payload_json"->>'fromCategory', "from_state"."category") AS "from_category",
			coalesce("history"."payload_json"->>'toCategory', "to_state"."category") AS "to_category"
		FROM "task_history" AS "history"
		LEFT JOIN "workflow_states" AS "from_state" ON "from_state"."id" = "history"."payload_json"->>'fromStateId'
		LEFT JOIN "workflow_states" AS "to_state" ON "to_state"."id" = "history"."payload_json"->>'toStateId'
		WHERE "history"."event" IN ('TaskStateChanged', 'TaskMovedTeam')
	) AS "moves"
	WHERE ("from_category" <> "to_category") IS NOT FALSE
	ORDER BY "task_id", "sequence" DESC
) AS "moved"
WHERE "moved"."task_id" = "tasks"."id" AND "moved"."since" IS NOT NULL;

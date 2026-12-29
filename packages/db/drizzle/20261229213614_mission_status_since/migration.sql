ALTER TABLE "missions" ADD COLUMN "status_since" timestamp DEFAULT now();--> statement-breakpoint
ALTER TABLE "missions" ADD COLUMN "work_kind" text DEFAULT 'empty';--> statement-breakpoint
ALTER TABLE "missions" ADD COLUMN "work_since" timestamp DEFAULT now();--> statement-breakpoint
ALTER TABLE "missions" ADD CONSTRAINT "missions_work_kind_check" CHECK ("work_kind" IN ('empty', 'open', 'done'));--> statement-breakpoint
-- The defaults above are for new Missions. An older one entered its status at its latest recorded change to it, or at its
-- creation while planned with none recorded.
UPDATE "missions" SET "updated_at" = "missions"."updated_at", "status_since" = CASE
	WHEN "changed"."to" = "missions"."status" THEN "changed"."at"
	WHEN "changed"."to" IS NULL AND "missions"."status" = 'planned' THEN "missions"."created_at"
END, "work_kind" = CASE
	WHEN NOT EXISTS (SELECT 1 FROM "tasks" WHERE "tasks"."mission_id" = "missions"."id") THEN 'empty'
	WHEN EXISTS (SELECT 1 FROM "tasks" WHERE "tasks"."mission_id" = "missions"."id" AND "tasks"."state_category" NOT IN ('completed', 'canceled', 'duplicate')) THEN 'open'
END, "work_since" = CASE
	WHEN NOT EXISTS (SELECT 1 FROM "tasks" WHERE "tasks"."mission_id" = "missions"."id") THEN greatest("missions"."created_at", (
		SELECT max("history"."occurred_at") FROM "task_history" AS "history"
		WHERE "history"."event" = 'TaskPlanned' AND "history"."payload_json"->>'previousProjectId' = "missions"."id"
	))
END
FROM "missions" AS "mission"
LEFT JOIN LATERAL (
	SELECT "events"."payload_json"->>'to' AS "to", "events"."occurred_at" AS "at" FROM "events"
	WHERE "events"."workspace_id" = "mission"."workspace_id" AND "events"."event_type" = 'mission.status_changed'
		AND "events"."correlation_json"->>'missionId' = "mission"."id"
	ORDER BY "events"."sequence" DESC
	LIMIT 1
) AS "changed" ON true
WHERE "mission"."id" = "missions"."id";

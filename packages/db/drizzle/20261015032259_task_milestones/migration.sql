CREATE TABLE "applied_task_milestones" (
	"task_id" text,
	"source_kind" text,
	"source_id" text,
	"milestone" text,
	"applied_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "applied_task_milestones_pkey" PRIMARY KEY("task_id","source_kind","source_id","milestone"),
	CONSTRAINT "applied_task_milestones_source_kind_check" CHECK ("source_kind" IN ('run', 'change_request'))
);
--> statement-breakpoint
ALTER TABLE "applied_task_milestones" ADD CONSTRAINT "applied_task_milestones_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
UPDATE "task_teams" SET "milestone_mapping" = "task_teams"."milestone_mapping" || jsonb_build_object('completed', "review"."id")
FROM (
	SELECT DISTINCT ON ("team_id") "team_id", "id" FROM "workflow_states" WHERE "name" = 'In Review' ORDER BY "team_id", "position"
) AS "review"
WHERE "review"."team_id" = "task_teams"."team_id" AND NOT "task_teams"."milestone_mapping" ? 'completed';--> statement-breakpoint
UPDATE "task_teams" SET "milestone_mapping" = "milestone_mapping" || jsonb_build_object('completed', "milestone_mapping" -> 'change_request_opened')
WHERE NOT "milestone_mapping" ? 'completed' AND "milestone_mapping" ? 'change_request_opened';

ALTER TABLE "tasks" ADD COLUMN "board_position" integer;--> statement-breakpoint
WITH ranked_tasks AS (
  SELECT
    "id",
    ROW_NUMBER() OVER (PARTITION BY "project_id", "status" ORDER BY "created_at", "id") * 1000 AS "position"
  FROM "tasks"
)
UPDATE "tasks"
SET "board_position" = ranked_tasks."position"
FROM ranked_tasks
WHERE "tasks"."id" = ranked_tasks."id";--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "board_position" SET DEFAULT 0;--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "board_position" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_project_status_board_position_idx" ON "tasks" ("project_id","status","board_position");--> statement-breakpoint
CREATE INDEX "tasks_project_archived_updated_idx" ON "tasks" ("project_id","status","updated_at");

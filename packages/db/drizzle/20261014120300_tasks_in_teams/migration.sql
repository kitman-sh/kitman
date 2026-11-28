CREATE TABLE "task_history" (
	"id" text PRIMARY KEY,
	"task_id" text NOT NULL,
	"sequence" integer NOT NULL,
	"event" text NOT NULL,
	"payload_json" jsonb NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" text NOT NULL,
	"cause_json" jsonb NOT NULL,
	"occurred_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "task_keys" (
	"workspace_id" text NOT NULL,
	"key" text NOT NULL,
	"task_id" text NOT NULL,
	"current" boolean NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP TRIGGER "tasks_allocate_task_key_trigger" ON "tasks";--> statement-breakpoint
DROP TRIGGER "tasks_task_key_immutable_trigger" ON "tasks";--> statement-breakpoint
DROP FUNCTION "allocate_task_key"();--> statement-breakpoint
DROP FUNCTION "prevent_task_key_change"();--> statement-breakpoint
ALTER TABLE "tasks" DROP CONSTRAINT "tasks_task_key_check";--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "task_key" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "team_id" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "number" integer;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "state_id" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "state_category" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "priority" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "assignee_id" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "creator_actor_type" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "creator_actor_id" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "origin_json" jsonb;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "parent_id" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "sort_key" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "started_at" timestamp;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "completed_at" timestamp;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "canceled_at" timestamp;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "triaged_at" timestamp;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
WITH "first_teams" AS (
	SELECT DISTINCT ON ("task_teams"."workspace_id") "task_teams"."workspace_id", "task_teams"."team_id"
	FROM "task_teams" JOIN "teams" ON "teams"."id" = "task_teams"."team_id"
	ORDER BY "task_teams"."workspace_id", "teams"."created_at", "task_teams"."team_id"
)
UPDATE "tasks" SET "team_id" = coalesce("project_team"."team_id", "first_teams"."team_id")
FROM "tasks" AS "task"
LEFT JOIN "projects" ON "projects"."id" = "task"."project_id"
LEFT JOIN "task_teams" AS "project_team" ON "project_team"."team_id" = "projects"."team_id"
LEFT JOIN "first_teams" ON "first_teams"."workspace_id" = "task"."workspace_id"
WHERE "tasks"."id" = "task"."id";--> statement-breakpoint
WITH "numbered" AS (
	SELECT "id", row_number() OVER (PARTITION BY "team_id" ORDER BY "created_at", "id") AS "number"
	FROM "tasks"
)
UPDATE "tasks" SET "number" = "numbered"."number", "sort_key" = lpad("numbered"."number"::text, 10, '0')
FROM "numbered" WHERE "tasks"."id" = "numbered"."id";--> statement-breakpoint
WITH "mapped" AS (
	SELECT "id", CASE
		WHEN lower("status") IN ('done', 'completed', 'closed', 'merged') THEN 'Done'
		WHEN lower("status") IN ('canceled', 'cancelled', 'won''t do') THEN 'Canceled'
		WHEN lower("status") IN ('in progress', 'started') THEN 'In Progress'
		WHEN lower("status") IN ('in review', 'review') THEN 'In Review'
		WHEN lower("status") IN ('todo', 'ready', 'unstarted') THEN 'Todo'
		ELSE 'Backlog'
	END AS "state_name"
	FROM "tasks"
)
UPDATE "tasks" SET "state_id" = coalesce("named"."id", "task_teams"."default_state_id")
FROM "mapped"
JOIN "tasks" AS "task" ON "task"."id" = "mapped"."id"
JOIN "task_teams" ON "task_teams"."team_id" = "task"."team_id"
LEFT JOIN "workflow_states" AS "named" ON "named"."team_id" = "task"."team_id" AND "named"."name" = "mapped"."state_name"
WHERE "tasks"."id" = "mapped"."id";--> statement-breakpoint
UPDATE "tasks" SET
	"state_category" = "workflow_states"."category",
	"started_at" = CASE WHEN "workflow_states"."category" = 'started' THEN "tasks"."updated_at" END,
	"completed_at" = CASE WHEN "workflow_states"."category" = 'completed' THEN "tasks"."updated_at" END,
	"canceled_at" = CASE WHEN "workflow_states"."category" IN ('canceled', 'duplicate') THEN "tasks"."updated_at" END
FROM "workflow_states" WHERE "workflow_states"."id" = "tasks"."state_id";--> statement-breakpoint
UPDATE "tasks" SET
	"creator_actor_type" = 'system',
	"creator_actor_id" = 'kitman',
	"origin_json" = jsonb_strip_nulls(jsonb_build_object(
		'kind', 'migrated',
		'previousKeys', to_jsonb(array_remove(ARRAY[nullif("task_key", ''), nullif(upper("work_source_key"), "task_key")], NULL)),
		'formerSourceKind', "work_source_kind",
		'formerSourceUrl', "work_source_url"
	)),
	"task_key" = "task_teams"."key" || '-' || "tasks"."number"
FROM "task_teams" WHERE "task_teams"."team_id" = "tasks"."team_id";--> statement-breakpoint
CREATE UNIQUE INDEX "task_keys_workspace_key_uidx" ON "task_keys" ("workspace_id","key");--> statement-breakpoint
INSERT INTO "task_keys" ("workspace_id", "key", "task_id", "current")
SELECT "workspace_id", "task_key", "id", true FROM "tasks";--> statement-breakpoint
INSERT INTO "task_keys" ("workspace_id", "key", "task_id", "current")
SELECT "workspace_id", "origin_json" -> 'previousKeys' ->> 0, "id", false FROM "tasks";--> statement-breakpoint
INSERT INTO "task_keys" ("workspace_id", "key", "task_id", "current")
SELECT "tasks"."workspace_id", "alias"."key", min("tasks"."id"), false
FROM "tasks" CROSS JOIN LATERAL jsonb_array_elements_text("tasks"."origin_json" -> 'previousKeys') WITH ORDINALITY AS "alias"("key", "position")
WHERE "alias"."position" > 1
GROUP BY "tasks"."workspace_id", "alias"."key"
HAVING count(*) = 1
ON CONFLICT DO NOTHING;--> statement-breakpoint
UPDATE "task_teams" SET "next_task_number" = "counted"."next"
FROM (SELECT "team_id", max("number") + 1 AS "next" FROM "tasks" GROUP BY "team_id") AS "counted"
WHERE "task_teams"."team_id" = "counted"."team_id";--> statement-breakpoint
UPDATE "tasks" SET "title" = coalesce(nullif(left(btrim("title"), 240), ''), 'Untitled') WHERE char_length("title") NOT BETWEEN 1 AND 240;--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "team_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "number" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "state_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "state_category" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "creator_actor_type" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "creator_actor_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "origin_json" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "sort_key" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "task_execution_records" DROP CONSTRAINT "task_execution_records_task_project_fkey";--> statement-breakpoint
ALTER TABLE "projects" DROP CONSTRAINT "projects_team_workspace_fkey";--> statement-breakpoint
ALTER TABLE "task_assets" DROP CONSTRAINT "task_assets_project_id_projects_id_fkey";--> statement-breakpoint
ALTER TABLE "task_assets" DROP CONSTRAINT "task_assets_task_project_fkey";--> statement-breakpoint
ALTER TABLE "task_links" DROP CONSTRAINT "task_links_project_id_projects_id_fkey";--> statement-breakpoint
ALTER TABLE "task_links" DROP CONSTRAINT "task_links_task_project_fkey";--> statement-breakpoint
ALTER TABLE "task_thread_entries" DROP CONSTRAINT "task_thread_entries_project_id_projects_id_fkey";--> statement-breakpoint
ALTER TABLE "task_thread_entries" DROP CONSTRAINT "task_thread_entries_task_project_fkey";--> statement-breakpoint
DROP TABLE "workspace_task_key_counters";--> statement-breakpoint
ALTER TABLE "tasks" DROP CONSTRAINT "tasks_work_source_kind_check";--> statement-breakpoint
ALTER TABLE "tasks" DROP CONSTRAINT "tasks_sync_state_check";--> statement-breakpoint
DROP INDEX "tasks_work_source_key_idx";--> statement-breakpoint
DROP INDEX "tasks_tracker_issue_uidx";--> statement-breakpoint
DROP INDEX "projects_workspace_team_id_idx";--> statement-breakpoint
DROP INDEX "projects_team_id_idx";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "work_source_kind";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "work_source_connection_id";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "work_source_external_id";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "work_source_url";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "work_source_key";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "status";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "sync_state";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "last_synced_at";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "team_id";--> statement-breakpoint
ALTER TABLE "task_assets" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "task_execution_records" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "task_links" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "task_thread_entries" DROP COLUMN "project_id";--> statement-breakpoint
CREATE UNIQUE INDEX "task_history_task_sequence_uidx" ON "task_history" ("task_id","sequence");--> statement-breakpoint
CREATE UNIQUE INDEX "task_keys_task_current_uidx" ON "task_keys" ("task_id") WHERE "current";--> statement-breakpoint
CREATE INDEX "tasks_team_category_sort_idx" ON "tasks" ("team_id","state_category","sort_key");--> statement-breakpoint
CREATE INDEX "tasks_assignee_category_idx" ON "tasks" ("assignee_id","state_category");--> statement-breakpoint
CREATE INDEX "tasks_parent_idx" ON "tasks" ("parent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_team_number_uidx" ON "tasks" ("team_id","number");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_states_id_team_uidx" ON "workflow_states" ("id","team_id");--> statement-breakpoint
ALTER TABLE "task_execution_records" ADD CONSTRAINT "task_execution_records_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_history" ADD CONSTRAINT "task_history_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_keys" ADD CONSTRAINT "task_keys_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_team_id_task_teams_team_id_fkey" FOREIGN KEY ("team_id") REFERENCES "task_teams"("team_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_assignee_id_users_id_fkey" FOREIGN KEY ("assignee_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_state_team_fkey" FOREIGN KEY ("state_id","team_id") REFERENCES "workflow_states"("id","team_id");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_parent_fkey" FOREIGN KEY ("parent_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_number_check" CHECK ("number" > 0);--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_priority_check" CHECK ("priority" BETWEEN 0 AND 4);--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_state_category_check" CHECK ("state_category" IN ('triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled', 'duplicate'));--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_title_check" CHECK (char_length("title") BETWEEN 1 AND 240);

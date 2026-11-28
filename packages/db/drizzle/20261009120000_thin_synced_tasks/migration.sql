DROP TABLE IF EXISTS "graph_explorer_snapshots" CASCADE;--> statement-breakpoint
DROP TABLE IF EXISTS "task_archive_search_snapshot_items" CASCADE;--> statement-breakpoint
DROP TABLE IF EXISTS "task_archive_search_snapshots" CASCADE;--> statement-breakpoint
DROP TABLE IF EXISTS "task_creation_idempotency" CASCADE;--> statement-breakpoint
DROP TABLE IF EXISTS "task_relation_creation_idempotency" CASCADE;--> statement-breakpoint
DROP TABLE IF EXISTS "task_loop_settings" CASCADE;--> statement-breakpoint
DROP TABLE IF EXISTS "task_placements" CASCADE;--> statement-breakpoint
DROP TABLE IF EXISTS "task_relations" CASCADE;--> statement-breakpoint
DROP TABLE IF EXISTS "task_views" CASCADE;--> statement-breakpoint
DROP FUNCTION IF EXISTS "enforce_task_view_project_workspace"() CASCADE;--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN IF EXISTS "profile_id" CASCADE;--> statement-breakpoint
DROP TABLE IF EXISTS "task_profiles" CASCADE;--> statement-breakpoint
DROP INDEX IF EXISTS "task_dependencies_task_state_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "task_dependencies_blocking_task_state_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "tasks_status_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "tasks_project_status_board_position_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "tasks_project_archived_created_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "tasks_archive_search_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "tasks_profile_id_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "tasks_workspace_project_profile_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "tasks_source_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "tasks_source_uidx";--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "labels_json" jsonb DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "sync_state" text DEFAULT 'synced' NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "last_synced_at" timestamp;--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "type";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "priority";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "tags_json";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "due_at";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "source_type";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "source_external_id";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "source_url";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "board_position";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "created_by_user_id";--> statement-breakpoint
ALTER TABLE "task_dependencies" DROP COLUMN "state";--> statement-breakpoint
ALTER TABLE "task_dependencies" DROP COLUMN "waived_by_actor_type";--> statement-breakpoint
ALTER TABLE "task_dependencies" DROP COLUMN "waived_by_actor_id";--> statement-breakpoint
ALTER TABLE "task_dependencies" DROP COLUMN "waived_at";--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "status" SET DEFAULT 'open';--> statement-breakpoint
DELETE FROM "work_follows" WHERE "target_json"->>'kind' <> 'task';--> statement-breakpoint
ALTER TABLE "work_follows" DROP CONSTRAINT "work_follows_target_kind_check";--> statement-breakpoint
ALTER TABLE "work_follows" ADD CONSTRAINT "work_follows_target_kind_check" CHECK ("target_kind" IN ('task'));--> statement-breakpoint
UPDATE "tasks" SET "work_source_kind" = 'words' WHERE "work_source_kind" IS NULL;--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "work_source_kind" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "task_dependencies_task_id_idx" ON "task_dependencies" ("task_id");--> statement-breakpoint
CREATE INDEX "task_dependencies_blocking_task_id_idx" ON "task_dependencies" ("blocking_task_id");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_sync_state_check" CHECK ("sync_state" IN ('synced', 'out_of_sync'));--> statement-breakpoint
ALTER TABLE "tasks" DROP CONSTRAINT "tasks_work_source_kind_check", ADD CONSTRAINT "tasks_work_source_kind_check" CHECK ("work_source_kind" IN ('tracker', 'plan_ticket', 'words'));

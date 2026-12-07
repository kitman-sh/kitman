-- Rolls back 20261207051548_mission_storage_rename: the Mission tables and columns take their Project names again; no row changes.
-- Run it in one transaction that stops on the first error: psql -v ON_ERROR_STOP=1 --single-transaction -f <this file>.
ALTER TABLE "removed_vision_links" RENAME CONSTRAINT "removed_vision_links_mission_id_missions_id_fkey" TO "removed_vision_links_project_id_projects_id_fkey";--> statement-breakpoint
ALTER TABLE "loop_input_defaults" RENAME CONSTRAINT "loop_input_defaults_mission_id_missions_id_fkey" TO "loop_input_defaults_project_id_projects_id_fkey";--> statement-breakpoint
ALTER TABLE "tasks" RENAME CONSTRAINT "tasks_mission_id_missions_id_fkey" TO "tasks_project_id_projects_id_fkey";--> statement-breakpoint
ALTER TABLE "milestones" RENAME CONSTRAINT "milestones_mission_id_missions_id_fkey" TO "milestones_project_id_projects_id_fkey";--> statement-breakpoint
ALTER TABLE "mission_updates" RENAME CONSTRAINT "mission_updates_drafted_by_run_id_runs_id_fkey" TO "project_updates_drafted_by_run_id_runs_id_fkey";--> statement-breakpoint
ALTER TABLE "mission_updates" RENAME CONSTRAINT "mission_updates_author_id_users_id_fkey" TO "project_updates_author_id_users_id_fkey";--> statement-breakpoint
ALTER TABLE "mission_updates" RENAME CONSTRAINT "mission_updates_mission_id_missions_id_fkey" TO "project_updates_project_id_projects_id_fkey";--> statement-breakpoint
ALTER TABLE "mission_updates" RENAME CONSTRAINT "mission_updates_workspace_id_organizations_id_fkey" TO "project_updates_workspace_id_organizations_id_fkey";--> statement-breakpoint
ALTER TABLE "mission_updates" RENAME CONSTRAINT "mission_updates_pkey" TO "project_updates_pkey";--> statement-breakpoint
ALTER TABLE "mission_members" RENAME CONSTRAINT "mission_members_user_id_users_id_fkey" TO "project_members_user_id_users_id_fkey";--> statement-breakpoint
ALTER TABLE "mission_members" RENAME CONSTRAINT "mission_members_mission_id_missions_id_fkey" TO "project_members_project_id_projects_id_fkey";--> statement-breakpoint
ALTER TABLE "mission_members" RENAME CONSTRAINT "mission_members_pkey" TO "project_members_pkey";--> statement-breakpoint
ALTER TABLE "missions" RENAME CONSTRAINT "missions_vision_id_visions_id_fkey" TO "projects_vision_id_visions_id_fkey";--> statement-breakpoint
ALTER TABLE "missions" RENAME CONSTRAINT "missions_lead_id_users_id_fkey" TO "projects_lead_id_users_id_fkey";--> statement-breakpoint
ALTER TABLE "missions" RENAME CONSTRAINT "missions_workspace_id_organizations_id_fkey" TO "projects_workspace_id_organizations_id_fkey";--> statement-breakpoint
ALTER TABLE "missions" RENAME CONSTRAINT "missions_pkey" TO "projects_pkey";--> statement-breakpoint
ALTER INDEX "tasks_mission_milestone_idx" RENAME TO "tasks_project_milestone_idx";--> statement-breakpoint
ALTER INDEX "missions_vision_idx" RENAME TO "projects_vision_idx";--> statement-breakpoint
ALTER INDEX "missions_workspace_idx" RENAME TO "projects_workspace_idx";--> statement-breakpoint
ALTER INDEX "mission_updates_workspace_idx" RENAME TO "project_updates_workspace_idx";--> statement-breakpoint
ALTER INDEX "mission_updates_drafted_by_run_uidx" RENAME TO "project_updates_drafted_by_run_uidx";--> statement-breakpoint
ALTER INDEX "mission_updates_mission_posted_idx" RENAME TO "project_updates_project_posted_idx";--> statement-breakpoint
ALTER INDEX "mission_members_user_idx" RENAME TO "project_members_user_idx";--> statement-breakpoint
ALTER INDEX "milestones_mission_position_idx" RENAME TO "milestones_project_position_idx";--> statement-breakpoint
ALTER TABLE "missions" RENAME CONSTRAINT "missions_delivery_target_check" TO "projects_delivery_target_check";--> statement-breakpoint
ALTER TABLE "missions" RENAME CONSTRAINT "missions_release_trigger_check" TO "projects_release_trigger_check";--> statement-breakpoint
ALTER TABLE "missions" RENAME CONSTRAINT "missions_status_check" TO "projects_status_check";--> statement-breakpoint
ALTER TABLE "missions" RENAME CONSTRAINT "missions_name_check" TO "projects_name_check";--> statement-breakpoint
ALTER TABLE "mission_updates" RENAME CONSTRAINT "mission_updates_note_check" TO "project_updates_note_check";--> statement-breakpoint
ALTER TABLE "mission_updates" RENAME CONSTRAINT "mission_updates_health_check" TO "project_updates_health_check";--> statement-breakpoint
ALTER TABLE "mission_updates" RENAME CONSTRAINT "mission_updates_posted_or_drafted_check" TO "project_updates_posted_or_drafted_check";--> statement-breakpoint
ALTER TABLE "loop_input_defaults" RENAME COLUMN "mission_id" TO "project_id";--> statement-breakpoint
ALTER TABLE "tasks" RENAME COLUMN "mission_id" TO "project_id";--> statement-breakpoint
ALTER TABLE "removed_vision_links" RENAME COLUMN "mission_id" TO "project_id";--> statement-breakpoint
ALTER TABLE "mission_updates" RENAME COLUMN "mission_id" TO "project_id";--> statement-breakpoint
ALTER TABLE "mission_members" RENAME COLUMN "mission_id" TO "project_id";--> statement-breakpoint
ALTER TABLE "milestones" RENAME COLUMN "mission_id" TO "project_id";--> statement-breakpoint
ALTER TABLE "missions" RENAME TO "projects";--> statement-breakpoint
ALTER TABLE "mission_updates" RENAME TO "project_updates";--> statement-breakpoint
ALTER TABLE "mission_members" RENAME TO "project_members";--> statement-breakpoint
DO $$ BEGIN
	IF to_regclass('drizzle.__drizzle_migrations') IS NOT NULL THEN
		DELETE FROM "drizzle"."__drizzle_migrations" WHERE "name" = '20261207051548_mission_storage_rename';
	END IF;
END $$;--> statement-breakpoint

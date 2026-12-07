ALTER TABLE "project_members" RENAME TO "mission_members";--> statement-breakpoint
ALTER TABLE "project_updates" RENAME TO "mission_updates";--> statement-breakpoint
ALTER TABLE "projects" RENAME TO "missions";--> statement-breakpoint
ALTER TABLE "milestones" RENAME COLUMN "project_id" TO "mission_id";--> statement-breakpoint
ALTER TABLE "mission_members" RENAME COLUMN "project_id" TO "mission_id";--> statement-breakpoint
ALTER TABLE "mission_updates" RENAME COLUMN "project_id" TO "mission_id";--> statement-breakpoint
ALTER TABLE "removed_vision_links" RENAME COLUMN "project_id" TO "mission_id";--> statement-breakpoint
ALTER TABLE "tasks" RENAME COLUMN "project_id" TO "mission_id";--> statement-breakpoint
ALTER TABLE "loop_input_defaults" RENAME COLUMN "project_id" TO "mission_id";--> statement-breakpoint
ALTER TABLE "mission_updates" RENAME CONSTRAINT "project_updates_posted_or_drafted_check" TO "mission_updates_posted_or_drafted_check";--> statement-breakpoint
ALTER TABLE "mission_updates" RENAME CONSTRAINT "project_updates_health_check" TO "mission_updates_health_check";--> statement-breakpoint
ALTER TABLE "mission_updates" RENAME CONSTRAINT "project_updates_note_check" TO "mission_updates_note_check";--> statement-breakpoint
ALTER TABLE "missions" RENAME CONSTRAINT "projects_name_check" TO "missions_name_check";--> statement-breakpoint
ALTER TABLE "missions" RENAME CONSTRAINT "projects_status_check" TO "missions_status_check";--> statement-breakpoint
ALTER TABLE "missions" RENAME CONSTRAINT "projects_release_trigger_check" TO "missions_release_trigger_check";--> statement-breakpoint
ALTER TABLE "missions" RENAME CONSTRAINT "projects_delivery_target_check" TO "missions_delivery_target_check";--> statement-breakpoint
ALTER INDEX "milestones_project_position_idx" RENAME TO "milestones_mission_position_idx";--> statement-breakpoint
ALTER INDEX "project_members_user_idx" RENAME TO "mission_members_user_idx";--> statement-breakpoint
ALTER INDEX "project_updates_project_posted_idx" RENAME TO "mission_updates_mission_posted_idx";--> statement-breakpoint
ALTER INDEX "project_updates_drafted_by_run_uidx" RENAME TO "mission_updates_drafted_by_run_uidx";--> statement-breakpoint
ALTER INDEX "project_updates_workspace_idx" RENAME TO "mission_updates_workspace_idx";--> statement-breakpoint
ALTER INDEX "projects_workspace_idx" RENAME TO "missions_workspace_idx";--> statement-breakpoint
ALTER INDEX "projects_vision_idx" RENAME TO "missions_vision_idx";--> statement-breakpoint
ALTER INDEX "tasks_project_milestone_idx" RENAME TO "tasks_mission_milestone_idx";--> statement-breakpoint
ALTER TABLE "missions" RENAME CONSTRAINT "projects_pkey" TO "missions_pkey";--> statement-breakpoint
ALTER TABLE "missions" RENAME CONSTRAINT "projects_workspace_id_organizations_id_fkey" TO "missions_workspace_id_organizations_id_fkey";--> statement-breakpoint
ALTER TABLE "missions" RENAME CONSTRAINT "projects_lead_id_users_id_fkey" TO "missions_lead_id_users_id_fkey";--> statement-breakpoint
ALTER TABLE "missions" RENAME CONSTRAINT "projects_vision_id_visions_id_fkey" TO "missions_vision_id_visions_id_fkey";--> statement-breakpoint
ALTER TABLE "mission_members" RENAME CONSTRAINT "project_members_pkey" TO "mission_members_pkey";--> statement-breakpoint
ALTER TABLE "mission_members" RENAME CONSTRAINT "project_members_project_id_projects_id_fkey" TO "mission_members_mission_id_missions_id_fkey";--> statement-breakpoint
ALTER TABLE "mission_members" RENAME CONSTRAINT "project_members_user_id_users_id_fkey" TO "mission_members_user_id_users_id_fkey";--> statement-breakpoint
ALTER TABLE "mission_updates" RENAME CONSTRAINT "project_updates_pkey" TO "mission_updates_pkey";--> statement-breakpoint
ALTER TABLE "mission_updates" RENAME CONSTRAINT "project_updates_workspace_id_organizations_id_fkey" TO "mission_updates_workspace_id_organizations_id_fkey";--> statement-breakpoint
ALTER TABLE "mission_updates" RENAME CONSTRAINT "project_updates_project_id_projects_id_fkey" TO "mission_updates_mission_id_missions_id_fkey";--> statement-breakpoint
ALTER TABLE "mission_updates" RENAME CONSTRAINT "project_updates_author_id_users_id_fkey" TO "mission_updates_author_id_users_id_fkey";--> statement-breakpoint
ALTER TABLE "mission_updates" RENAME CONSTRAINT "project_updates_drafted_by_run_id_runs_id_fkey" TO "mission_updates_drafted_by_run_id_runs_id_fkey";--> statement-breakpoint
ALTER TABLE "milestones" RENAME CONSTRAINT "milestones_project_id_projects_id_fkey" TO "milestones_mission_id_missions_id_fkey";--> statement-breakpoint
ALTER TABLE "tasks" RENAME CONSTRAINT "tasks_project_id_projects_id_fkey" TO "tasks_mission_id_missions_id_fkey";--> statement-breakpoint
ALTER TABLE "loop_input_defaults" RENAME CONSTRAINT "loop_input_defaults_project_id_projects_id_fkey" TO "loop_input_defaults_mission_id_missions_id_fkey";--> statement-breakpoint
ALTER TABLE "removed_vision_links" RENAME CONSTRAINT "removed_vision_links_project_id_projects_id_fkey" TO "removed_vision_links_mission_id_missions_id_fkey";
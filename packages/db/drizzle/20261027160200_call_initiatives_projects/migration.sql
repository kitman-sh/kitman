ALTER TABLE "initiatives" RENAME TO "projects";
--> statement-breakpoint
ALTER TABLE "projects" RENAME COLUMN "owner_id" TO "lead_id";
--> statement-breakpoint
ALTER TABLE "milestones" RENAME COLUMN "initiative_id" TO "project_id";
--> statement-breakpoint
ALTER TABLE "tasks" RENAME COLUMN "initiative_id" TO "project_id";
--> statement-breakpoint
ALTER INDEX "initiatives_workspace_idx" RENAME TO "projects_workspace_idx";
--> statement-breakpoint
ALTER INDEX "milestones_initiative_position_idx" RENAME TO "milestones_project_position_idx";
--> statement-breakpoint
ALTER INDEX "tasks_initiative_milestone_idx" RENAME TO "tasks_project_milestone_idx";
--> statement-breakpoint
ALTER TABLE "projects" RENAME CONSTRAINT "initiatives_pkey" TO "projects_pkey";
--> statement-breakpoint
ALTER TABLE "projects" RENAME CONSTRAINT "initiatives_name_check" TO "projects_name_check";
--> statement-breakpoint
ALTER TABLE "projects" RENAME CONSTRAINT "initiatives_status_check" TO "projects_status_check";
--> statement-breakpoint
ALTER TABLE "projects" RENAME CONSTRAINT "initiatives_workspace_id_organizations_id_fkey" TO "projects_workspace_id_organizations_id_fkey";
--> statement-breakpoint
ALTER TABLE "projects" RENAME CONSTRAINT "initiatives_owner_id_users_id_fkey" TO "projects_lead_id_users_id_fkey";
--> statement-breakpoint
ALTER TABLE "milestones" RENAME CONSTRAINT "milestones_initiative_id_initiatives_id_fkey" TO "milestones_project_id_projects_id_fkey";
--> statement-breakpoint
ALTER TABLE "tasks" RENAME CONSTRAINT "tasks_initiative_id_initiatives_id_fkey" TO "tasks_project_id_projects_id_fkey";
--> statement-breakpoint
UPDATE "saved_views" SET "query_json" = jsonb_set(
    CASE WHEN "query_json" ->> 'grouping' = 'initiative' THEN jsonb_set("query_json", '{grouping}', '"project"') ELSE "query_json" END,
    '{filter,conditions}',
    (SELECT coalesce(jsonb_agg(CASE WHEN condition ->> 'field' = 'initiative' THEN jsonb_set(condition, '{field}', '"project"') ELSE condition END ORDER BY position), '[]'::jsonb)
      FROM jsonb_array_elements("query_json" -> 'filter' -> 'conditions') WITH ORDINALITY AS conditions(condition, position)))
  WHERE "query_json" ->> 'grouping' = 'initiative' OR "query_json" -> 'filter' -> 'conditions' @> '[{"field": "initiative"}]';
--> statement-breakpoint
UPDATE "task_history" SET "payload_json" = ("payload_json" - 'initiativeId' - 'previousInitiativeId')
  || CASE WHEN "payload_json" ? 'initiativeId' THEN jsonb_build_object('projectId', "payload_json" -> 'initiativeId') ELSE '{}'::jsonb END
  || CASE WHEN "payload_json" ? 'previousInitiativeId' THEN jsonb_build_object('previousProjectId', "payload_json" -> 'previousInitiativeId') ELSE '{}'::jsonb END
  WHERE "event" = 'TaskPlanned';
--> statement-breakpoint
UPDATE "audit_events" SET "action" = 'project.' || substr("action", length('initiative.') + 1) WHERE "action" LIKE 'initiative.%';
--> statement-breakpoint
UPDATE "audit_events" SET "entity_type" = 'project' WHERE "entity_type" = 'initiative';

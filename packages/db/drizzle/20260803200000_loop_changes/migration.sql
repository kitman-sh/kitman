ALTER TABLE "workflow_changes" RENAME TO "loop_changes";

ALTER INDEX "workflow_changes_workspace_status_created_idx" RENAME TO "loop_changes_workspace_status_created_idx";
ALTER INDEX "workflow_changes_project_status_created_idx" RENAME TO "loop_changes_project_status_created_idx";
ALTER INDEX "workflow_changes_project_workspace_created_idx" RENAME TO "loop_changes_project_workspace_created_idx";
ALTER INDEX "workflow_changes_workflow_status_idx" RENAME TO "loop_changes_workflow_status_idx";
ALTER INDEX "workflow_changes_workflow_project_idx" RENAME TO "loop_changes_workflow_project_idx";
ALTER INDEX "workflow_changes_proposed_by_actor_idx" RENAME TO "loop_changes_proposed_by_actor_idx";
ALTER INDEX "workflow_changes_applied_workflow_id_idx" RENAME TO "loop_changes_applied_workflow_id_idx";
ALTER INDEX "workflow_changes_approval_search_trgm_idx" RENAME TO "loop_changes_approval_search_trgm_idx";

ALTER TABLE "loop_changes"
  RENAME CONSTRAINT "workflow_changes_project_id_projects_id_fkey" TO "loop_changes_project_id_projects_id_fkey";
ALTER TABLE "loop_changes"
  RENAME CONSTRAINT "workflow_changes_workflow_id_workflows_id_fkey" TO "loop_changes_workflow_id_workflows_id_fkey";
ALTER TABLE "loop_changes"
  RENAME CONSTRAINT "workflow_changes_applied_workflow_id_workflows_id_fkey" TO "loop_changes_applied_workflow_id_workflows_id_fkey";
ALTER TABLE "loop_changes"
  RENAME CONSTRAINT "workflow_changes_project_workspace_fkey" TO "loop_changes_project_workspace_fkey";
ALTER TABLE "loop_changes"
  RENAME CONSTRAINT "workflow_changes_workflow_project_fkey" TO "loop_changes_workflow_project_fkey";
ALTER TABLE "loop_changes"
  RENAME CONSTRAINT "workflow_changes_applied_workflow_project_fkey" TO "loop_changes_applied_workflow_project_fkey";

ALTER TABLE "loop_bundle_artifacts" RENAME COLUMN "workflow_change_id" TO "loop_change_id";
ALTER INDEX "loop_bundle_artifacts_workflow_change_idx" RENAME TO "loop_bundle_artifacts_loop_change_idx";
ALTER TABLE "loop_bundle_artifacts"
  RENAME CONSTRAINT "loop_bundle_artifacts_workflow_change_fkey" TO "loop_bundle_artifacts_loop_change_fkey";

ALTER TRIGGER "workflow_changes_migration_write_guard" ON "loop_changes"
  RENAME TO "loop_changes_migration_write_guard";

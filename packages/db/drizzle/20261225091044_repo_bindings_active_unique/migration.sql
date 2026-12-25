ALTER TABLE "repo_bindings" ADD COLUMN "project_platform" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "project_platform" text;--> statement-breakpoint
DROP INDEX "repo_bindings_workspace_provider_host_owner_name_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "repo_bindings_workspace_provider_host_owner_name_uidx" ON "repo_bindings" ("workspace_id","provider","host","owner","name") WHERE "status" = 'active';
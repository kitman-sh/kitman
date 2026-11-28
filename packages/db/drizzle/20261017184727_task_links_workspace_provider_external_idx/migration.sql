DROP INDEX "task_links_provider_external_idx";--> statement-breakpoint
CREATE INDEX "task_links_workspace_provider_external_idx" ON "task_links" ("workspace_id","provider","external_id");
DROP INDEX "package_resources_shipped_uidx";--> statement-breakpoint
DROP INDEX "package_resources_workspace_uidx";--> statement-breakpoint
DROP INDEX "package_resources_team_uidx";--> statement-breakpoint
ALTER TABLE "package_resources" ADD COLUMN "kit" text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE INDEX "package_resources_shipped_idx" ON "package_resources" ("kind","resource_id") WHERE "workspace_id" IS NULL;--> statement-breakpoint
CREATE INDEX "package_resources_workspace_idx" ON "package_resources" ("workspace_id","installed","kind","resource_id") WHERE "team_id" IS NULL;--> statement-breakpoint
CREATE INDEX "package_resources_team_idx" ON "package_resources" ("team_id","installed","kind","resource_id") WHERE "team_id" IS NOT NULL;
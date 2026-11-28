ALTER TABLE "package_resources" ADD COLUMN "installed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "package_versions" ADD COLUMN "npm_name" text;--> statement-breakpoint
ALTER TABLE "package_versions" ADD COLUMN "npm_version" text;--> statement-breakpoint
ALTER TABLE "package_versions" ADD COLUMN "npm_integrity" text;--> statement-breakpoint
ALTER TABLE "packages" ADD COLUMN "user_id" text;--> statement-breakpoint
ALTER TABLE "packages" ADD COLUMN "source" text DEFAULT 'deploy' NOT NULL;--> statement-breakpoint
ALTER TABLE "packages" ADD COLUMN "pinned_version" text;--> statement-breakpoint
ALTER TABLE "packages" ADD COLUMN "last_checked_at" timestamp;--> statement-breakpoint
ALTER TABLE "packages" ADD COLUMN "check_queued_at" timestamp;--> statement-breakpoint
ALTER TABLE "packages" ADD COLUMN "problem" text;--> statement-breakpoint
DROP INDEX "package_resources_workspace_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "package_resources_workspace_uidx" ON "package_resources" ("workspace_id","installed","kind","resource_id") WHERE "team_id" IS NULL;--> statement-breakpoint
DROP INDEX "package_resources_team_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "package_resources_team_uidx" ON "package_resources" ("team_id","installed","kind","resource_id") WHERE "team_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX "packages_workspace_name_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "packages_workspace_name_uidx" ON "packages" ("workspace_id","name") WHERE "layer" = 'workspace';--> statement-breakpoint
CREATE UNIQUE INDEX "packages_personal_name_uidx" ON "packages" ("workspace_id","user_id","name") WHERE "layer" = 'personal';--> statement-breakpoint
CREATE INDEX "packages_check_queued_idx" ON "packages" ("check_queued_at") WHERE "check_queued_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "packages" ADD CONSTRAINT "packages_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "packages" DROP CONSTRAINT "packages_layer_check", ADD CONSTRAINT "packages_layer_check" CHECK (("layer" = 'team') = ("team_id" IS NOT NULL) AND ("layer" = 'shipped') = ("workspace_id" IS NULL) AND ("layer" = 'personal') = ("user_id" IS NOT NULL) AND ("layer" <> 'personal' OR "source" = 'npm') AND "layer" IN ('team', 'workspace', 'shipped', 'personal') AND "source" IN ('deploy', 'npm'));
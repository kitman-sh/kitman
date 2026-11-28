ALTER TABLE "loop_bundles" DROP COLUMN "shipped";--> statement-breakpoint
ALTER TABLE "package_resources" ALTER COLUMN "workspace_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "package_versions" ALTER COLUMN "deployed_for_user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "packages" ALTER COLUMN "workspace_id" DROP NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "package_resources_shipped_uidx" ON "package_resources" ("kind","resource_id") WHERE "workspace_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "packages_shipped_name_uidx" ON "packages" ("name") WHERE "workspace_id" IS NULL;--> statement-breakpoint
ALTER TABLE "packages" DROP CONSTRAINT "packages_layer_check", ADD CONSTRAINT "packages_layer_check" CHECK (("layer" = 'project') = ("project_id" IS NOT NULL) AND ("layer" = 'shipped') = ("workspace_id" IS NULL) AND "layer" IN ('project', 'workspace', 'shipped'));
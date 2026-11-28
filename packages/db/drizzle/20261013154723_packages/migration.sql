CREATE TABLE "package_bundles" (
	"digest" text PRIMARY KEY,
	"bundle" bytea NOT NULL,
	"uploaded_at" timestamp DEFAULT now() NOT NULL,
	"referenced_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "package_bundles_digest_check" CHECK ("digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE TABLE "package_resources" (
	"package_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"project_id" text,
	"kind" text NOT NULL,
	"resource_id" text NOT NULL,
	CONSTRAINT "package_resources_kind_check" CHECK ("kind" IN ('loop', 'agent'))
);
--> statement-breakpoint
CREATE TABLE "package_versions" (
	"id" text PRIMARY KEY,
	"package_id" text NOT NULL,
	"number" integer NOT NULL,
	"bundle_digest" text NOT NULL,
	"declarations_json" jsonb NOT NULL,
	"protocol_version" integer NOT NULL,
	"repository" text,
	"commit" text,
	"clean" boolean NOT NULL,
	"deployed_by_actor_type" text NOT NULL,
	"deployed_by_actor_id" text NOT NULL,
	"deployed_at" timestamp NOT NULL,
	"status" text NOT NULL,
	CONSTRAINT "package_versions_status_check" CHECK ("status" IN ('current', 'superseded'))
);
--> statement-breakpoint
CREATE TABLE "packages" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text,
	"name" text NOT NULL,
	"layer" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "packages_layer_check" CHECK (("layer" = 'project') = ("project_id" IS NOT NULL) AND "layer" IN ('project', 'workspace'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "package_resources_workspace_uidx" ON "package_resources" ("workspace_id","kind","resource_id") WHERE "project_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "package_resources_project_uidx" ON "package_resources" ("project_id","kind","resource_id") WHERE "project_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "package_resources_package_idx" ON "package_resources" ("package_id");--> statement-breakpoint
CREATE UNIQUE INDEX "package_versions_number_uidx" ON "package_versions" ("package_id","number");--> statement-breakpoint
CREATE UNIQUE INDEX "package_versions_current_uidx" ON "package_versions" ("package_id") WHERE "status" = 'current';--> statement-breakpoint
CREATE INDEX "package_versions_bundle_idx" ON "package_versions" ("bundle_digest");--> statement-breakpoint
CREATE UNIQUE INDEX "packages_workspace_name_uidx" ON "packages" ("workspace_id","name") WHERE "project_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "packages_project_name_uidx" ON "packages" ("project_id","name") WHERE "project_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "package_resources" ADD CONSTRAINT "package_resources_package_id_packages_id_fkey" FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "package_versions" ADD CONSTRAINT "package_versions_package_id_packages_id_fkey" FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "package_versions" ADD CONSTRAINT "package_versions_bundle_digest_package_bundles_digest_fkey" FOREIGN KEY ("bundle_digest") REFERENCES "package_bundles"("digest");--> statement-breakpoint
ALTER TABLE "packages" ADD CONSTRAINT "packages_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "packages" ADD CONSTRAINT "packages_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;
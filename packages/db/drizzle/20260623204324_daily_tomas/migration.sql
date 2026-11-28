CREATE TABLE "loop_bundle_artifacts" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text,
	"workflow_id" text,
	"workflow_version" integer,
	"registration_snapshot_id" text,
	"workflow_change_id" text,
	"direction" text NOT NULL,
	"source_mode" text NOT NULL,
	"bundle_sha256" text NOT NULL,
	"bundle_json" jsonb NOT NULL,
	"metadata_json" jsonb DEFAULT '{}' NOT NULL,
	"created_by_actor_type" text NOT NULL,
	"created_by_actor_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "loop_bundle_artifacts_direction_check" CHECK ("direction" IN ('export', 'import')),
	CONSTRAINT "loop_bundle_artifacts_source_mode_check" CHECK ("source_mode" IN ('direct', 'git_backed')),
	CONSTRAINT "loop_bundle_artifacts_bundle_json_source_mode_check" CHECK (jsonb_typeof("bundle_json") = 'object' AND "bundle_json" ? 'sourceMode' AND "bundle_json"->>'sourceMode' = "source_mode"),
	CONSTRAINT "loop_bundle_artifacts_workflow_version_check" CHECK (("workflow_id" IS NULL AND "workflow_version" IS NULL) OR ("workflow_id" IS NOT NULL AND "workflow_version" IS NOT NULL AND "workflow_version" > 0)),
	CONSTRAINT "loop_bundle_artifacts_registration_snapshot_scope_check" CHECK ("registration_snapshot_id" IS NULL OR ("workflow_id" IS NOT NULL AND "workflow_version" IS NOT NULL)),
	CONSTRAINT "loop_bundle_artifacts_bundle_sha256_check" CHECK ("bundle_sha256" ~ '^[a-fA-F0-9]{64}$')
);
--> statement-breakpoint
CREATE TABLE "loop_package_versions" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text,
	"workflow_id" text NOT NULL,
	"workflow_version" integer NOT NULL,
	"registration_snapshot_id" text NOT NULL,
	"step_key" text,
	"package_name" text NOT NULL,
	"package_version" text,
	"material_version" integer DEFAULT 1 NOT NULL,
	"entrypoint" text NOT NULL,
	"source_mode" text NOT NULL,
	"source_json" jsonb NOT NULL,
	"package_metadata_json" jsonb NOT NULL,
	"content_sha256" text NOT NULL,
	"content_size_bytes" integer,
	"material_ref" text,
	"exportable" boolean DEFAULT true NOT NULL,
	"metadata_json" jsonb DEFAULT '{}' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "loop_package_versions_source_mode_check" CHECK ("source_mode" IN ('direct', 'git_backed')),
	CONSTRAINT "loop_package_versions_source_json_mode_check" CHECK (jsonb_typeof("source_json") = 'object' AND "source_json" ? 'mode' AND "source_json"->>'mode' = "source_mode"),
	CONSTRAINT "loop_package_versions_workflow_version_check" CHECK ("workflow_version" > 0),
	CONSTRAINT "loop_package_versions_material_version_check" CHECK ("material_version" > 0),
	CONSTRAINT "loop_package_versions_content_sha256_check" CHECK ("content_sha256" ~ '^[a-fA-F0-9]{64}$'),
	CONSTRAINT "loop_package_versions_content_size_check" CHECK ("content_size_bytes" IS NULL OR "content_size_bytes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "loop_registration_snapshots" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text,
	"workflow_id" text NOT NULL,
	"workflow_version" integer NOT NULL,
	"source_mode" text NOT NULL,
	"source_json" jsonb NOT NULL,
	"loop_definition_json" jsonb NOT NULL,
	"definition_sha256" text NOT NULL,
	"package_metadata_json" jsonb DEFAULT '[]' NOT NULL,
	"schema_snapshot_json" jsonb DEFAULT '[]' NOT NULL,
	"runner_requirements_json" jsonb DEFAULT '{}' NOT NULL,
	"bundle_metadata_json" jsonb DEFAULT '{}' NOT NULL,
	"registered_by_actor_type" text NOT NULL,
	"registered_by_actor_id" text NOT NULL,
	"delegated_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "loop_registration_snapshots_source_mode_check" CHECK ("source_mode" IN ('direct', 'git_backed')),
	CONSTRAINT "loop_registration_snapshots_source_json_mode_check" CHECK (jsonb_typeof("source_json") = 'object' AND "source_json" ? 'mode' AND "source_json"->>'mode' = "source_mode"),
	CONSTRAINT "loop_registration_snapshots_workflow_version_check" CHECK ("workflow_version" > 0),
	CONSTRAINT "loop_registration_snapshots_definition_sha256_check" CHECK ("definition_sha256" ~ '^[a-fA-F0-9]{64}$')
);
--> statement-breakpoint
CREATE INDEX "loop_bundle_artifacts_workspace_direction_created_idx" ON "loop_bundle_artifacts" ("workspace_id","direction","created_at","id");--> statement-breakpoint
CREATE INDEX "loop_bundle_artifacts_project_direction_created_idx" ON "loop_bundle_artifacts" ("project_id","direction","created_at","id");--> statement-breakpoint
CREATE INDEX "loop_bundle_artifacts_workflow_version_idx" ON "loop_bundle_artifacts" ("workflow_id","workflow_version");--> statement-breakpoint
CREATE INDEX "loop_bundle_artifacts_registration_snapshot_idx" ON "loop_bundle_artifacts" ("registration_snapshot_id");--> statement-breakpoint
CREATE INDEX "loop_bundle_artifacts_workflow_change_idx" ON "loop_bundle_artifacts" ("workflow_change_id");--> statement-breakpoint
CREATE INDEX "loop_bundle_artifacts_bundle_sha256_idx" ON "loop_bundle_artifacts" ("bundle_sha256");--> statement-breakpoint
CREATE INDEX "loop_package_versions_snapshot_idx" ON "loop_package_versions" ("registration_snapshot_id");--> statement-breakpoint
CREATE INDEX "loop_package_versions_workflow_version_idx" ON "loop_package_versions" ("workflow_id","workflow_version");--> statement-breakpoint
CREATE INDEX "loop_package_versions_project_source_idx" ON "loop_package_versions" ("project_id","source_mode");--> statement-breakpoint
CREATE INDEX "loop_package_versions_content_sha256_idx" ON "loop_package_versions" ("content_sha256");--> statement-breakpoint
CREATE UNIQUE INDEX "loop_package_versions_snapshot_package_material_uidx" ON "loop_package_versions" ("registration_snapshot_id","package_name","material_version");--> statement-breakpoint
CREATE INDEX "loop_registration_snapshots_workspace_workflow_version_idx" ON "loop_registration_snapshots" ("workspace_id","workflow_id","workflow_version");--> statement-breakpoint
CREATE INDEX "loop_registration_snapshots_project_source_created_idx" ON "loop_registration_snapshots" ("project_id","source_mode","created_at","id");--> statement-breakpoint
CREATE INDEX "loop_registration_snapshots_source_mode_idx" ON "loop_registration_snapshots" ("source_mode");--> statement-breakpoint
CREATE INDEX "loop_registration_snapshots_definition_sha256_idx" ON "loop_registration_snapshots" ("definition_sha256");--> statement-breakpoint
CREATE INDEX "loop_registration_snapshots_registered_by_actor_idx" ON "loop_registration_snapshots" ("registered_by_actor_type","registered_by_actor_id");--> statement-breakpoint
CREATE UNIQUE INDEX "loop_registration_snapshots_workflow_version_uidx" ON "loop_registration_snapshots" ("workflow_id","workflow_version");--> statement-breakpoint
CREATE UNIQUE INDEX "loop_registration_snapshots_id_workflow_version_uidx" ON "loop_registration_snapshots" ("id","workflow_id","workflow_version");--> statement-breakpoint
CREATE UNIQUE INDEX "workflows_id_workspace_id_uidx" ON "workflows" ("id","workspace_id");--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts" ADD CONSTRAINT "loop_bundle_artifacts_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts" ADD CONSTRAINT "loop_bundle_artifacts_workflow_change_fkey" FOREIGN KEY ("workflow_change_id") REFERENCES "workflow_changes"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts" ADD CONSTRAINT "loop_bundle_artifacts_registration_workflow_version_fkey" FOREIGN KEY ("registration_snapshot_id","workflow_id","workflow_version") REFERENCES "loop_registration_snapshots"("id","workflow_id","workflow_version") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts" ADD CONSTRAINT "loop_bundle_artifacts_workflow_workspace_fkey" FOREIGN KEY ("workflow_id","workspace_id") REFERENCES "workflows"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts" ADD CONSTRAINT "loop_bundle_artifacts_workflow_project_fkey" FOREIGN KEY ("workflow_id","project_id") REFERENCES "workflows"("id","project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts" ADD CONSTRAINT "loop_bundle_artifacts_workflow_version_fkey" FOREIGN KEY ("workflow_id","workflow_version") REFERENCES "workflows"("id","version") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "loop_package_versions" ADD CONSTRAINT "loop_package_versions_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "loop_package_versions" ADD CONSTRAINT "loop_package_versions_workflow_id_workflows_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "loop_package_versions" ADD CONSTRAINT "loop_package_versions_registration_workflow_version_fkey" FOREIGN KEY ("registration_snapshot_id","workflow_id","workflow_version") REFERENCES "loop_registration_snapshots"("id","workflow_id","workflow_version") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "loop_package_versions" ADD CONSTRAINT "loop_package_versions_workflow_workspace_fkey" FOREIGN KEY ("workflow_id","workspace_id") REFERENCES "workflows"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "loop_package_versions" ADD CONSTRAINT "loop_package_versions_workflow_project_fkey" FOREIGN KEY ("workflow_id","project_id") REFERENCES "workflows"("id","project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "loop_package_versions" ADD CONSTRAINT "loop_package_versions_workflow_version_fkey" FOREIGN KEY ("workflow_id","workflow_version") REFERENCES "workflows"("id","version") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "loop_registration_snapshots" ADD CONSTRAINT "loop_registration_snapshots_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "loop_registration_snapshots" ADD CONSTRAINT "loop_registration_snapshots_workflow_id_workflows_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "loop_registration_snapshots" ADD CONSTRAINT "loop_registration_snapshots_workflow_workspace_fkey" FOREIGN KEY ("workflow_id","workspace_id") REFERENCES "workflows"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "loop_registration_snapshots" ADD CONSTRAINT "loop_registration_snapshots_workflow_project_fkey" FOREIGN KEY ("workflow_id","project_id") REFERENCES "workflows"("id","project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "loop_registration_snapshots" ADD CONSTRAINT "loop_registration_snapshots_workflow_version_fkey" FOREIGN KEY ("workflow_id","workflow_version") REFERENCES "workflows"("id","version") ON DELETE CASCADE;
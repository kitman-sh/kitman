CREATE TABLE "deploy_bindings" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"repo_binding_id" text NOT NULL,
	"branch" text NOT NULL,
	"package_name" text NOT NULL,
	"layer" text NOT NULL,
	"project_id" text,
	"created_by_user_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "deploy_bindings_binding_unique" UNIQUE NULLS NOT DISTINCT("repo_binding_id","branch","package_name","layer","project_id"),
	CONSTRAINT "deploy_bindings_layer_check" CHECK (("layer" = 'project') = ("project_id" IS NOT NULL) AND "layer" IN ('project', 'workspace'))
);
--> statement-breakpoint
ALTER TABLE "package_versions" ADD COLUMN "deploy_binding_id" text;--> statement-breakpoint
CREATE INDEX "deploy_bindings_workspace_package_idx" ON "deploy_bindings" ("workspace_id","package_name");--> statement-breakpoint
ALTER TABLE "deploy_bindings" ADD CONSTRAINT "deploy_bindings_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "deploy_bindings" ADD CONSTRAINT "deploy_bindings_repo_binding_id_repo_bindings_id_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "deploy_bindings" ADD CONSTRAINT "deploy_bindings_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;
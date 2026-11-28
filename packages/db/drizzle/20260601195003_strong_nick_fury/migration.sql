CREATE TABLE "repo_bindings" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"provider" text NOT NULL,
	"host" text NOT NULL,
	"owner" text NOT NULL,
	"name" text NOT NULL,
	"repository_url" text,
	"default_target_branch" text NOT NULL,
	"expected_branch" text,
	"expected_commit_sha" text,
	"credential_refs_json" jsonb DEFAULT '[]' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "repo_bindings_workspace_id_idx" ON "repo_bindings" ("workspace_id");--> statement-breakpoint
CREATE INDEX "repo_bindings_project_id_idx" ON "repo_bindings" ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "repo_bindings_project_provider_host_owner_name_uidx" ON "repo_bindings" ("project_id","provider","host","owner","name");--> statement-breakpoint
ALTER TABLE "repo_bindings" ADD CONSTRAINT "repo_bindings_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;
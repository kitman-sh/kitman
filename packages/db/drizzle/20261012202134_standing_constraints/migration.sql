CREATE TABLE "standing_constraints" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"repo_binding_id" text NOT NULL,
	"text" text NOT NULL,
	"added_by_user_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "standing_constraints_text_check" CHECK (char_length("text") BETWEEN 1 AND 1000)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "standing_constraints_repo_text_uidx" ON "standing_constraints" ("repo_binding_id","text");--> statement-breakpoint
ALTER TABLE "standing_constraints" ADD CONSTRAINT "standing_constraints_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "standing_constraints" ADD CONSTRAINT "standing_constraints_repo_binding_id_repo_bindings_id_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE CASCADE;
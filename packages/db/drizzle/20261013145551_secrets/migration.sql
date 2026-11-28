CREATE TABLE "secrets" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text,
	"name" text NOT NULL,
	"ciphertext" text NOT NULL,
	"wrapped_key" text NOT NULL,
	"key_id" text NOT NULL,
	"set_by_actor_type" text NOT NULL,
	"set_by_actor_id" text NOT NULL,
	"set_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "secrets_workspace_name_uidx" ON "secrets" ("workspace_id","name") WHERE "project_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "secrets_project_name_uidx" ON "secrets" ("project_id","name") WHERE "project_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "secrets" ADD CONSTRAINT "secrets_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "secrets" ADD CONSTRAINT "secrets_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;
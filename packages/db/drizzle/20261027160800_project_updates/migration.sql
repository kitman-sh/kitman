CREATE TABLE "project_updates" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"author_id" text NOT NULL,
	"health" text NOT NULL,
	"note" text NOT NULL,
	"posted_at" timestamp NOT NULL,
	CONSTRAINT "project_updates_health_check" CHECK ("health" IN ('on_track', 'at_risk', 'off_track')),
	CONSTRAINT "project_updates_note_check" CHECK (char_length("note") BETWEEN 1 AND 10000)
);
--> statement-breakpoint
CREATE INDEX "project_updates_project_posted_idx" ON "project_updates" ("project_id","posted_at");--> statement-breakpoint
CREATE INDEX "project_updates_workspace_idx" ON "project_updates" ("workspace_id");--> statement-breakpoint
ALTER TABLE "project_updates" ADD CONSTRAINT "project_updates_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_updates" ADD CONSTRAINT "project_updates_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_updates" ADD CONSTRAINT "project_updates_author_id_users_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE CASCADE;
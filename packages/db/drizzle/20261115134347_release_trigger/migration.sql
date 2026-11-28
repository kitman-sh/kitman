CREATE TABLE "workspace_release_settings" (
	"workspace_id" text PRIMARY KEY,
	"release_trigger" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_release_settings_release_trigger_check" CHECK ("release_trigger" IN ('merge', 'milestone', 'project'))
);--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "release_trigger" text;--> statement-breakpoint
ALTER TABLE "team_delivery_settings" ADD COLUMN "release_trigger" text;--> statement-breakpoint
ALTER TABLE "workspace_release_settings" ADD CONSTRAINT "workspace_release_settings_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_release_trigger_check" CHECK ("release_trigger" IN ('merge', 'milestone', 'project'));--> statement-breakpoint
ALTER TABLE "team_delivery_settings" ADD CONSTRAINT "team_delivery_settings_release_trigger_check" CHECK ("release_trigger" IN ('merge', 'milestone', 'project'));
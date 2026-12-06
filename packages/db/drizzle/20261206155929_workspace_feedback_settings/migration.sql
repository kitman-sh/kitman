CREATE TABLE "workspace_feedback_settings" (
	"workspace_id" text PRIMARY KEY,
	"agent_feedback_bugs" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_feedback_settings_agent_feedback_bugs_check" CHECK ("agent_feedback_bugs" IN ('on', 'off'))
);
--> statement-breakpoint
ALTER TABLE "workspace_feedback_settings" ADD CONSTRAINT "workspace_feedback_settings_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;
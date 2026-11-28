CREATE TABLE "triage_rules" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"team_id" text NOT NULL,
	"position" integer NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"match" text NOT NULL,
	"conditions_json" jsonb NOT NULL,
	"actions_json" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "triage_rules_name_check" CHECK (char_length("name") BETWEEN 1 AND 80),
	CONSTRAINT "triage_rules_match_check" CHECK ("match" IN ('all', 'any'))
);
--> statement-breakpoint
CREATE INDEX "triage_rules_team_idx" ON "triage_rules" ("team_id","position");--> statement-breakpoint
ALTER TABLE "triage_rules" ADD CONSTRAINT "triage_rules_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "triage_rules" ADD CONSTRAINT "triage_rules_team_id_task_teams_team_id_fkey" FOREIGN KEY ("team_id") REFERENCES "task_teams"("team_id") ON DELETE CASCADE;
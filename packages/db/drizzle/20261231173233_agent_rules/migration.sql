CREATE TABLE "agent_rule_revisions" (
	"id" text PRIMARY KEY,
	"rule_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"revision" integer NOT NULL,
	"action" text NOT NULL,
	"match_json" jsonb NOT NULL,
	"set_json" jsonb NOT NULL,
	"position" integer NOT NULL,
	"restored_from_revision" integer,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_rule_revisions_rule_revision_unique" UNIQUE("rule_id","revision"),
	CONSTRAINT "agent_rule_revisions_revision_check" CHECK ("revision" >= 1),
	CONSTRAINT "agent_rule_revisions_position_check" CHECK ("position" >= 0),
	CONSTRAINT "agent_rule_revisions_action_check" CHECK ("action" IN ('created', 'updated', 'reordered', 'deleted', 'restored'))
);
--> statement-breakpoint
CREATE TABLE "agent_rules" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"match_json" jsonb NOT NULL,
	"set_json" jsonb NOT NULL,
	"position" integer NOT NULL,
	"revision" integer NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "agent_rules_position_check" CHECK ("position" >= 0),
	CONSTRAINT "agent_rules_revision_check" CHECK ("revision" >= 1)
);
--> statement-breakpoint
CREATE INDEX "agent_rule_revisions_owner_rule_idx" ON "agent_rule_revisions" ("workspace_id","team_id","rule_id","revision");--> statement-breakpoint
CREATE INDEX "agent_rules_workspace_team_position_idx" ON "agent_rules" ("workspace_id","team_id","position");--> statement-breakpoint
ALTER TABLE "agent_rule_revisions" ADD CONSTRAINT "agent_rule_revisions_rule_id_agent_rules_id_fkey" FOREIGN KEY ("rule_id") REFERENCES "agent_rules"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_rule_revisions" ADD CONSTRAINT "agent_rule_revisions_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_rule_revisions" ADD CONSTRAINT "agent_rule_revisions_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_rule_revisions" ADD CONSTRAINT "agent_rule_revisions_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_rules" ADD CONSTRAINT "agent_rules_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_rules" ADD CONSTRAINT "agent_rules_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_rules" ADD CONSTRAINT "agent_rules_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;
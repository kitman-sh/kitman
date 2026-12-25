CREATE TABLE "policy_blocks" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"run_id" text,
	"policy" text NOT NULL,
	"blocked_by_actor_type" text NOT NULL,
	"blocked_by_actor_id" text NOT NULL,
	"blocked_at" timestamp NOT NULL,
	CONSTRAINT "policy_blocks_policy_check" CHECK ("policy" IN ('webSearch')),
	CONSTRAINT "policy_blocks_level_check" CHECK ("team_id" IS NULL OR "run_id" IS NULL)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "policy_blocks_workspace_uidx" ON "policy_blocks" ("workspace_id","policy") WHERE "team_id" IS NULL AND "run_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "policy_blocks_team_uidx" ON "policy_blocks" ("team_id","policy");--> statement-breakpoint
CREATE UNIQUE INDEX "policy_blocks_run_uidx" ON "policy_blocks" ("run_id","policy");--> statement-breakpoint
CREATE INDEX "policy_blocks_workspace_idx" ON "policy_blocks" ("workspace_id");--> statement-breakpoint
ALTER TABLE "policy_blocks" ADD CONSTRAINT "policy_blocks_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "policy_blocks" ADD CONSTRAINT "policy_blocks_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "policy_blocks" ADD CONSTRAINT "policy_blocks_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;
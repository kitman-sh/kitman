CREATE TABLE "experiment_replay_skips" (
	"id" text PRIMARY KEY,
	"experiment_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"run_id" text NOT NULL,
	"source_step_attempt_id" text NOT NULL,
	"arm" text,
	"stage" text NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "experiment_replay_skips_stage_check" CHECK ("stage" IN ('sample', 'enqueue')),
	CONSTRAINT "experiment_replay_skips_reason_check" CHECK ("reason" IN ('no_record', 'no_output', 'no_launch', 'no_pinned_head', 'kit_version_gone', 'not_readable', 'repo_gone', 'commit_gone'))
);
--> statement-breakpoint
ALTER TABLE "experiment_revisions" ADD COLUMN "sample_json" jsonb;--> statement-breakpoint
ALTER TABLE "experiments" ADD COLUMN "sample_json" jsonb;--> statement-breakpoint
CREATE INDEX "experiment_replay_skips_experiment_reason_idx" ON "experiment_replay_skips" ("experiment_id","reason");--> statement-breakpoint
CREATE INDEX "experiment_replay_skips_workspace_run_idx" ON "experiment_replay_skips" ("workspace_id","run_id");--> statement-breakpoint
CREATE UNIQUE INDEX "experiment_replay_skips_sample_uidx" ON "experiment_replay_skips" ("experiment_id","source_step_attempt_id") WHERE "arm" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "experiment_replay_skips_arm_uidx" ON "experiment_replay_skips" ("experiment_id","source_step_attempt_id","arm") WHERE "arm" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "experiment_replay_skips" ADD CONSTRAINT "experiment_replay_skips_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_replay_skips" ADD CONSTRAINT "experiment_replay_skips_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_replay_skips" ADD CONSTRAINT "experiment_replay_skips_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_replay_skips" ADD CONSTRAINT "experiment_replay_skips_EIpXE3emaaJn_fkey" FOREIGN KEY ("source_step_attempt_id") REFERENCES "step_attempts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_replay_skips" ADD CONSTRAINT "experiment_replay_skips_experiment_workspace_fkey" FOREIGN KEY ("experiment_id","workspace_id") REFERENCES "experiments"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_replay_skips" ADD CONSTRAINT "experiment_replay_skips_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;
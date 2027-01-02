CREATE TABLE "experiment_pair_elements" (
	"id" text PRIMARY KEY,
	"experiment_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"run_id" text NOT NULL,
	"live_step_attempt_id" text NOT NULL,
	"pair_element_id" text NOT NULL,
	"design" text NOT NULL,
	"pinned_commit_sha" text,
	"status" text DEFAULT 'open' NOT NULL,
	"skip_reason" text,
	"live_arm_unavailable" boolean DEFAULT false NOT NULL,
	"live_has_output" boolean DEFAULT false NOT NULL,
	"expected_arms_json" jsonb DEFAULT '[]' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "experiment_pair_elements_experiment_pair_unique" UNIQUE("experiment_id","pair_element_id"),
	CONSTRAINT "experiment_pair_elements_design_check" CHECK ("design" IN ('paired', 'shadow')),
	CONSTRAINT "experiment_pair_elements_status_check" CHECK ("status" IN ('open', 'complete', 'incomplete', 'arm_unavailable', 'skipped')),
	CONSTRAINT "experiment_pair_elements_skip_reason_check" CHECK ("skip_reason" IS NULL OR "skip_reason" IN ('arm_unavailable', 'no_launch', 'no_pinned_head', 'kit_version_gone', 'not_readable', 'repo_gone', 'commit_gone')),
	CONSTRAINT "experiment_pair_elements_expected_arms_array_check" CHECK (jsonb_typeof("expected_arms_json") = 'array')
);
--> statement-breakpoint
CREATE INDEX "experiment_pair_elements_experiment_status_idx" ON "experiment_pair_elements" ("experiment_id","status");--> statement-breakpoint
CREATE INDEX "experiment_pair_elements_workspace_run_idx" ON "experiment_pair_elements" ("workspace_id","run_id");--> statement-breakpoint
CREATE INDEX "experiment_pair_elements_live_attempt_idx" ON "experiment_pair_elements" ("live_step_attempt_id");--> statement-breakpoint
ALTER TABLE "experiment_pair_elements" ADD CONSTRAINT "experiment_pair_elements_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_pair_elements" ADD CONSTRAINT "experiment_pair_elements_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_pair_elements" ADD CONSTRAINT "experiment_pair_elements_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_pair_elements" ADD CONSTRAINT "experiment_pair_elements_C4EKfQGDves2_fkey" FOREIGN KEY ("live_step_attempt_id") REFERENCES "step_attempts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_pair_elements" ADD CONSTRAINT "experiment_pair_elements_experiment_workspace_fkey" FOREIGN KEY ("experiment_id","workspace_id") REFERENCES "experiments"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_pair_elements" ADD CONSTRAINT "experiment_pair_elements_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;
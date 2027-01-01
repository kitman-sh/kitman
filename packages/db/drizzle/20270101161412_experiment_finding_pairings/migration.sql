CREATE TABLE "experiment_finding_pairings" (
	"id" text PRIMARY KEY,
	"experiment_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"side_attempt_id" text NOT NULL CONSTRAINT "experiment_finding_pairings_side_attempt_unique" UNIQUE,
	"reference_run_id" text NOT NULL,
	"root_run_id" text NOT NULL,
	"pair_element_id" text NOT NULL,
	"arm" text NOT NULL,
	"seat" text,
	"round" integer,
	"reference_count" integer NOT NULL,
	"found_count" integer NOT NULL,
	"unmatched_count" integer NOT NULL,
	"references_json" jsonb NOT NULL,
	"unmatched_json" jsonb NOT NULL,
	"paired_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "experiment_finding_pairings_experiment_pair_arm_unique" UNIQUE("experiment_id","pair_element_id","arm"),
	CONSTRAINT "experiment_finding_pairings_reference_count_check" CHECK ("reference_count" >= 0),
	CONSTRAINT "experiment_finding_pairings_found_count_check" CHECK ("found_count" >= 0 AND "found_count" <= "reference_count"),
	CONSTRAINT "experiment_finding_pairings_unmatched_count_check" CHECK ("unmatched_count" >= 0),
	CONSTRAINT "experiment_finding_pairings_round_check" CHECK ("round" IS NULL OR "round" >= 1),
	CONSTRAINT "experiment_finding_pairings_references_array_check" CHECK (jsonb_typeof("references_json") = 'array'),
	CONSTRAINT "experiment_finding_pairings_unmatched_array_check" CHECK (jsonb_typeof("unmatched_json") = 'array')
);--> statement-breakpoint
CREATE INDEX "experiment_finding_pairings_experiment_root_arm_idx" ON "experiment_finding_pairings" ("experiment_id","root_run_id","arm");--> statement-breakpoint
CREATE INDEX "experiment_finding_pairings_workspace_reference_run_idx" ON "experiment_finding_pairings" ("workspace_id","reference_run_id");--> statement-breakpoint
ALTER TABLE "experiment_finding_pairings" ADD CONSTRAINT "experiment_finding_pairings_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_finding_pairings" ADD CONSTRAINT "experiment_finding_pairings_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_finding_pairings" ADD CONSTRAINT "experiment_finding_pairings_CKG3uXG3nxm0_fkey" FOREIGN KEY ("side_attempt_id") REFERENCES "experiment_side_attempts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_finding_pairings" ADD CONSTRAINT "experiment_finding_pairings_reference_run_id_runs_id_fkey" FOREIGN KEY ("reference_run_id") REFERENCES "runs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_finding_pairings" ADD CONSTRAINT "experiment_finding_pairings_root_run_id_runs_id_fkey" FOREIGN KEY ("root_run_id") REFERENCES "runs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_finding_pairings" ADD CONSTRAINT "experiment_finding_pairings_experiment_workspace_fkey" FOREIGN KEY ("experiment_id","workspace_id") REFERENCES "experiments"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_finding_pairings" ADD CONSTRAINT "experiment_finding_pairings_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;
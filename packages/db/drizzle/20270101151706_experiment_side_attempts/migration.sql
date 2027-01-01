CREATE TABLE "experiment_side_attempts" (
	"id" text PRIMARY KEY,
	"experiment_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"run_id" text NOT NULL,
	"step_attempt_id" text NOT NULL CONSTRAINT "experiment_side_attempts_step_attempt_unique" UNIQUE,
	"arm" text NOT NULL,
	"pair_element_id" text NOT NULL,
	"pinned_commit_sha" text NOT NULL,
	"checkout" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempt_number" integer DEFAULT 1 NOT NULL,
	"yielded_from_attempt_id" text,
	"failure_summary" text,
	"output_json" jsonb,
	"tokens_reported" boolean,
	"input_tokens" bigint,
	"output_tokens" bigint,
	"cached_tokens" bigint,
	"overhead" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "experiment_side_attempts_checkout_check" CHECK ("checkout" IN ('read', 'write')),
	CONSTRAINT "experiment_side_attempts_status_check" CHECK ("status" IN ('queued', 'running', 'completed', 'failed', 'canceled', 'yielded')),
	CONSTRAINT "experiment_side_attempts_attempt_number_check" CHECK ("attempt_number" >= 1),
	CONSTRAINT "experiment_side_attempts_tokens_check" CHECK (("tokens_reported" IS TRUE) = ("input_tokens" IS NOT NULL AND "output_tokens" IS NOT NULL AND "cached_tokens" IS NOT NULL)),
	CONSTRAINT "experiment_side_attempts_yielded_overhead_check" CHECK ("status" <> 'yielded' OR "overhead" IS TRUE)
);
--> statement-breakpoint
CREATE INDEX "experiment_side_attempts_experiment_status_idx" ON "experiment_side_attempts" ("experiment_id","status");--> statement-breakpoint
CREATE INDEX "experiment_side_attempts_experiment_pair_idx" ON "experiment_side_attempts" ("experiment_id","pair_element_id","attempt_number");--> statement-breakpoint
CREATE INDEX "experiment_side_attempts_workspace_run_idx" ON "experiment_side_attempts" ("workspace_id","run_id");--> statement-breakpoint
ALTER TABLE "experiment_side_attempts" ADD CONSTRAINT "experiment_side_attempts_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_side_attempts" ADD CONSTRAINT "experiment_side_attempts_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_side_attempts" ADD CONSTRAINT "experiment_side_attempts_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_side_attempts" ADD CONSTRAINT "experiment_side_attempts_step_attempt_id_step_attempts_id_fkey" FOREIGN KEY ("step_attempt_id") REFERENCES "step_attempts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_side_attempts" ADD CONSTRAINT "experiment_side_attempts_urITtxcF9aEx_fkey" FOREIGN KEY ("yielded_from_attempt_id") REFERENCES "experiment_side_attempts"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "experiment_side_attempts" ADD CONSTRAINT "experiment_side_attempts_experiment_workspace_fkey" FOREIGN KEY ("experiment_id","workspace_id") REFERENCES "experiments"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_side_attempts" ADD CONSTRAINT "experiment_side_attempts_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;
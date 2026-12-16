CREATE TABLE "runner_losses" (
	"id" text PRIMARY KEY,
	"runner_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"run_id" text NOT NULL,
	"deferred_name" text NOT NULL,
	"work_unit_id" text NOT NULL,
	"lost_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE INDEX "runner_losses_runner_idx" ON "runner_losses" ("runner_id","lost_at");--> statement-breakpoint
CREATE INDEX "runner_losses_step_idx" ON "runner_losses" ("run_id","deferred_name");--> statement-breakpoint
ALTER TABLE "runner_losses" ADD CONSTRAINT "runner_losses_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runner_losses" ADD CONSTRAINT "runner_losses_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;
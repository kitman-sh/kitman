CREATE TABLE "runner_environments" (
	"runner_id" text,
	"environment" text,
	"run_id" text NOT NULL,
	"work_unit_id" text NOT NULL,
	"backend" text NOT NULL,
	"loss" text,
	"reported_at" timestamp NOT NULL,
	CONSTRAINT "runner_environments_pkey" PRIMARY KEY("runner_id","environment")
);
--> statement-breakpoint
CREATE INDEX "runner_environments_runner_run_idx" ON "runner_environments" ("runner_id","run_id");--> statement-breakpoint
CREATE INDEX "runner_environments_run_idx" ON "runner_environments" ("run_id");--> statement-breakpoint
ALTER TABLE "runner_environments" ADD CONSTRAINT "runner_environments_runner_id_runners_id_fkey" FOREIGN KEY ("runner_id") REFERENCES "runners"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runner_environments" ADD CONSTRAINT "runner_environments_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;
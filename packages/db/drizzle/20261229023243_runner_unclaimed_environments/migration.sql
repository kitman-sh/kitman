CREATE TABLE "runner_unclaimed_environments" (
	"runner_id" text,
	"id" text,
	"kind" text NOT NULL,
	"repo_binding_id" text NOT NULL,
	"work_unit_id" text,
	"environment" text,
	"wanted_at" timestamp,
	"started_at" timestamp,
	"ended_at" timestamp,
	CONSTRAINT "runner_unclaimed_environments_pkey" PRIMARY KEY("runner_id","id")
);
--> statement-breakpoint
CREATE INDEX "runner_unclaimed_environments_repo_binding_idx" ON "runner_unclaimed_environments" ("repo_binding_id");--> statement-breakpoint
ALTER TABLE "runner_unclaimed_environments" ADD CONSTRAINT "runner_unclaimed_environments_runner_id_runners_id_fkey" FOREIGN KEY ("runner_id") REFERENCES "runners"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runner_unclaimed_environments" ADD CONSTRAINT "runner_unclaimed_environments_0w5167zNcnJf_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE CASCADE;
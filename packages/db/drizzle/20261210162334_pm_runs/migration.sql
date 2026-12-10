CREATE TABLE "pm_runs" (
	"run_id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"vision_id" text,
	"mission_id" text,
	"started_by" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "pm_runs_start_unique" UNIQUE NULLS NOT DISTINCT("workspace_id","started_by","idempotency_key","vision_id","mission_id")
);--> statement-breakpoint
CREATE INDEX "missions_pm_run_idx" ON "missions" ("pm_run_id") WHERE "pm_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "missions_pm_child_run_idx" ON "missions" ("pm_child_run_id") WHERE "pm_child_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "pm_runs_vision_idx" ON "pm_runs" ("vision_id");--> statement-breakpoint
CREATE INDEX "pm_runs_mission_idx" ON "pm_runs" ("mission_id");--> statement-breakpoint
CREATE INDEX "visions_pm_run_idx" ON "visions" ("pm_run_id") WHERE "pm_run_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "pm_runs" ADD CONSTRAINT "pm_runs_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "pm_runs" ADD CONSTRAINT "pm_runs_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "pm_runs" ADD CONSTRAINT "pm_runs_vision_id_visions_id_fkey" FOREIGN KEY ("vision_id") REFERENCES "visions"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "pm_runs" ADD CONSTRAINT "pm_runs_mission_id_missions_id_fkey" FOREIGN KEY ("mission_id") REFERENCES "missions"("id") ON DELETE SET NULL;
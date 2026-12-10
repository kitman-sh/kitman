ALTER TABLE "missions" ADD COLUMN "pm_run_id" text;--> statement-breakpoint
ALTER TABLE "missions" ADD COLUMN "pm_child_run_id" text;--> statement-breakpoint
ALTER TABLE "visions" ADD COLUMN "pm_run_id" text;--> statement-breakpoint
ALTER TABLE "missions" ADD CONSTRAINT "missions_pm_run_id_runs_id_fkey" FOREIGN KEY ("pm_run_id") REFERENCES "runs"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "missions" ADD CONSTRAINT "missions_pm_child_run_id_runs_id_fkey" FOREIGN KEY ("pm_child_run_id") REFERENCES "runs"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "visions" ADD CONSTRAINT "visions_pm_run_id_runs_id_fkey" FOREIGN KEY ("pm_run_id") REFERENCES "runs"("id") ON DELETE SET NULL;
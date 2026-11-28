ALTER TABLE "project_updates" ADD COLUMN "drafted_at" timestamp;--> statement-breakpoint
ALTER TABLE "project_updates" ADD COLUMN "drafted_by_run_id" text;--> statement-breakpoint
ALTER TABLE "project_updates" ADD COLUMN "written_from_json" jsonb;--> statement-breakpoint
ALTER TABLE "project_updates" ALTER COLUMN "posted_at" DROP NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "project_updates_drafted_by_run_uidx" ON "project_updates" ("drafted_by_run_id");--> statement-breakpoint
ALTER TABLE "project_updates" ADD CONSTRAINT "project_updates_drafted_by_run_id_runs_id_fkey" FOREIGN KEY ("drafted_by_run_id") REFERENCES "runs"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "project_updates" ADD CONSTRAINT "project_updates_posted_or_drafted_check" CHECK ("posted_at" IS NOT NULL OR "drafted_at" IS NOT NULL);
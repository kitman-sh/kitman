ALTER TABLE "drift_reports" ADD COLUMN "workspace_id" text;--> statement-breakpoint
UPDATE "drift_reports" SET "workspace_id" = "runs"."workspace_id" FROM "runs" WHERE "runs"."id" = "drift_reports"."run_id";--> statement-breakpoint
ALTER TABLE "drift_reports" ALTER COLUMN "workspace_id" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "drift_reports_workspace_status_idx" ON "drift_reports" ("workspace_id","status");

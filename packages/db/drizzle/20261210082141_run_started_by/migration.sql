ALTER TABLE "runs" ADD COLUMN "started_by_run_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "start_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX "runs_workspace_start_key_uidx" ON "runs" ("workspace_id","start_key") WHERE "start_key" IS NOT NULL;
ALTER TABLE "runner_harness_holds" ADD COLUMN "quota_resets_at" timestamp;--> statement-breakpoint
ALTER TABLE "work_units" ADD COLUMN "wake_at" timestamp;--> statement-breakpoint
CREATE INDEX "work_units_wake_idx" ON "work_units" ("wake_at") WHERE "status" = 'active' AND "wake_at" IS NOT NULL;
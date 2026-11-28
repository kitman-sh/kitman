ALTER TABLE "tasks" ADD COLUMN "triage_reason" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "snoozed_until" timestamp;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "snoozed_by" text;--> statement-breakpoint
CREATE INDEX "tasks_triage_idx" ON "tasks" ("team_id","created_at") WHERE "state_category" = 'triage';--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_triage_reason_check" CHECK ("triage_reason" IN ('non_member', 'event', 'unattended_run', 'from_triage'));
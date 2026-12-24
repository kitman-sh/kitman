ALTER TABLE "questions" ADD COLUMN "pm_turn" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "pm_turn_run_id" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "answered_by_run_id" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "handed_on_by_run_id" text;--> statement-breakpoint
CREATE INDEX "questions_open_pm_turn_idx" ON "questions" ("pm_turn_run_id") WHERE "pm_turn" = 'open';
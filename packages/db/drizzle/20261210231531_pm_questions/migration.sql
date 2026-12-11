ALTER TABLE "questions" ADD COLUMN "settles_as_event" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "pm_kind" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "pm_recommendation" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "pm_reason" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "asked_by_run_id" text;
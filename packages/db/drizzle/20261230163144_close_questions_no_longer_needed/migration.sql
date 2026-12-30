ALTER TABLE "questions" ADD COLUMN "closed_because" text;--> statement-breakpoint
ALTER TABLE "questions" DROP CONSTRAINT "questions_status_check";--> statement-breakpoint
UPDATE "questions" SET "status" = 'no_longer_needed', "closed_because" = 'run_ended' WHERE "status" = 'cancelled';--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_closed_because_check" CHECK (("status" = 'no_longer_needed' AND "closed_because" IS NOT NULL AND "closed_because" IN ('run_ended', 'run_replaced', 'withdrawn')) OR ("status" <> 'no_longer_needed' AND "closed_because" IS NULL));--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_status_check" CHECK ("status" IN ('open', 'answered', 'resume_requested', 'resumed', 'resume_failed', 'expired', 'no_longer_needed'));
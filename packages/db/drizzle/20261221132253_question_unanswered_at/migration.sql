ALTER TABLE "questions" ADD COLUMN "unanswered_at" timestamp;--> statement-breakpoint
CREATE INDEX "questions_open_unanswered_at_idx" ON "questions" ("unanswered_at") WHERE "status" = 'open';
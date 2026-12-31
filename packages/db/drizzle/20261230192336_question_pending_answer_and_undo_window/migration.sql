ALTER TABLE "questions" ADD COLUMN "pending_answer_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "pending_answer_settles_at" timestamp;--> statement-breakpoint
ALTER TABLE "user_agent_preferences" ADD COLUMN "undo_window_seconds" integer DEFAULT 5 NOT NULL;--> statement-breakpoint
CREATE INDEX "questions_open_pending_settles_at_idx" ON "questions" ("pending_answer_settles_at") WHERE "status" = 'open' AND "pending_answer_settles_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "user_agent_preferences" ADD CONSTRAINT "user_agent_preferences_undo_window_check" CHECK ("undo_window_seconds" >= 0 AND "undo_window_seconds" <= 300);
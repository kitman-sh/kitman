ALTER TABLE "questions" ADD COLUMN "default_value" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "default_at" timestamp;--> statement-breakpoint
CREATE INDEX "questions_open_default_at_idx" ON "questions" ("default_at") WHERE "status" = 'open';
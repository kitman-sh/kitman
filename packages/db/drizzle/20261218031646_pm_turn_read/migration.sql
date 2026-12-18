ALTER TABLE "questions" ADD COLUMN "pm_turn_read_at" timestamp;--> statement-breakpoint
UPDATE "questions" SET "pm_turn_read_at" = "created_at" WHERE "pm_turn" = 'open' AND "status" = 'open';

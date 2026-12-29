ALTER TABLE "questions" ADD COLUMN "refused_push" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "held_verification_id" text;--> statement-breakpoint
ALTER TABLE "run_verifications" ADD COLUMN "held_work_json" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "questions_open_held_verification_uidx" ON "questions" ("held_verification_id") WHERE "status" = 'open' AND "held_verification_id" IS NOT NULL;
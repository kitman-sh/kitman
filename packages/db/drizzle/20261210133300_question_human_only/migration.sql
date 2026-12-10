CREATE TABLE "step_attempt_refusals" (
	"step_attempt_id" text,
	"operation" text,
	"refused_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "step_attempt_refusals_pkey" PRIMARY KEY("step_attempt_id","operation")
);--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "human_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "refused_operation" text;--> statement-breakpoint
ALTER TABLE "step_attempt_refusals" ADD CONSTRAINT "step_attempt_refusals_step_attempt_id_step_attempts_id_fkey" FOREIGN KEY ("step_attempt_id") REFERENCES "step_attempts"("id") ON DELETE CASCADE;--> statement-breakpoint
UPDATE "questions" SET "human_only" = true WHERE "split_json" IS NOT NULL OR "suggested_verification_json" IS NOT NULL;
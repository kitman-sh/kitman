ALTER TABLE "step_attempts" ADD COLUMN "tokens_reported" boolean;--> statement-breakpoint
ALTER TABLE "step_attempts" ADD COLUMN "input_tokens" bigint;--> statement-breakpoint
ALTER TABLE "step_attempts" ADD COLUMN "output_tokens" bigint;--> statement-breakpoint
ALTER TABLE "step_attempts" ADD COLUMN "cached_tokens" bigint;--> statement-breakpoint
ALTER TABLE "step_attempts" ADD COLUMN "tokens_lease" text;--> statement-breakpoint
ALTER TABLE "step_attempts" ADD CONSTRAINT "step_attempts_tokens_check" CHECK (("tokens_reported" IS TRUE) = ("input_tokens" IS NOT NULL AND "output_tokens" IS NOT NULL AND "cached_tokens" IS NOT NULL));
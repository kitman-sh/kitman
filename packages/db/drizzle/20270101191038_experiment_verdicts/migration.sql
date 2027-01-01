ALTER TABLE "experiments" ADD COLUMN "aa_floor" double precision;--> statement-breakpoint
ALTER TABLE "experiments" ADD COLUMN "aa_experiment_id" text;--> statement-breakpoint
ALTER TABLE "experiments" ADD COLUMN "aa_error_rate" double precision;--> statement-breakpoint
ALTER TABLE "experiments" ADD COLUMN "concluded_reason" text;--> statement-breakpoint
ALTER TABLE "experiments" ADD COLUMN "sample_drawn_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "experiments" ADD CONSTRAINT "experiments_aa_floor_check" CHECK ("aa_floor" IS NULL OR ("aa_floor" >= 0 AND "aa_floor" <= 1));--> statement-breakpoint
ALTER TABLE "experiments" ADD CONSTRAINT "experiments_aa_error_rate_check" CHECK ("aa_error_rate" IS NULL OR ("aa_error_rate" > 0 AND "aa_error_rate" < 1));--> statement-breakpoint
ALTER TABLE "experiments" ADD CONSTRAINT "experiments_concluded_reason_check" CHECK ("concluded_reason" IS NULL OR "concluded_reason" IN ('all_decided', 'sample_exhausted'));
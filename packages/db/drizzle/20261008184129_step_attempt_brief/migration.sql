ALTER TABLE "step_attempts" ADD COLUMN "brief_json" jsonb;--> statement-breakpoint
ALTER TABLE "step_attempts" ADD COLUMN "output_rejections" integer DEFAULT 0 NOT NULL;

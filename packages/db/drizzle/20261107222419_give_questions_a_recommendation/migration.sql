ALTER TABLE "questions" ADD COLUMN "option_descriptions_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "recommended" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "recommendation_reason" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "information_only" boolean DEFAULT false NOT NULL;
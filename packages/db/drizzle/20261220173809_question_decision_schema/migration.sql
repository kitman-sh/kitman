ALTER TABLE "questions" ADD COLUMN "contract" text DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "decision_options_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "decision_recommendation_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "decision_blocks_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "decision_kind" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "auto_option" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "unattended_auto_option" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "unanswered_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "holds_task_ids" text[];--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "drafts_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "reply_agent" text;--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_contract_check" CHECK (("contract" = 'legacy' AND "decision_options_json" IS NULL AND "decision_recommendation_json" IS NULL AND "decision_blocks_json" IS NULL AND "decision_kind" IS NULL AND "auto_option" IS NULL AND "unattended_auto_option" IS NULL AND "unanswered_json" IS NULL AND "holds_task_ids" IS NULL AND "drafts_json" IS NULL AND "reply_agent" IS NULL) OR ("contract" = 'decision' AND "decision_recommendation_json" IS NOT NULL AND "options" IS NULL AND "option_descriptions_json" IS NULL AND "recommended" IS NULL AND "recommendation_reason" IS NULL AND NOT "information_only" AND NOT "free_text" AND "default_value" IS NULL AND "default_at" IS NULL));
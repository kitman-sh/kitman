CREATE TABLE "question_messages" (
	"id" text PRIMARY KEY,
	"question_id" text NOT NULL,
	"sequence" integer NOT NULL,
	"user_id" text,
	"run_id" text,
	"step_key" text,
	"words" text NOT NULL,
	"drafted_option_id" text,
	"idempotency_key" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "question_messages_sequence_check" CHECK ("sequence" > 0),
	CONSTRAINT "question_messages_author_check" CHECK (("user_id" IS NOT NULL AND "run_id" IS NULL AND "step_key" IS NULL AND "drafted_option_id" IS NULL) OR ("user_id" IS NULL AND "run_id" IS NOT NULL AND "step_key" IS NOT NULL))
);--> statement-breakpoint
ALTER TABLE "live_events" ADD COLUMN "decision_ref" text;--> statement-breakpoint
ALTER TABLE "live_events" ADD COLUMN "decision_id" text;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "kind" text DEFAULT 'rule' NOT NULL;--> statement-breakpoint
ALTER TABLE "proposals" ADD COLUMN "asker_writing" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "contract" text DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "decision_options_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "decision_recommendation_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "decision_blocks_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "decision_kind" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "auto_option" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "unattended_auto_option" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "unanswered_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "unanswered_at" timestamp;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "holds_task_ids" text[];--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "drafts_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "reply_agent" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "drafted_options_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "asker_writing" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "live_events_decision_created_idx" ON "live_events" ("decision_id","created_at","id") WHERE "decision_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "question_messages_question_sequence_uidx" ON "question_messages" ("question_id","sequence");--> statement-breakpoint
CREATE UNIQUE INDEX "question_messages_idempotency_uidx" ON "question_messages" ("question_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "questions_open_unanswered_at_idx" ON "questions" ("unanswered_at") WHERE "status" = 'open';--> statement-breakpoint
ALTER TABLE "question_messages" ADD CONSTRAINT "question_messages_question_id_questions_id_fkey" FOREIGN KEY ("question_id") REFERENCES "questions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_kind_check" CHECK ("kind" IN ('rule','taste'));--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_contract_check" CHECK (("contract" = 'legacy' AND "decision_options_json" IS NULL AND "decision_recommendation_json" IS NULL AND "decision_blocks_json" IS NULL AND "decision_kind" IS NULL AND "auto_option" IS NULL AND "unattended_auto_option" IS NULL AND "unanswered_json" IS NULL AND "holds_task_ids" IS NULL AND "drafts_json" IS NULL AND "reply_agent" IS NULL) OR ("contract" = 'decision' AND "decision_recommendation_json" IS NOT NULL AND "options" IS NULL AND "option_descriptions_json" IS NULL AND "recommended" IS NULL AND "recommendation_reason" IS NULL AND NOT "information_only" AND NOT "free_text" AND "default_value" IS NULL AND "default_at" IS NULL));
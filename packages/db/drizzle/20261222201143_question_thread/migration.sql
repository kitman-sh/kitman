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
);
--> statement-breakpoint
ALTER TABLE "live_events" ADD COLUMN "decision_ref" text;--> statement-breakpoint
ALTER TABLE "live_events" ADD COLUMN "decision_id" text;--> statement-breakpoint
ALTER TABLE "proposals" ADD COLUMN "asker_writing" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "drafted_options_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "asker_writing" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "live_events_decision_created_idx" ON "live_events" ("decision_id","created_at","id") WHERE "decision_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "question_messages_question_sequence_uidx" ON "question_messages" ("question_id","sequence");--> statement-breakpoint
CREATE UNIQUE INDEX "question_messages_idempotency_uidx" ON "question_messages" ("question_id","idempotency_key");--> statement-breakpoint
ALTER TABLE "question_messages" ADD CONSTRAINT "question_messages_question_id_questions_id_fkey" FOREIGN KEY ("question_id") REFERENCES "questions"("id") ON DELETE CASCADE;
ALTER TABLE "decisions" ADD COLUMN "question_id" text;--> statement-breakpoint
ALTER TABLE "decisions" ADD COLUMN "choice_json" jsonb;--> statement-breakpoint
ALTER TABLE "decisions" ADD COLUMN "chosen_by_json" jsonb;--> statement-breakpoint
ALTER TABLE "decisions" ADD COLUMN "kind" text;--> statement-breakpoint
ALTER TABLE "decisions" ADD COLUMN "precedent_json" jsonb;--> statement-breakpoint
ALTER TABLE "decisions" ADD COLUMN "write_backs_json" jsonb DEFAULT '[]' NOT NULL;--> statement-breakpoint
CREATE INDEX "decisions_scope_created_idx" ON "decisions" ("scope_type","scope_id","created_at","id");--> statement-breakpoint
CREATE INDEX "decisions_question_id_idx" ON "decisions" ("question_id");--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_mission_vision_question_check" CHECK ("scope_type" NOT IN ('mission', 'vision') OR "question_id" IS NOT NULL);
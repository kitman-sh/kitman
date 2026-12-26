ALTER TABLE "feedback_drafts" ADD COLUMN "kind" text DEFAULT 'idea' NOT NULL;--> statement-breakpoint
ALTER TABLE "feedback_drafts" ADD COLUMN "payload" jsonb;--> statement-breakpoint
ALTER TABLE "feedback_drafts" ADD COLUMN "declined_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "confirms_feedback_draft_id" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "confirms_feedback_payload" jsonb;
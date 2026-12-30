ALTER TABLE "questions" ADD COLUMN "reply_handled_sequence" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "reply_turn_lease_id" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "reply_turn_sequence" integer;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "reply_turn_replied" boolean DEFAULT false NOT NULL;
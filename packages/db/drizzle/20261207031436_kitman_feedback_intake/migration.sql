CREATE TABLE "feedback_sender_keys" (
	"workspace_id" text PRIMARY KEY,
	"sender_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "kitman_feedback" ADD COLUMN "sender_key" text;--> statement-breakpoint
ALTER TABLE "kitman_feedback" ADD COLUMN "forward_state" text;--> statement-breakpoint
ALTER TABLE "kitman_feedback" ADD COLUMN "forward_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "kitman_feedback" ADD COLUMN "forward_after" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "kitman_feedback" ADD COLUMN "forward_error" text;--> statement-breakpoint
ALTER TABLE "kitman_feedback" ADD COLUMN "intake_receipt_id" text;--> statement-breakpoint
ALTER TABLE "kitman_feedback" ADD COLUMN "intake_status_token" text;--> statement-breakpoint
ALTER TABLE "kitman_feedback" ADD COLUMN "intake_status" text;--> statement-breakpoint
ALTER TABLE "kitman_feedback" ADD COLUMN "intake_status_version" text;--> statement-breakpoint
ALTER TABLE "kitman_feedback" ALTER COLUMN "sender_workspace_id" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "kitman_feedback_forward_idx" ON "kitman_feedback" ("forward_state","forward_after");--> statement-breakpoint
ALTER TABLE "kitman_feedback" ADD CONSTRAINT "kitman_feedback_forward_state_check" CHECK ("forward_state" IS NULL OR "forward_state" IN ('pending', 'forwarded', 'failed'));
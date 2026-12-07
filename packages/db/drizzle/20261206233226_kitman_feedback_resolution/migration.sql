ALTER TABLE "kitman_feedback" ADD COLUMN "resolution" text;--> statement-breakpoint
ALTER TABLE "kitman_feedback" ADD COLUMN "fix_release_tag" text;--> statement-breakpoint
CREATE INDEX "kitman_feedback_sender_workspace_idx" ON "kitman_feedback" ("sender_workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "kitman_feedback_task_idx" ON "kitman_feedback" ("task_id");
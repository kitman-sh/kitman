ALTER TABLE "questions" ADD COLUMN "approves_change_request_id" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "approves_head_commit_sha" text;--> statement-breakpoint
CREATE INDEX "questions_open_approvals_idx" ON "questions" ("approves_change_request_id") WHERE "status" = 'open' AND "approves_change_request_id" IS NOT NULL;
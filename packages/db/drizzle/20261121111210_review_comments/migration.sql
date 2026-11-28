CREATE TABLE "change_request_review_comments" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"change_request_id" text NOT NULL,
	"review_id" text NOT NULL,
	"position" integer NOT NULL,
	"path" text NOT NULL,
	"side" text NOT NULL,
	"start_line" integer NOT NULL,
	"end_line" integer NOT NULL,
	"head_commit_sha" text NOT NULL,
	"lines_digest" text,
	"body" text NOT NULL,
	"author_actor_type" text,
	"author_actor_id" text,
	"resolved_at" timestamp,
	"resolved_by_actor_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "change_request_review_comments_side_check" CHECK ("side" IN ('base', 'head')),
	CONSTRAINT "change_request_review_comments_lines_check" CHECK ("start_line" >= 1 AND "end_line" >= "start_line"),
	CONSTRAINT "change_request_review_comments_head_check" CHECK ("head_commit_sha" ~ '^[a-fA-F0-9]{7,64}$')
);--> statement-breakpoint
ALTER TABLE "change_request_reviews" ADD COLUMN "delivery_run_id" text;--> statement-breakpoint
ALTER TABLE "change_request_reviews" ADD COLUMN "delivery_message_ids" jsonb;--> statement-breakpoint
ALTER TABLE "change_request_reviews" ADD COLUMN "delivery_error" text;--> statement-breakpoint
CREATE INDEX "change_request_review_comments_change_request_idx" ON "change_request_review_comments" ("change_request_id","created_at");--> statement-breakpoint
CREATE INDEX "change_request_review_comments_review_idx" ON "change_request_review_comments" ("review_id","position");--> statement-breakpoint
ALTER TABLE "change_request_review_comments" ADD CONSTRAINT "change_request_review_comments_ybN93SnTHts3_fkey" FOREIGN KEY ("change_request_id") REFERENCES "change_requests"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "change_request_review_comments" ADD CONSTRAINT "change_request_review_comments_ja7VRNpBaDDa_fkey" FOREIGN KEY ("review_id") REFERENCES "change_request_reviews"("id") ON DELETE CASCADE;
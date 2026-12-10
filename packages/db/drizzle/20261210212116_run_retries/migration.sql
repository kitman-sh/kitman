ALTER TABLE "runs" ADD COLUMN "attempt" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "retried_by_run_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "retry_reason" text;
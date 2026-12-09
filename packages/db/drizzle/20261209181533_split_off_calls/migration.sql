ALTER TABLE "follow_up_calls" ADD COLUMN "split_json" jsonb;--> statement-breakpoint
ALTER TABLE "follow_up_calls" ALTER COLUMN "task_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "follow_up_calls" ALTER COLUMN "task_key" DROP NOT NULL;
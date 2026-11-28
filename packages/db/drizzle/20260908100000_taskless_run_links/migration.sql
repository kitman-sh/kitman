ALTER TABLE "run_links" ALTER COLUMN "parent_task_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "run_links" ALTER COLUMN "child_task_id" DROP NOT NULL;

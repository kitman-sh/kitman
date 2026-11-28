ALTER TABLE "task_assets" ADD COLUMN "upload_expires_at" timestamp;--> statement-breakpoint
-- Older upload URLs went unrecorded; none outlives seven days, the longest a SigV4 URL may be signed for.
UPDATE "task_assets" SET "upload_expires_at" = "created_at" + interval '7 days';--> statement-breakpoint
ALTER TABLE "task_assets" ALTER COLUMN "upload_expires_at" SET NOT NULL;

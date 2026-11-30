ALTER TABLE "runs" ADD COLUMN "role" text;--> statement-breakpoint
-- Runs admitted before Loops declared roles: Kitman's Review is the review role.
UPDATE "runs" SET "role" = 'review' WHERE "loop_id" = 'review' AND "role" IS NULL;

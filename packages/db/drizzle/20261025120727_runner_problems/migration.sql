ALTER TABLE "runners" ADD COLUMN "problems_json" jsonb DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "runners" DROP COLUMN "health_status";
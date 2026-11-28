ALTER TABLE "runners" ADD COLUMN "reported_version" text;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "in_container" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "automatic_updates" boolean DEFAULT true NOT NULL;
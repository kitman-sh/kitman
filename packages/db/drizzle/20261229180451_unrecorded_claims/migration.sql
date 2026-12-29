ALTER TABLE "work_units" ADD COLUMN "unrecorded_claims" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "work_units" ADD COLUMN "unrecorded_since" timestamp;
ALTER TABLE "run_files" ADD COLUMN "verification_attempt" integer;--> statement-breakpoint
ALTER TABLE "run_verifications" ADD COLUMN "stalls_json" jsonb DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "run_verifications" ADD COLUMN "resumed_at" timestamp;--> statement-breakpoint
DROP INDEX "run_files_name_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "run_files_name_uidx" ON "run_files" ("run_id","step",coalesce("step_attempt_id", "verification_id", ''),coalesce("verification_attempt", 1),"name") WHERE "status" NOT IN ('refused', 'rejected');
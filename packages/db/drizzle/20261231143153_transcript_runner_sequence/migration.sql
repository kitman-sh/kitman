ALTER TABLE "transcript_entries" ADD COLUMN "runner_sequence" integer;--> statement-breakpoint
UPDATE "transcript_entries" SET "runner_sequence" = "sequence" WHERE "runner_sequence" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "transcript_entries_runner_sequence_idx" ON "transcript_entries" ("step_attempt_id","runner_sequence") WHERE "runner_sequence" IS NOT NULL;
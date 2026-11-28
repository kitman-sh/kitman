CREATE TABLE "transcript_entries" (
	"step_attempt_id" text,
	"sequence" integer,
	"run_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"event_json" jsonb NOT NULL,
	"author_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "transcript_entries_pkey" PRIMARY KEY("step_attempt_id","sequence"),
	CONSTRAINT "transcript_entries_sequence_check" CHECK ("sequence" >= 1)
);
--> statement-breakpoint
CREATE TABLE "workspace_transcript_settings" (
	"workspace_id" text PRIMARY KEY,
	"retention_days" integer NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_transcript_settings_retention_check" CHECK ("retention_days" >= 1)
);
--> statement-breakpoint
CREATE INDEX "transcript_entries_run_idx" ON "transcript_entries" ("run_id");--> statement-breakpoint
CREATE INDEX "transcript_entries_workspace_created_idx" ON "transcript_entries" ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "transcript_entries_author_idx" ON "transcript_entries" ("author_user_id") WHERE "author_user_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "transcript_entries" ADD CONSTRAINT "transcript_entries_step_attempt_id_step_attempts_id_fkey" FOREIGN KEY ("step_attempt_id") REFERENCES "step_attempts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "transcript_entries" ADD CONSTRAINT "transcript_entries_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;
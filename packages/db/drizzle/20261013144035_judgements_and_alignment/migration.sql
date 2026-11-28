CREATE TABLE "run_judgements" (
	"id" text PRIMARY KEY,
	"run_id" text NOT NULL,
	"final" boolean NOT NULL,
	"status" text NOT NULL,
	"step_attempt_id" text,
	"boundary_step_attempt_id" text,
	"intent_version" integer,
	"reading_json" jsonb,
	"skip_reason" text,
	"settled_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "run_judgements_status_check" CHECK ("status" IN ('queued', 'running', 'judged', 'skipped'))
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "alignment_json" jsonb;--> statement-breakpoint
CREATE INDEX "run_judgements_run_idx" ON "run_judgements" ("run_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "run_judgements_running_uidx" ON "run_judgements" ("run_id") WHERE "status" = 'running';--> statement-breakpoint
CREATE UNIQUE INDEX "run_judgements_queued_uidx" ON "run_judgements" ("run_id") WHERE "status" = 'queued';--> statement-breakpoint
CREATE UNIQUE INDEX "run_judgements_step_attempt_uidx" ON "run_judgements" ("step_attempt_id");--> statement-breakpoint
ALTER TABLE "run_judgements" ADD CONSTRAINT "run_judgements_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;
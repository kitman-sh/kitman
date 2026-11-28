CREATE TABLE "drift_report_resolutions" (
	"run_id" text,
	"constraint_id" text,
	"sequence" integer,
	"status" text NOT NULL,
	"intent_version" integer NOT NULL,
	"reason" text,
	"actor_type" text,
	"actor_id" text,
	"at" timestamp NOT NULL,
	CONSTRAINT "drift_report_resolutions_pkey" PRIMARY KEY("run_id","constraint_id","sequence")
);
--> statement-breakpoint
CREATE TABLE "drift_reports" (
	"run_id" text,
	"constraint_id" text,
	"constraint_text" text NOT NULL,
	"kind" text NOT NULL,
	"severity" text NOT NULL,
	"intent_version" integer NOT NULL,
	"cited_paths_json" jsonb NOT NULL,
	"truncated" boolean NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "drift_reports_pkey" PRIMARY KEY("run_id","constraint_id")
);
--> statement-breakpoint
CREATE TABLE "run_boundaries" (
	"step_attempt_id" text PRIMARY KEY,
	"run_id" text NOT NULL,
	"step_key" text NOT NULL,
	"intent_version" integer,
	"evidence_json" jsonb,
	"unchecked_reason" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "run_boundaries_run_idx" ON "run_boundaries" ("run_id","created_at");--> statement-breakpoint
ALTER TABLE "drift_report_resolutions" ADD CONSTRAINT "drift_report_resolutions_2yGs2Rd5m9Gy_fkey" FOREIGN KEY ("run_id","constraint_id") REFERENCES "drift_reports"("run_id","constraint_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "drift_reports" ADD CONSTRAINT "drift_reports_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "run_boundaries" ADD CONSTRAINT "run_boundaries_step_attempt_id_step_attempts_id_fkey" FOREIGN KEY ("step_attempt_id") REFERENCES "step_attempts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "run_boundaries" ADD CONSTRAINT "run_boundaries_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;
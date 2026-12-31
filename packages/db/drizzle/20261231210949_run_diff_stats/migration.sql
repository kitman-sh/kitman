CREATE TABLE "run_diff_stat_jobs" (
	"run_id" text,
	"head_sha" text,
	"change_request_id" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"enqueued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_diff_stat_jobs_pkey" PRIMARY KEY("run_id","head_sha"),
	CONSTRAINT "run_diff_stat_jobs_status_check" CHECK ("status" IN ('pending', 'done', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "run_diff_stats" (
	"run_id" text,
	"base_sha" text NOT NULL,
	"head_sha" text,
	"files_json" jsonb NOT NULL,
	"complete" boolean NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_diff_stats_pkey" PRIMARY KEY("run_id","head_sha"),
	CONSTRAINT "run_diff_stats_files_array_check" CHECK (jsonb_typeof("files_json") = 'array')
);
--> statement-breakpoint
CREATE INDEX "run_diff_stat_jobs_pending_idx" ON "run_diff_stat_jobs" ("status","enqueued_at") WHERE "status" = 'pending';--> statement-breakpoint
ALTER TABLE "run_diff_stat_jobs" ADD CONSTRAINT "run_diff_stat_jobs_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "run_diff_stat_jobs" ADD CONSTRAINT "run_diff_stat_jobs_change_request_id_change_requests_id_fkey" FOREIGN KEY ("change_request_id") REFERENCES "change_requests"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "run_diff_stats" ADD CONSTRAINT "run_diff_stats_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;
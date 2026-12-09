CREATE TABLE "follow_up_calls" (
	"run_id" text,
	"step_digest" text,
	"task_id" text NOT NULL,
	"task_key" text NOT NULL,
	"created" boolean NOT NULL,
	"added" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "follow_up_calls_pkey" PRIMARY KEY("run_id","step_digest")
);--> statement-breakpoint
CREATE INDEX "tasks_follow_up_idx" ON "tasks" (("origin_json" ->> 'sourceTaskId'),("origin_json" ->> 'digest')) WHERE "origin_json" ->> 'kind' = 'follow_up';--> statement-breakpoint
ALTER TABLE "follow_up_calls" ADD CONSTRAINT "follow_up_calls_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;
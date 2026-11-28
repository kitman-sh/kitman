CREATE TABLE "event_loop_starts" (
	"event_id" text,
	"loop_slug" text,
	"run_id" text,
	"rejection" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "event_loop_starts_pkey" PRIMARY KEY("event_id","loop_slug")
);
--> statement-breakpoint
CREATE TABLE "run_event_waits" (
	"run_id" text,
	"deferred_name" text,
	"step" text NOT NULL,
	"event_type" text NOT NULL,
	"filter_json" jsonb,
	"started_at" timestamp NOT NULL,
	"timeout_at" timestamp NOT NULL,
	"event_id" text,
	"settled_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "run_event_waits_pkey" PRIMARY KEY("run_id","deferred_name")
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "activation_proposal_id" text;--> statement-breakpoint
CREATE INDEX "event_loop_starts_run_idx" ON "event_loop_starts" ("run_id");--> statement-breakpoint
CREATE INDEX "run_event_waits_open_type_idx" ON "run_event_waits" ("event_type") WHERE "settled_at" IS NULL;--> statement-breakpoint
CREATE INDEX "run_event_waits_open_timeout_idx" ON "run_event_waits" ("timeout_at") WHERE "settled_at" IS NULL;--> statement-breakpoint
ALTER TABLE "event_loop_starts" ADD CONSTRAINT "event_loop_starts_event_id_events_id_fkey" FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "event_loop_starts" ADD CONSTRAINT "event_loop_starts_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "run_event_waits" ADD CONSTRAINT "run_event_waits_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "run_event_waits" ADD CONSTRAINT "run_event_waits_event_id_events_id_fkey" FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE SET NULL;
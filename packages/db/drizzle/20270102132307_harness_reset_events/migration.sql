CREATE TABLE "harness_reset_events" (
	"id" text PRIMARY KEY,
	"runner_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"harness" text NOT NULL,
	"model" text,
	"reason" text NOT NULL,
	"reported_reset_at" timestamp with time zone NOT NULL,
	"reported_at" timestamp with time zone NOT NULL,
	"attempt_id" text NOT NULL,
	CONSTRAINT "harness_reset_events_dedup_unique" UNIQUE NULLS NOT DISTINCT("runner_id","harness","model","reported_reset_at"),
	CONSTRAINT "harness_reset_events_model_nonempty_check" CHECK ("model" IS NULL OR length(trim("model")) > 0)
);
--> statement-breakpoint
CREATE INDEX "harness_reset_events_workspace_runner_idx" ON "harness_reset_events" ("workspace_id","runner_id","harness","model","reported_reset_at");--> statement-breakpoint
ALTER TABLE "harness_reset_events" ADD CONSTRAINT "harness_reset_events_runner_workspace_fkey" FOREIGN KEY ("runner_id","workspace_id") REFERENCES "runners"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
CREATE TRIGGER "harness_reset_events_workspace_fence" BEFORE INSERT ON "harness_reset_events" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
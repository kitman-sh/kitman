CREATE TABLE "run_closures" (
	"id" text PRIMARY KEY,
	"run_id" text NOT NULL,
	"kind" text NOT NULL,
	"reason" text,
	"closed_by_user_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "run_closures_kind_check" CHECK ("kind" IN ('complete', 'abandoned')),
	CONSTRAINT "run_closures_reason_check" CHECK (char_length("reason") <= 2000)
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "latest_closure_json" jsonb;--> statement-breakpoint
CREATE INDEX "run_closures_run_created_idx" ON "run_closures" ("run_id","created_at");--> statement-breakpoint
ALTER TABLE "run_closures" ADD CONSTRAINT "run_closures_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE TRIGGER "run_closures_program_live" AFTER INSERT ON "run_closures"
FOR EACH ROW EXECUTE FUNCTION "kitman_publish_program_run_change"();

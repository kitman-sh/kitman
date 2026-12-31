CREATE TABLE "runner_harness_usage" (
	"runner_id" text,
	"workspace_id" text NOT NULL,
	"harness" text,
	"model" text,
	"way_in" text,
	"windows_json" jsonb NOT NULL,
	"read_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "runner_harness_usage_pkey" PRIMARY KEY("runner_id","harness","model","way_in")
);
--> statement-breakpoint
ALTER TABLE "runner_harness_holds" ADD COLUMN "way_in" text;--> statement-breakpoint
ALTER TABLE "runner_harness_usage" ADD CONSTRAINT "runner_harness_usage_runner_workspace_fkey" FOREIGN KEY ("runner_id","workspace_id") REFERENCES "runners"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
CREATE TRIGGER "runner_harness_usage_workspace_fence" BEFORE INSERT ON "runner_harness_usage" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
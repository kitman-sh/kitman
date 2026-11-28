CREATE TABLE "runner_harness_holds" (
	"runner_id" text,
	"workspace_id" text NOT NULL,
	"harness" text,
	"model" text,
	"reason" text NOT NULL,
	"until" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "runner_harness_holds_pkey" PRIMARY KEY("runner_id","harness","model")
);
--> statement-breakpoint
CREATE INDEX "runner_harness_holds_until_idx" ON "runner_harness_holds" ("until");--> statement-breakpoint
ALTER TABLE "runner_harness_holds" ADD CONSTRAINT "runner_harness_holds_runner_workspace_fkey" FOREIGN KEY ("runner_id","workspace_id") REFERENCES "runners"("id","workspace_id") ON DELETE CASCADE;
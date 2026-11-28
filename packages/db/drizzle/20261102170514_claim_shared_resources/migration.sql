CREATE TABLE "resource_claims" (
	"workspace_id" text,
	"resource" text,
	"run_id" text NOT NULL,
	"kept_at" timestamp,
	"kept_reason" text,
	"claimed_at" timestamp NOT NULL,
	CONSTRAINT "resource_claims_pkey" PRIMARY KEY("workspace_id","resource")
);
--> statement-breakpoint
CREATE TABLE "run_claim_waits" (
	"run_id" text,
	"deferred_name" text,
	"workspace_id" text NOT NULL,
	"resource" text NOT NULL,
	"started_at" timestamp NOT NULL,
	"settled_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "run_claim_waits_pkey" PRIMARY KEY("run_id","deferred_name")
);
--> statement-breakpoint
CREATE INDEX "resource_claims_run_idx" ON "resource_claims" ("run_id");--> statement-breakpoint
CREATE INDEX "run_claim_waits_open_idx" ON "run_claim_waits" ("workspace_id","resource","started_at") WHERE "settled_at" IS NULL;--> statement-breakpoint
ALTER TABLE "resource_claims" ADD CONSTRAINT "resource_claims_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "run_claim_waits" ADD CONSTRAINT "run_claim_waits_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;
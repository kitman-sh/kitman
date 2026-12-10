CREATE TABLE "run_conversations" (
	"run_id" text,
	"deferred_name" text,
	"step" text NOT NULL,
	"role" text NOT NULL,
	"agent_id" text NOT NULL,
	"prompt" text NOT NULL,
	"output_schema_json" jsonb NOT NULL,
	"grants" text[],
	"lease_id" text,
	"epoch" integer DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp,
	"settled_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "run_conversations_pkey" PRIMARY KEY("run_id","deferred_name")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "run_conversations_lease_uidx" ON "run_conversations" ("lease_id");--> statement-breakpoint
CREATE INDEX "run_conversations_open_idx" ON "run_conversations" ("run_id") WHERE "settled_at" IS NULL;--> statement-breakpoint
ALTER TABLE "run_conversations" ADD CONSTRAINT "run_conversations_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;
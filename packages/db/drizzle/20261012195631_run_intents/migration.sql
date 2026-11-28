CREATE TABLE "run_intents" (
	"run_id" text,
	"version" integer,
	"intent_json" jsonb NOT NULL,
	"change" text NOT NULL,
	"author_actor_type" text NOT NULL,
	"author_actor_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "run_intents_pkey" PRIMARY KEY("run_id","version")
);
--> statement-breakpoint
ALTER TABLE "run_intents" ADD CONSTRAINT "run_intents_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;
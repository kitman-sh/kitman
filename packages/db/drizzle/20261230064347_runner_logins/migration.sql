CREATE TABLE "runner_logins" (
	"runner_id" text,
	"harness" text,
	"kind" text NOT NULL,
	"accepted_at" timestamp NOT NULL,
	CONSTRAINT "runner_logins_pkey" PRIMARY KEY("runner_id","harness")
);
--> statement-breakpoint
ALTER TABLE "runner_logins" ADD CONSTRAINT "runner_logins_runner_id_runners_id_fkey" FOREIGN KEY ("runner_id") REFERENCES "runners"("id") ON DELETE CASCADE;
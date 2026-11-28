CREATE TABLE "run_secret_deliveries" (
	"id" text PRIMARY KEY,
	"run_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"project_id" text,
	"name" text NOT NULL,
	"ciphertext" text NOT NULL,
	"wrapped_key" text NOT NULL,
	"key_id" text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "run_secret_deliveries_run_ciphertext_uidx" ON "run_secret_deliveries" ("run_id","ciphertext");--> statement-breakpoint
CREATE INDEX "run_secret_deliveries_key_idx" ON "run_secret_deliveries" ("key_id");--> statement-breakpoint
ALTER TABLE "run_secret_deliveries" ADD CONSTRAINT "run_secret_deliveries_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;
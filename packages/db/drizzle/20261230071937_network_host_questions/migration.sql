ALTER TABLE "questions" ADD COLUMN "network_host" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "network_host_step_attempt_ids_json" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "questions_open_network_host_uidx" ON "questions" ("run_id","network_host") WHERE "status" = 'open' AND "network_host" IS NOT NULL;
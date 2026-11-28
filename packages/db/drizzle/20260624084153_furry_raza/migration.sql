ALTER TABLE "workflow_run_step_states" ADD COLUMN "lease_owner_id" text;--> statement-breakpoint
ALTER TABLE "workflow_run_step_states" ADD COLUMN "lease_expires_at" timestamp;--> statement-breakpoint
ALTER TABLE "workflow_run_step_states" ADD COLUMN "last_heartbeat_at" timestamp;--> statement-breakpoint
CREATE INDEX "workflow_run_step_states_lease_idx" ON "workflow_run_step_states" ("status","lease_expires_at");
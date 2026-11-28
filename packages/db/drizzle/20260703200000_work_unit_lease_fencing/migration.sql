ALTER TABLE "workflow_run_step_states" ADD COLUMN "lease_runner_replica_id" text;
ALTER TABLE "workflow_run_step_states" ADD COLUMN "lease_id" text;
ALTER TABLE "workflow_run_step_states" ADD COLUMN "fencing_token" text;
ALTER TABLE "workflow_run_step_states" ADD COLUMN "capacity_slot" text;
ALTER TABLE "workflow_run_step_states" ADD CONSTRAINT "workflow_run_step_states_lease_runner_replica_id_agent_runner_replicas_id_fk" FOREIGN KEY ("lease_runner_replica_id") REFERENCES "public"."agent_runner_replicas"("id") ON DELETE set null ON UPDATE no action;
CREATE INDEX "workflow_run_step_states_fencing_idx" ON "workflow_run_step_states" USING btree ("workflow_run_id","step_key","lease_id","fencing_token");

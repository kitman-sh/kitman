ALTER TABLE "agent_runs"
  ADD COLUMN "work_unit_lease_owner_id" text,
  ADD COLUMN "work_unit_runner_replica_id" text,
  ADD COLUMN "work_unit_lease_id" text,
  ADD COLUMN "work_unit_fencing_token" text,
  ADD COLUMN "work_unit_attempt" integer DEFAULT 0 NOT NULL,
  ADD COLUMN "work_unit_capacity_slot" text,
  ADD COLUMN "work_unit_lease_expires_at" timestamp,
  ADD COLUMN "work_unit_last_heartbeat_at" timestamp,
  ADD COLUMN "work_unit_claim_idempotency_key" text,
  ADD COLUMN "work_unit_terminal_idempotency_key" text;

ALTER TABLE "agent_runs"
  ADD CONSTRAINT "agent_runs_work_unit_runner_replica_id_agent_runner_replicas_id_fk"
  FOREIGN KEY ("work_unit_runner_replica_id") REFERENCES "public"."agent_runner_replicas"("id")
  ON DELETE SET NULL ON UPDATE NO ACTION;

DROP INDEX IF EXISTS "agent_runs_lease_expires_idx";
CREATE INDEX "agent_runs_lease_expires_idx"
  ON "agent_runs" USING btree ("work_unit_lease_expires_at");
CREATE INDEX "agent_runs_work_unit_fence_idx"
  ON "agent_runs" USING btree ("id", "work_unit_lease_id", "work_unit_fencing_token");

-- Historical AgentRun leases did not carry a replica, lease id, attempt, capacity slot, or fence.
-- They therefore cannot authorize a post-migration mutation. Force a fresh fenced claim while
-- retaining the old columns for read-only compatibility inspection.
UPDATE "agent_runs"
SET "status" = 'expired',
    "work_unit_attempt" = 0,
    "work_unit_lease_owner_id" = NULL,
    "work_unit_runner_replica_id" = NULL,
    "work_unit_lease_id" = NULL,
    "work_unit_fencing_token" = NULL,
    "work_unit_capacity_slot" = NULL,
    "work_unit_lease_expires_at" = NULL,
    "work_unit_last_heartbeat_at" = NULL,
    "work_unit_claim_idempotency_key" = NULL,
    "work_unit_terminal_idempotency_key" = NULL,
    "updated_at" = now()
WHERE "lease_owner_id" IS NOT NULL
  AND "status" NOT IN ('completed', 'failed', 'canceled');

ALTER TABLE "workflow_run_step_states"
  ADD COLUMN "claim_idempotency_key" text,
  ADD COLUMN "terminal_idempotency_key" text;

CREATE INDEX "workflow_run_step_states_work_unit_fence_idx"
  ON "workflow_run_step_states" USING btree
    ("workflow_run_id", "step_key", "lease_runner_replica_id", "lease_id", "fencing_token", "attempts");

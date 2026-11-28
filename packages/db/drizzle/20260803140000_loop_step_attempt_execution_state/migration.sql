ALTER TABLE "loop_step_attempts"
  ADD COLUMN "step_snapshot_id" text REFERENCES "step_snapshots"("id") ON DELETE RESTRICT,
  ADD COLUMN "sequence" integer NOT NULL DEFAULT 0,
  ADD COLUMN "required" boolean NOT NULL DEFAULT true,
  ADD COLUMN "lease_owner_id" text,
  ADD COLUMN "lease_runner_replica_id" text,
  ADD COLUMN "lease_id" text,
  ADD COLUMN "fencing_token" text,
  ADD COLUMN "capacity_slot" text,
  ADD COLUMN "lease_expires_at" timestamp,
  ADD COLUMN "last_heartbeat_at" timestamp,
  ADD COLUMN "claim_idempotency_key" text,
  ADD COLUMN "terminal_idempotency_key" text;

ALTER TABLE "loop_step_attempts"
  ALTER COLUMN "step_snapshot_id" SET NOT NULL,
  DROP CONSTRAINT IF EXISTS "loop_step_attempts_lease_replica_workspace_fkey",
  ADD CONSTRAINT "loop_step_attempts_lease_replica_workspace_fkey"
    FOREIGN KEY ("lease_runner_replica_id", "workspace_id")
    REFERENCES "runner_replicas"("id", "workspace_id");

ALTER TABLE "loop_step_attempts"
  ALTER COLUMN "sequence" DROP DEFAULT,
  ALTER COLUMN "required" DROP DEFAULT;

CREATE INDEX "loop_step_attempts_lease_idx"
  ON "loop_step_attempts" ("status", "lease_expires_at");
CREATE INDEX "loop_step_attempts_fencing_idx"
  ON "loop_step_attempts" ("loop_run_id", "step_key", "lease_id", "fencing_token");

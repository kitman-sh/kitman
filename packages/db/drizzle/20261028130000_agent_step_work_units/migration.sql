-- step_attempts keeps its lease columns, indexes, replica foreign key and signal trigger until the release after this
-- one stops reading them, so a rollback runs the previous release against a schema it knows.
ALTER TABLE "work_units" DROP CONSTRAINT "work_units_kind_check", ADD CONSTRAINT "work_units_kind_check" CHECK ("kind" IN ('orchestration', 'agent_step', 'verification'));--> statement-breakpoint
-- A lease naming a replica with no row is copied as none: the Work Unit's replica foreign key would refuse it.
INSERT INTO "work_units" (
  "id", "workspace_id", "team_id", "run_id", "kind", "status",
  "lease_owner_id", "lease_runner_replica_id", "lease_id", "fencing_token", "capacity_slot",
  "lease_expires_at", "last_heartbeat_at", "claim_idempotency_key", "lease_attempt",
  "settled_at", "created_at", "updated_at"
)
SELECT
  a."id", a."workspace_id", a."team_id", a."run_id", 'agent_step',
  CASE WHEN a."status" IN ('completed', 'failed', 'canceled') THEN a."status" ELSE 'active' END,
  CASE WHEN held THEN a."lease_owner_id" END,
  CASE WHEN held THEN a."lease_runner_replica_id" END,
  CASE WHEN held THEN a."lease_id" END,
  a."fencing_token",
  CASE WHEN held THEN a."capacity_slot" END,
  CASE WHEN held THEN a."lease_expires_at" END,
  CASE WHEN held THEN a."last_heartbeat_at" END,
  CASE WHEN held THEN a."claim_idempotency_key" END,
  CASE WHEN held THEN 1 ELSE 0 END,
  CASE WHEN a."status" IN ('completed', 'failed', 'canceled') THEN a."completed_at" END,
  a."created_at", a."updated_at"
FROM "step_attempts" a
CROSS JOIN LATERAL (
  SELECT a."lease_id" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "runner_replicas" r WHERE r."id" = a."lease_runner_replica_id" AND r."workspace_id" = a."workspace_id"
  ) AS held
) lease
WHERE a."deferred_name" IS NOT NULL;

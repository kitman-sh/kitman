-- run_verifications keeps its lease columns, index and signal trigger until the release after this one stops reading
-- them, so a rollback runs the previous release against a schema it knows.
DROP INDEX "work_units_one_active_per_run_kind_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "work_units_one_active_orchestration_per_run_uidx" ON "work_units" ("run_id") WHERE "status" = 'active' AND "kind" = 'orchestration';--> statement-breakpoint
ALTER TABLE "work_units" DROP CONSTRAINT "work_units_kind_check", ADD CONSTRAINT "work_units_kind_check" CHECK ("kind" IN ('orchestration', 'verification'));--> statement-breakpoint
-- A lease naming a replica with no row is copied as none: the Work Unit's replica foreign key would refuse it.
INSERT INTO "work_units" (
  "id", "workspace_id", "team_id", "run_id", "kind", "status",
  "lease_owner_id", "lease_runner_replica_id", "lease_id", "fencing_token", "capacity_slot",
  "lease_expires_at", "last_heartbeat_at", "claim_idempotency_key", "lease_attempt",
  "settled_at", "created_at", "updated_at"
)
SELECT
  v."id", v."workspace_id", v."team_id", v."run_id", 'verification',
  CASE v."status" WHEN 'waiting' THEN 'active' ELSE v."status" END,
  CASE WHEN held THEN v."lease_owner_id" END,
  CASE WHEN held THEN v."lease_runner_replica_id" END,
  CASE WHEN held THEN v."lease_id" END,
  v."fencing_token",
  CASE WHEN held THEN v."capacity_slot" END,
  CASE WHEN held THEN v."lease_expires_at" END,
  CASE WHEN held THEN v."last_heartbeat_at" END,
  CASE WHEN held THEN v."claim_idempotency_key" END,
  CASE WHEN held THEN 1 ELSE 0 END,
  v."completed_at", v."created_at", v."updated_at"
FROM "run_verifications" v
CROSS JOIN LATERAL (
  SELECT v."lease_id" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "runner_replicas" r WHERE r."id" = v."lease_runner_replica_id" AND r."workspace_id" = v."workspace_id"
  ) AS held
) lease;

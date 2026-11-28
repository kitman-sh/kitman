-- Durable Epic integration delivery coordination. Provider effects remain at-least-once;
-- these records only authorize, fence, and reconcile Kitman state.
ALTER TABLE "delivery_attempts" ADD COLUMN IF NOT EXISTS "author_lineage_json" jsonb NOT NULL DEFAULT '[]'::jsonb;
CREATE TABLE IF NOT EXISTS "epic_delivery_writer_leases" (
  "key" text PRIMARY KEY,
  "workspace_id" text NOT NULL,
  "project_id" text NOT NULL,
  "epic_task_id" text NOT NULL,
  "repo_binding_id" text NOT NULL,
  "provider" text NOT NULL,
  "host" text NOT NULL,
  "provider_repository_id" text NOT NULL,
  "policy_digest" text NOT NULL DEFAULT repeat('0', 64),
  "integration_branch_ref" text NOT NULL,
  "integration_branch_sha" text NOT NULL,
  "owner_id" text NOT NULL,
  "work_unit_id" text NOT NULL,
  "fence_json" jsonb NOT NULL,
  "resource_version" integer NOT NULL,
  "status" text NOT NULL,
  "expires_at" timestamp NOT NULL,
  "created_at" timestamp NOT NULL,
  "updated_at" timestamp NOT NULL,
  CONSTRAINT "epic_delivery_writer_leases_project_workspace_fkey" FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE CASCADE,
  CONSTRAINT "epic_delivery_writer_leases_epic_task_project_fkey" FOREIGN KEY ("epic_task_id", "project_id") REFERENCES "tasks"("id", "project_id") ON DELETE RESTRICT,
  CONSTRAINT "epic_delivery_writer_leases_repo_binding_project_fkey" FOREIGN KEY ("repo_binding_id", "project_id") REFERENCES "repo_bindings"("id", "project_id") ON DELETE RESTRICT,
  CONSTRAINT "epic_delivery_writer_leases_resource_version_check" CHECK ("resource_version" > 0),
  CONSTRAINT "epic_delivery_writer_leases_sha_check" CHECK ("integration_branch_sha" ~ '^[a-fA-F0-9]{7,64}$'),
  CONSTRAINT "epic_delivery_writer_leases_status_check" CHECK ("status" IN ('held', 'released'))
);
ALTER TABLE "epic_delivery_writer_leases"
  ADD COLUMN IF NOT EXISTS "policy_digest" text NOT NULL DEFAULT repeat('0', 64);
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'epic_delivery_writer_leases_policy_digest_check'
  ) THEN
    ALTER TABLE "epic_delivery_writer_leases"
      ADD CONSTRAINT "epic_delivery_writer_leases_policy_digest_check"
      CHECK ("policy_digest" ~ '^[a-f0-9]{64}$');
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS "epic_delivery_writer_leases_epic_idx" ON "epic_delivery_writer_leases" ("workspace_id", "epic_task_id", "updated_at");
CREATE INDEX IF NOT EXISTS "epic_delivery_writer_leases_expiry_idx" ON "epic_delivery_writer_leases" ("status", "expires_at");

CREATE TABLE IF NOT EXISTS "epic_delivery_facts" (
  "id" text PRIMARY KEY,
  "workspace_id" text NOT NULL,
  "project_id" text NOT NULL,
  "epic_task_id" text NOT NULL,
  "task_id" text,
  "delivery_attempt_id" text,
  "work_unit_id" text NOT NULL,
  "fact_key" text NOT NULL,
  "fact_digest" text NOT NULL,
  "kind" text NOT NULL,
  "provider" text NOT NULL,
  "host" text NOT NULL,
  "provider_repository_id" text NOT NULL,
  "integration_branch_ref" text NOT NULL,
  "integration_branch_sha" text,
  "source_ref" text,
  "source_sha" text,
  "target_ref" text,
  "target_sha" text,
  "resulting_sha" text,
  "change_request_external_id" text,
  "policy_digest" text NOT NULL,
  "snapshot_digest" text NOT NULL,
  "reconciliation_state" text NOT NULL,
  "fence_json" jsonb NOT NULL,
  "dependency_snapshot_json" jsonb NOT NULL,
  "review_snapshot_json" jsonb,
  "safe_evidence_json" jsonb NOT NULL,
  "created_at" timestamp NOT NULL,
  CONSTRAINT "epic_delivery_facts_project_workspace_fkey" FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE CASCADE,
  CONSTRAINT "epic_delivery_facts_epic_task_project_fkey" FOREIGN KEY ("epic_task_id", "project_id") REFERENCES "tasks"("id", "project_id") ON DELETE RESTRICT,
  CONSTRAINT "epic_delivery_facts_task_project_fkey" FOREIGN KEY ("task_id", "project_id") REFERENCES "tasks"("id", "project_id") ON DELETE RESTRICT,
  CONSTRAINT "epic_delivery_facts_attempt_project_fkey" FOREIGN KEY ("delivery_attempt_id", "project_id") REFERENCES "delivery_attempts"("id", "project_id") ON DELETE RESTRICT,
  CONSTRAINT "epic_delivery_facts_fact_digest_check" CHECK ("fact_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "epic_delivery_facts_policy_digest_check" CHECK ("policy_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "epic_delivery_facts_snapshot_digest_check" CHECK ("snapshot_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "epic_delivery_facts_kind_check" CHECK ("kind" IN ('integration_branch_observed', 'task_branch_observed', 'task_change_request_opened', 'task_intermediate_merged', 'task_failed', 'task_reverted', 'effect_unknown', 'target_moved', 'review_invalidated', 'final_change_request_opened', 'final_change_request_closed', 'final_merge_reconciled')),
  CONSTRAINT "epic_delivery_facts_reconciliation_check" CHECK ("reconciliation_state" IN ('not_required', 'pending', 'reconciling', 'resolved', 'manual')),
  CONSTRAINT "epic_delivery_facts_sha_check" CHECK (("integration_branch_sha" IS NULL OR "integration_branch_sha" ~ '^[a-fA-F0-9]{7,64}$') AND ("source_sha" IS NULL OR "source_sha" ~ '^[a-fA-F0-9]{7,64}$') AND ("target_sha" IS NULL OR "target_sha" ~ '^[a-fA-F0-9]{7,64}$') AND ("resulting_sha" IS NULL OR "resulting_sha" ~ '^[a-fA-F0-9]{7,64}$'))
);
CREATE UNIQUE INDEX IF NOT EXISTS "epic_delivery_facts_workspace_fact_key_uidx" ON "epic_delivery_facts" ("workspace_id", "fact_key");
CREATE INDEX IF NOT EXISTS "epic_delivery_facts_epic_created_idx" ON "epic_delivery_facts" ("workspace_id", "epic_task_id", "created_at", "id");
CREATE INDEX IF NOT EXISTS "epic_delivery_facts_task_created_idx" ON "epic_delivery_facts" ("workspace_id", "task_id", "created_at", "id");
CREATE INDEX IF NOT EXISTS "epic_delivery_facts_attempt_idx" ON "epic_delivery_facts" ("delivery_attempt_id", "created_at", "id");
CREATE INDEX IF NOT EXISTS "epic_delivery_facts_reconciliation_idx" ON "epic_delivery_facts" ("workspace_id", "reconciliation_state", "created_at", "id");

CREATE OR REPLACE FUNCTION kitman_reject_epic_delivery_fact_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Epic delivery coordination facts are append-only';
END;
$$;
DROP TRIGGER IF EXISTS epic_delivery_facts_immutable_trigger ON epic_delivery_facts;
CREATE TRIGGER epic_delivery_facts_immutable_trigger BEFORE UPDATE OR DELETE ON epic_delivery_facts FOR EACH ROW EXECUTE FUNCTION kitman_reject_epic_delivery_fact_mutation();

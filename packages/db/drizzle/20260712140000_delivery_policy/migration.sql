CREATE TABLE IF NOT EXISTS "delivery_policies" (
  "id" text PRIMARY KEY,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "repo_binding_id" text NOT NULL,
  "epic_task_id" text NOT NULL,
  "child_task_id" text,
  "version" integer NOT NULL,
  "digest" text NOT NULL,
  "provider_host_class" text NOT NULL,
  "repository_identity_json" jsonb NOT NULL,
  "topology" text NOT NULL,
  "integration_branch_json" jsonb,
  "default_branch_json" jsonb NOT NULL,
  "task_branch_json" jsonb NOT NULL,
  "operations_json" jsonb NOT NULL,
  "verification_json" jsonb NOT NULL,
  "intermediate_review_json" jsonb NOT NULL,
  "final_review_json" jsonb NOT NULL,
  "direct_default_risk_json" jsonb NOT NULL,
  "conflicts_json" jsonb NOT NULL,
  "concurrency_json" jsonb NOT NULL,
  "identity_json" jsonb NOT NULL,
  "evidence_json" jsonb NOT NULL,
  "created_by_actor_type" text NOT NULL,
  "created_by_actor_id" text NOT NULL,
  "created_at" timestamp NOT NULL,
  CONSTRAINT "delivery_policies_project_workspace_fkey" FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE CASCADE,
  CONSTRAINT "delivery_policies_repo_binding_project_fkey" FOREIGN KEY ("repo_binding_id", "project_id") REFERENCES "repo_bindings"("id", "project_id") ON DELETE RESTRICT,
  CONSTRAINT "delivery_policies_epic_task_project_fkey" FOREIGN KEY ("epic_task_id", "project_id") REFERENCES "tasks"("id", "project_id") ON DELETE RESTRICT,
  CONSTRAINT "delivery_policies_digest_check" CHECK ("digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "delivery_policies_topology_check" CHECK ("topology" IN ('epic_integration', 'direct_to_default')),
  CONSTRAINT "delivery_policies_topology_branch_check" CHECK ("topology" = 'direct_to_default' OR "integration_branch_json" IS NOT NULL),
  CONSTRAINT "delivery_policies_direct_default_risk_check" CHECK ("topology" = 'epic_integration' OR (("direct_default_risk_json"->>'explicitlyOptedIn')::boolean = true AND length(trim("direct_default_risk_json"->>'reason')) > 0 AND "direct_default_risk_json"->>'approverClass' IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS "delivery_policies_workspace_digest_uidx" ON "delivery_policies" ("workspace_id", "digest");
CREATE UNIQUE INDEX IF NOT EXISTS "delivery_policies_workspace_repo_epic_version_uidx" ON "delivery_policies" ("workspace_id", "repo_binding_id", "epic_task_id", "version");
CREATE UNIQUE INDEX IF NOT EXISTS "delivery_policies_id_workspace_uidx" ON "delivery_policies" ("id", "workspace_id");
CREATE INDEX IF NOT EXISTS "delivery_policies_epic_task_created_idx" ON "delivery_policies" ("epic_task_id", "created_at", "id");
CREATE INDEX IF NOT EXISTS "delivery_policies_repo_binding_created_idx" ON "delivery_policies" ("repo_binding_id", "created_at", "id");

CREATE TABLE IF NOT EXISTS "delivery_attempts" (
  "id" text PRIMARY KEY,
  "workspace_id" text NOT NULL,
  "project_id" text NOT NULL,
  "task_id" text NOT NULL,
  "delivery_id" text NOT NULL,
  "work_unit_id" text NOT NULL,
  "attempt_number" integer NOT NULL,
  "policy_id" text NOT NULL,
  "policy_digest" text NOT NULL,
  "snapshot_digest" text NOT NULL,
  "operation" text NOT NULL,
  "repository_identity_json" jsonb NOT NULL,
  "source_ref" text NOT NULL,
  "source_sha" text NOT NULL,
  "target_ref" text NOT NULL,
  "target_sha" text NOT NULL,
  "integration_branch_json" jsonb,
  "verification_snapshot_digest" text NOT NULL,
  "review_policy_digest" text NOT NULL,
  "effect_keys_json" jsonb NOT NULL,
  "author_actor_type" text NOT NULL,
  "author_actor_id" text NOT NULL,
  "author_agent_identity_id" text,
  "status" text NOT NULL,
  "reconciliation_state" text NOT NULL,
  "failure_code" text,
  "closeout_evidence_json" jsonb,
  "created_at" timestamp NOT NULL,
  CONSTRAINT "delivery_attempts_project_workspace_fkey" FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE CASCADE,
  CONSTRAINT "delivery_attempts_task_project_fkey" FOREIGN KEY ("task_id", "project_id") REFERENCES "tasks"("id", "project_id") ON DELETE RESTRICT,
  CONSTRAINT "delivery_attempts_policy_workspace_fkey" FOREIGN KEY ("policy_id", "workspace_id") REFERENCES "delivery_policies"("id", "workspace_id") ON DELETE RESTRICT,
  CONSTRAINT "delivery_attempts_attempt_number_check" CHECK ("attempt_number" > 0),
  CONSTRAINT "delivery_attempts_sha_check" CHECK ("source_sha" ~ '^[a-fA-F0-9]{7,64}$' AND "target_sha" ~ '^[a-fA-F0-9]{7,64}$'),
  CONSTRAINT "delivery_attempts_status_check" CHECK ("status" IN ('prepared', 'running', 'succeeded', 'failed', 'blocked', 'canceled', 'unknown_reconciliation_required', 'superseded')),
  CONSTRAINT "delivery_attempts_reconciliation_check" CHECK ("reconciliation_state" IN ('not_required', 'pending', 'reconciling', 'resolved', 'manual'))
);
CREATE UNIQUE INDEX IF NOT EXISTS "delivery_attempts_workspace_delivery_number_uidx" ON "delivery_attempts" ("workspace_id", "delivery_id", "attempt_number");
CREATE UNIQUE INDEX IF NOT EXISTS "delivery_attempts_id_workspace_uidx" ON "delivery_attempts" ("id", "workspace_id");
CREATE UNIQUE INDEX IF NOT EXISTS "delivery_attempts_id_project_uidx" ON "delivery_attempts" ("id", "project_id");
CREATE INDEX IF NOT EXISTS "delivery_attempts_task_created_idx" ON "delivery_attempts" ("task_id", "created_at", "id");
CREATE INDEX IF NOT EXISTS "delivery_attempts_work_unit_idx" ON "delivery_attempts" ("work_unit_id", "created_at", "id");
CREATE INDEX IF NOT EXISTS "delivery_attempts_status_reconciliation_idx" ON "delivery_attempts" ("status", "reconciliation_state", "created_at", "id");
CREATE INDEX IF NOT EXISTS "delivery_attempts_policy_idx" ON "delivery_attempts" ("policy_id", "created_at", "id");

CREATE TABLE IF NOT EXISTS "delivery_change_requests" (
  "id" text PRIMARY KEY,
  "workspace_id" text NOT NULL,
  "project_id" text NOT NULL,
  "task_id" text NOT NULL,
  "delivery_attempt_id" text NOT NULL,
  "provider" text NOT NULL,
  "host" text NOT NULL,
  "provider_repository_id" text NOT NULL,
  "external_id" text NOT NULL,
  "source_ref" text NOT NULL,
  "source_sha" text NOT NULL,
  "target_ref" text NOT NULL,
  "target_sha" text NOT NULL,
  "status" text NOT NULL,
  "head_sha" text NOT NULL,
  "base_sha" text NOT NULL,
  "verification_snapshot_digest" text NOT NULL,
  "review_snapshot_digest" text NOT NULL,
  "reconciliation_state" text NOT NULL,
  "provider_object_digest" text NOT NULL,
  "safe_evidence_json" jsonb NOT NULL,
  "created_by_actor_type" text NOT NULL,
  "created_by_actor_id" text NOT NULL,
  "created_at" timestamp NOT NULL,
  CONSTRAINT "delivery_change_requests_project_workspace_fkey" FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE CASCADE,
  CONSTRAINT "delivery_change_requests_task_project_fkey" FOREIGN KEY ("task_id", "project_id") REFERENCES "tasks"("id", "project_id") ON DELETE RESTRICT,
  CONSTRAINT "delivery_change_requests_attempt_project_fkey" FOREIGN KEY ("delivery_attempt_id", "project_id") REFERENCES "delivery_attempts"("id", "project_id") ON DELETE RESTRICT,
  CONSTRAINT "delivery_change_requests_sha_check" CHECK ("source_sha" ~ '^[a-fA-F0-9]{7,64}$' AND "target_sha" ~ '^[a-fA-F0-9]{7,64}$' AND "head_sha" ~ '^[a-fA-F0-9]{7,64}$' AND "base_sha" ~ '^[a-fA-F0-9]{7,64}$'),
  CONSTRAINT "delivery_change_requests_status_check" CHECK ("status" IN ('draft', 'open', 'closed', 'merged')),
  CONSTRAINT "delivery_change_requests_reconciliation_check" CHECK ("reconciliation_state" IN ('not_required', 'pending', 'reconciling', 'resolved', 'manual'))
);
CREATE UNIQUE INDEX IF NOT EXISTS "delivery_change_requests_attempt_uidx" ON "delivery_change_requests" ("delivery_attempt_id");
CREATE UNIQUE INDEX IF NOT EXISTS "delivery_change_requests_id_project_uidx" ON "delivery_change_requests" ("id", "project_id");
CREATE UNIQUE INDEX IF NOT EXISTS "delivery_change_requests_provider_identity_uidx" ON "delivery_change_requests" ("workspace_id", "provider", "host", "provider_repository_id", "external_id");
CREATE INDEX IF NOT EXISTS "delivery_change_requests_task_created_idx" ON "delivery_change_requests" ("task_id", "created_at", "id");
CREATE INDEX IF NOT EXISTS "delivery_change_requests_reconciliation_idx" ON "delivery_change_requests" ("reconciliation_state", "created_at", "id");

CREATE TABLE IF NOT EXISTS "delivery_attempt_observations" (
  "id" text PRIMARY KEY,
  "workspace_id" text NOT NULL,
  "project_id" text NOT NULL,
  "delivery_attempt_id" text NOT NULL,
  "status" text NOT NULL,
  "reconciliation_state" text NOT NULL,
  "source_sha" text,
  "target_sha" text,
  "external_effect_id" text,
  "safe_evidence_json" jsonb NOT NULL,
  "created_at" timestamp NOT NULL,
  CONSTRAINT "delivery_attempt_observations_project_workspace_fkey" FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE CASCADE,
  CONSTRAINT "delivery_attempt_observations_attempt_project_fkey" FOREIGN KEY ("delivery_attempt_id", "project_id") REFERENCES "delivery_attempts"("id", "project_id") ON DELETE RESTRICT,
  CONSTRAINT "delivery_attempt_observations_effect_workspace_fkey" FOREIGN KEY ("external_effect_id", "workspace_id") REFERENCES "external_effects"("id", "workspace_id") ON DELETE RESTRICT,
  CONSTRAINT "delivery_attempt_observations_status_check" CHECK ("status" IN ('prepared', 'running', 'succeeded', 'failed', 'blocked', 'canceled', 'unknown_reconciliation_required', 'superseded')),
  CONSTRAINT "delivery_attempt_observations_reconciliation_check" CHECK ("reconciliation_state" IN ('not_required', 'pending', 'reconciling', 'resolved', 'manual'))
);
CREATE INDEX IF NOT EXISTS "delivery_attempt_observations_attempt_created_idx" ON "delivery_attempt_observations" ("delivery_attempt_id", "created_at", "id");
CREATE INDEX IF NOT EXISTS "delivery_attempt_observations_effect_created_idx" ON "delivery_attempt_observations" ("external_effect_id", "created_at", "id");

CREATE TABLE IF NOT EXISTS "delivery_change_request_observations" (
  "id" text PRIMARY KEY,
  "workspace_id" text NOT NULL,
  "project_id" text NOT NULL,
  "delivery_change_request_id" text NOT NULL,
  "status" text NOT NULL,
  "reconciliation_state" text NOT NULL,
  "head_sha" text NOT NULL,
  "base_sha" text NOT NULL,
  "provider_object_digest" text NOT NULL,
  "safe_evidence_json" jsonb NOT NULL,
  "created_at" timestamp NOT NULL,
  CONSTRAINT "delivery_change_request_observations_project_workspace_fkey" FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE CASCADE,
  CONSTRAINT "delivery_change_request_observations_request_project_fkey" FOREIGN KEY ("delivery_change_request_id", "project_id") REFERENCES "delivery_change_requests"("id", "project_id") ON DELETE RESTRICT,
  CONSTRAINT "delivery_change_request_observations_status_check" CHECK ("status" IN ('draft', 'open', 'closed', 'merged')),
  CONSTRAINT "delivery_change_request_observations_reconciliation_check" CHECK ("reconciliation_state" IN ('not_required', 'pending', 'reconciling', 'resolved', 'manual')),
  CONSTRAINT "delivery_change_request_observations_sha_check" CHECK ("head_sha" ~ '^[a-fA-F0-9]{7,64}$' AND "base_sha" ~ '^[a-fA-F0-9]{7,64}$')
);
CREATE INDEX IF NOT EXISTS "delivery_change_request_observations_request_created_idx" ON "delivery_change_request_observations" ("delivery_change_request_id", "created_at", "id");

CREATE TABLE IF NOT EXISTS "delivery_attempt_effects" (
  "id" text PRIMARY KEY,
  "workspace_id" text NOT NULL,
  "project_id" text NOT NULL,
  "delivery_attempt_id" text NOT NULL,
  "external_effect_id" text NOT NULL,
  "operation" text NOT NULL,
  "created_at" timestamp NOT NULL,
  CONSTRAINT "delivery_attempt_effects_project_workspace_fkey" FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE CASCADE,
  CONSTRAINT "delivery_attempt_effects_attempt_project_fkey" FOREIGN KEY ("delivery_attempt_id", "project_id") REFERENCES "delivery_attempts"("id", "project_id") ON DELETE RESTRICT,
  CONSTRAINT "delivery_attempt_effects_effect_workspace_fkey" FOREIGN KEY ("external_effect_id", "workspace_id") REFERENCES "external_effects"("id", "workspace_id") ON DELETE RESTRICT
);
CREATE UNIQUE INDEX IF NOT EXISTS "delivery_attempt_effects_attempt_effect_uidx" ON "delivery_attempt_effects" ("delivery_attempt_id", "external_effect_id");
CREATE INDEX IF NOT EXISTS "delivery_attempt_effects_effect_idx" ON "delivery_attempt_effects" ("external_effect_id", "created_at", "id");

CREATE OR REPLACE FUNCTION kitman_reject_delivery_record_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'immutable delivery records cannot be updated or deleted';
END;
$$;
DROP TRIGGER IF EXISTS delivery_policies_immutable_trigger ON delivery_policies;
CREATE TRIGGER delivery_policies_immutable_trigger BEFORE UPDATE OR DELETE ON delivery_policies FOR EACH ROW EXECUTE FUNCTION kitman_reject_delivery_record_mutation();
DROP TRIGGER IF EXISTS delivery_attempts_immutable_trigger ON delivery_attempts;
CREATE TRIGGER delivery_attempts_immutable_trigger BEFORE UPDATE OR DELETE ON delivery_attempts FOR EACH ROW EXECUTE FUNCTION kitman_reject_delivery_record_mutation();
DROP TRIGGER IF EXISTS delivery_change_requests_immutable_trigger ON delivery_change_requests;
CREATE TRIGGER delivery_change_requests_immutable_trigger BEFORE UPDATE OR DELETE ON delivery_change_requests FOR EACH ROW EXECUTE FUNCTION kitman_reject_delivery_record_mutation();
DROP TRIGGER IF EXISTS delivery_attempt_effects_immutable_trigger ON delivery_attempt_effects;
CREATE TRIGGER delivery_attempt_effects_immutable_trigger BEFORE UPDATE OR DELETE ON delivery_attempt_effects FOR EACH ROW EXECUTE FUNCTION kitman_reject_delivery_record_mutation();
DROP TRIGGER IF EXISTS delivery_attempt_observations_immutable_trigger ON delivery_attempt_observations;
CREATE TRIGGER delivery_attempt_observations_immutable_trigger BEFORE UPDATE OR DELETE ON delivery_attempt_observations FOR EACH ROW EXECUTE FUNCTION kitman_reject_delivery_record_mutation();
DROP TRIGGER IF EXISTS delivery_change_request_observations_immutable_trigger ON delivery_change_request_observations;
CREATE TRIGGER delivery_change_request_observations_immutable_trigger BEFORE UPDATE OR DELETE ON delivery_change_request_observations FOR EACH ROW EXECUTE FUNCTION kitman_reject_delivery_record_mutation();

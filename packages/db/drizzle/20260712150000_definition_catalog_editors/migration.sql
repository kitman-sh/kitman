CREATE TABLE IF NOT EXISTS "agent_definition_aliases" (
  "id" text PRIMARY KEY,
  "agent_definition_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "alias" text NOT NULL,
  "version" integer NOT NULL,
  "version_digest" text NOT NULL,
  "activated_at" timestamp DEFAULT now() NOT NULL,
  "activated_by_actor_type" text NOT NULL,
  "activated_by_actor_id" text NOT NULL,
  "resource_version" integer DEFAULT 1 NOT NULL,
  CONSTRAINT "agent_definition_aliases_definition_workspace_fkey" FOREIGN KEY ("agent_definition_id", "workspace_id") REFERENCES "agent_definitions"("id", "workspace_id") ON DELETE restrict ON UPDATE no action,
  CONSTRAINT "agent_definition_aliases_version_fkey" FOREIGN KEY ("agent_definition_id", "version") REFERENCES "agent_definition_versions"("agent_definition_id", "version") ON DELETE restrict ON UPDATE no action,
  CONSTRAINT "agent_definition_aliases_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE restrict ON UPDATE no action,
  CONSTRAINT "agent_definition_aliases_alias_check" CHECK ("alias" ~ '^[a-z][a-z0-9_-]{0,63}$'),
  CONSTRAINT "agent_definition_aliases_digest_check" CHECK ("version_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "agent_definition_aliases_resource_version_check" CHECK ("resource_version" > 0)
);
CREATE INDEX IF NOT EXISTS "agent_definition_aliases_workspace_alias_idx" ON "agent_definition_aliases" USING btree ("workspace_id", "alias");
CREATE INDEX IF NOT EXISTS "agent_definition_aliases_definition_idx" ON "agent_definition_aliases" USING btree ("agent_definition_id");
CREATE UNIQUE INDEX IF NOT EXISTS "agent_definition_aliases_definition_alias_uidx" ON "agent_definition_aliases" USING btree ("agent_definition_id", "alias");

CREATE TABLE IF NOT EXISTS "agent_definition_activations" (
  "id" text PRIMARY KEY,
  "agent_definition_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "alias" text NOT NULL,
  "from_version" integer,
  "to_version" integer NOT NULL,
  "kind" text NOT NULL,
  "expected_alias_resource_version" integer NOT NULL,
  "resource_version" integer NOT NULL,
  "from_digest" text,
  "to_digest" text NOT NULL,
  "idempotency_key" text,
  "request_digest" text NOT NULL,
  "actor_type" text NOT NULL,
  "actor_id" text NOT NULL,
  "delegated_by_user_id" text,
  "reason" text,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "agent_definition_activations_definition_workspace_fkey" FOREIGN KEY ("agent_definition_id", "workspace_id") REFERENCES "agent_definitions"("id", "workspace_id") ON DELETE restrict ON UPDATE no action,
  CONSTRAINT "agent_definition_activations_to_version_fkey" FOREIGN KEY ("agent_definition_id", "to_version") REFERENCES "agent_definition_versions"("agent_definition_id", "version") ON DELETE restrict ON UPDATE no action,
  CONSTRAINT "agent_definition_activations_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE restrict ON UPDATE no action,
  CONSTRAINT "agent_definition_activations_kind_check" CHECK ("kind" IN ('activate', 'rollback')),
  CONSTRAINT "agent_definition_activations_expected_check" CHECK ("expected_alias_resource_version" >= 0),
  CONSTRAINT "agent_definition_activations_resource_check" CHECK ("resource_version" > 0),
  CONSTRAINT "agent_definition_activations_to_digest_check" CHECK ("to_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "agent_definition_activations_from_digest_check" CHECK ("from_digest" IS NULL OR "from_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "agent_definition_activations_request_digest_check" CHECK ("request_digest" ~ '^[a-f0-9]{64}$')
);
CREATE INDEX IF NOT EXISTS "agent_definition_activations_definition_created_idx" ON "agent_definition_activations" USING btree ("agent_definition_id", "created_at", "id");
CREATE INDEX IF NOT EXISTS "agent_definition_activations_workspace_created_idx" ON "agent_definition_activations" USING btree ("workspace_id", "created_at", "id");
CREATE UNIQUE INDEX IF NOT EXISTS "agent_definition_activations_idempotency_uidx" ON "agent_definition_activations" USING btree ("agent_definition_id", "alias", "idempotency_key") WHERE "idempotency_key" IS NOT NULL;

DROP TRIGGER IF EXISTS agent_definition_activations_immutable_trg ON "agent_definition_activations";
CREATE TRIGGER agent_definition_activations_immutable_trg BEFORE UPDATE OR DELETE ON "agent_definition_activations" FOR EACH ROW EXECUTE FUNCTION kitman_reject_immutable_mutation();

CREATE TABLE IF NOT EXISTS "definition_proposal_candidates" (
  "id" text PRIMARY KEY,
  "proposal_id" text NOT NULL,
  "revision_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "kind" text NOT NULL,
  "target_id" text,
  "base_version" integer,
  "base_digest" text,
  "candidate_version" integer,
  "candidate_digest" text NOT NULL,
  "definition_json" jsonb NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "definition_proposal_candidates_proposal_fkey" FOREIGN KEY ("proposal_id") REFERENCES "proposals"("id") ON DELETE restrict ON UPDATE no action,
  CONSTRAINT "definition_proposal_candidates_revision_fkey" FOREIGN KEY ("revision_id") REFERENCES "proposal_revisions"("id") ON DELETE restrict ON UPDATE no action,
  CONSTRAINT "definition_proposal_candidates_scope_project_fkey" FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE restrict ON UPDATE no action,
  CONSTRAINT "definition_proposal_candidates_digest_check" CHECK ("candidate_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "definition_proposal_candidates_base_digest_check" CHECK ("base_digest" IS NULL OR "base_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "definition_proposal_candidates_kind_check" CHECK ("kind" IN ('loop', 'agent_definition')),
  CONSTRAINT "definition_proposal_candidates_version_check" CHECK ("base_version" IS NULL OR "base_version" > 0),
  CONSTRAINT "definition_proposal_candidates_candidate_version_check" CHECK ("candidate_version" IS NULL OR "candidate_version" > 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS "definition_proposal_candidates_revision_uidx" ON "definition_proposal_candidates" USING btree ("revision_id");
CREATE INDEX IF NOT EXISTS "definition_proposal_candidates_proposal_idx" ON "definition_proposal_candidates" USING btree ("proposal_id", "created_at", "id");
CREATE INDEX IF NOT EXISTS "definition_proposal_candidates_target_idx" ON "definition_proposal_candidates" USING btree ("kind", "target_id", "created_at", "id");

DROP TRIGGER IF EXISTS definition_proposal_candidates_immutable_trg ON "definition_proposal_candidates";
CREATE TRIGGER definition_proposal_candidates_immutable_trg BEFORE UPDATE OR DELETE ON "definition_proposal_candidates" FOR EACH ROW EXECUTE FUNCTION kitman_reject_immutable_mutation();

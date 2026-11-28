DROP TABLE IF EXISTS "agent_definition_activations" CASCADE;
DROP TABLE IF EXISTS "agent_definition_aliases" CASCADE;
DROP TABLE IF EXISTS "agent_definition_versions" CASCADE;
DROP TABLE IF EXISTS "agent_definitions" CASCADE;

CREATE TABLE "agent_personas" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text REFERENCES "projects"("id") ON DELETE RESTRICT,
  "name" text NOT NULL,
  "slug" text NOT NULL,
  "current_version" integer,
  "status" text DEFAULT 'draft' NOT NULL,
  "created_by_actor_type" text NOT NULL,
  "created_by_actor_id" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "agent_personas_id_workspace_uidx" UNIQUE("id", "workspace_id"),
  CONSTRAINT "agent_personas_workspace_scope_slug_uidx" UNIQUE("workspace_id", "project_id", "slug")
);
CREATE INDEX "agent_personas_workspace_status_idx" ON "agent_personas" ("workspace_id", "status", "updated_at", "id");

CREATE TABLE "agent_versions" (
  "id" text PRIMARY KEY NOT NULL,
  "agent_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text REFERENCES "projects"("id") ON DELETE RESTRICT,
  "version" integer NOT NULL,
  "status" text DEFAULT 'draft' NOT NULL,
  "name" text NOT NULL,
  "description" text,
  "purpose" text NOT NULL,
  "role_instructions" text NOT NULL,
  "input_schema_json" jsonb NOT NULL,
  "output_schema_json" jsonb NOT NULL,
  "kits_json" jsonb NOT NULL,
  "skills_json" jsonb NOT NULL,
  "tools_json" jsonb NOT NULL,
  "harness_json" jsonb NOT NULL,
  "model_json" jsonb,
  "agent_environment_json" jsonb NOT NULL,
  "development_environment_json" jsonb,
  "sandbox_policy_json" jsonb NOT NULL,
  "authority_json" jsonb NOT NULL,
  "budget_json" jsonb NOT NULL,
  "retry_json" jsonb NOT NULL,
  "timeout_json" jsonb NOT NULL,
  "concurrency_json" jsonb NOT NULL,
  "retention_json" jsonb NOT NULL,
  "evidence_json" jsonb NOT NULL,
  "provider_quota_policies_json" jsonb NOT NULL,
  "memory_json" jsonb NOT NULL,
  "provenance_json" jsonb NOT NULL,
  "digest" text NOT NULL,
  "created_by_actor_type" text NOT NULL,
  "created_by_actor_id" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "published_at" timestamp,
  "deprecated_at" timestamp,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "agent_versions_agent_version_uidx" UNIQUE("agent_id", "version"),
  CONSTRAINT "agent_versions_agent_digest_uidx" UNIQUE("agent_id", "digest"),
  CONSTRAINT "agent_versions_version_positive_chk" CHECK ("version" > 0),
  CONSTRAINT "agent_versions_digest_sha256_chk" CHECK ("digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "agent_versions_agent_workspace_fkey"
    FOREIGN KEY ("agent_id", "workspace_id") REFERENCES "agent_personas"("id", "workspace_id") ON DELETE RESTRICT
);
CREATE INDEX "agent_versions_workspace_status_idx" ON "agent_versions" ("workspace_id", "status", "created_at", "id");
CREATE INDEX "agent_versions_project_idx" ON "agent_versions" ("project_id");

CREATE TABLE "agent_aliases" (
  "id" text PRIMARY KEY NOT NULL,
  "agent_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text REFERENCES "projects"("id") ON DELETE RESTRICT,
  "alias" text NOT NULL,
  "version" integer NOT NULL,
  "version_digest" text NOT NULL,
  "activated_at" timestamp DEFAULT now() NOT NULL,
  "activated_by_actor_type" text NOT NULL,
  "activated_by_actor_id" text NOT NULL,
  "resource_version" integer DEFAULT 1 NOT NULL,
  CONSTRAINT "agent_aliases_agent_alias_uidx" UNIQUE("agent_id", "alias"),
  CONSTRAINT "agent_aliases_agent_workspace_fkey"
    FOREIGN KEY ("agent_id", "workspace_id") REFERENCES "agent_personas"("id", "workspace_id") ON DELETE RESTRICT,
  CONSTRAINT "agent_aliases_version_fkey"
    FOREIGN KEY ("agent_id", "version") REFERENCES "agent_versions"("agent_id", "version") ON DELETE RESTRICT,
  CONSTRAINT "agent_aliases_alias_check" CHECK ("alias" ~ '^[a-z][a-z0-9_-]{0,63}$'),
  CONSTRAINT "agent_aliases_digest_check" CHECK ("version_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "agent_aliases_resource_version_check" CHECK ("resource_version" > 0)
);
CREATE INDEX "agent_aliases_workspace_alias_idx" ON "agent_aliases" ("workspace_id", "alias");
CREATE INDEX "agent_aliases_agent_idx" ON "agent_aliases" ("agent_id");

CREATE TABLE "agent_activations" (
  "id" text PRIMARY KEY NOT NULL,
  "agent_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text REFERENCES "projects"("id") ON DELETE RESTRICT,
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
  CONSTRAINT "agent_activations_agent_workspace_fkey"
    FOREIGN KEY ("agent_id", "workspace_id") REFERENCES "agent_personas"("id", "workspace_id") ON DELETE RESTRICT,
  CONSTRAINT "agent_activations_to_version_fkey"
    FOREIGN KEY ("agent_id", "to_version") REFERENCES "agent_versions"("agent_id", "version") ON DELETE RESTRICT,
  CONSTRAINT "agent_activations_kind_check" CHECK ("kind" IN ('activate', 'rollback')),
  CONSTRAINT "agent_activations_expected_check" CHECK ("expected_alias_resource_version" >= 0),
  CONSTRAINT "agent_activations_resource_check" CHECK ("resource_version" > 0),
  CONSTRAINT "agent_activations_to_digest_check" CHECK ("to_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "agent_activations_from_digest_check" CHECK ("from_digest" IS NULL OR "from_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "agent_activations_request_digest_check" CHECK ("request_digest" ~ '^[a-f0-9]{64}$')
);
CREATE INDEX "agent_activations_agent_created_idx" ON "agent_activations" ("agent_id", "created_at", "id");
CREATE INDEX "agent_activations_workspace_created_idx" ON "agent_activations" ("workspace_id", "created_at", "id");
CREATE UNIQUE INDEX "agent_activations_idempotency_uidx"
  ON "agent_activations" ("agent_id", "alias", "idempotency_key")
  WHERE "idempotency_key" IS NOT NULL;

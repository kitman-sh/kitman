CREATE TABLE IF NOT EXISTS "loops" (
  "id" text PRIMARY KEY,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "slug" text NOT NULL,
  "name" text NOT NULL,
  "description" text,
  "status" text DEFAULT 'draft' NOT NULL,
  "created_by_actor_type" text NOT NULL,
  "created_by_actor_id" text NOT NULL,
  "delegated_by_user_id" text,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "loops_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT,
  CONSTRAINT "loops_id_workspace_id_key" UNIQUE ("id", "workspace_id"),
  CONSTRAINT "loops_status_check" CHECK ("status" IN ('draft', 'active', 'disabled', 'archived'))
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "loops_workspace_project_slug_uidx" ON "loops" ("workspace_id", "project_id", "slug");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "loops_workspace_slug_global_uidx" ON "loops" ("workspace_id", "slug") WHERE "project_id" IS NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loops_workspace_status_updated_idx" ON "loops" ("workspace_id", "status", "updated_at", "id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loops_project_status_updated_idx" ON "loops" ("project_id", "status", "updated_at", "id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loops_project_id_idx" ON "loops" ("project_id");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "loop_versions" (
  "id" text PRIMARY KEY,
  "loop_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "version" integer NOT NULL,
  "status" text DEFAULT 'published' NOT NULL,
  "definition_json" jsonb NOT NULL,
  "definition_digest" text NOT NULL,
  "idempotency_key" text,
  "request_digest" text,
  "source_mode" text NOT NULL,
  "source_json" jsonb NOT NULL,
  "metadata_json" jsonb DEFAULT '{}' NOT NULL,
  "created_by_actor_type" text NOT NULL,
  "created_by_actor_id" text NOT NULL,
  "delegated_by_user_id" text,
  "published_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "loop_versions_loop_workspace_fkey" FOREIGN KEY ("loop_id", "workspace_id") REFERENCES "loops"("id", "workspace_id") ON DELETE RESTRICT,
  CONSTRAINT "loop_versions_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT,
  CONSTRAINT "loop_versions_id_loop_id_key" UNIQUE ("id", "loop_id"),
  CONSTRAINT "loop_versions_version_check" CHECK ("version" > 0),
  CONSTRAINT "loop_versions_definition_digest_check" CHECK ("definition_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "loop_versions_request_digest_check" CHECK ("request_digest" IS NULL OR "request_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "loop_versions_source_mode_check" CHECK ("source_mode" IN ('direct', 'git_backed') AND jsonb_typeof("source_json") = 'object' AND "source_json"->>'mode' = "source_mode")
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "loop_versions_loop_version_uidx" ON "loop_versions" ("loop_id", "version");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "loop_versions_loop_digest_uidx" ON "loop_versions" ("loop_id", "definition_digest");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "loop_versions_workspace_idempotency_uidx" ON "loop_versions" ("workspace_id", "idempotency_key") WHERE "idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_versions_workspace_status_created_idx" ON "loop_versions" ("workspace_id", "status", "created_at", "id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_versions_loop_id_idx" ON "loop_versions" ("loop_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_versions_project_id_idx" ON "loop_versions" ("project_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_versions_definition_digest_idx" ON "loop_versions" ("definition_digest");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "step_snapshots" (
  "id" text PRIMARY KEY,
  "loop_id" text NOT NULL,
  "loop_version_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "step_key" text NOT NULL,
  "sequence" integer NOT NULL,
  "title" text NOT NULL,
  "required" boolean DEFAULT true NOT NULL,
  "depends_on_json" jsonb DEFAULT '[]' NOT NULL,
  "implementation_kind" text NOT NULL,
  "implementation_json" jsonb NOT NULL,
  "input_schema_json" jsonb NOT NULL,
  "output_schema_json" jsonb NOT NULL,
  "input_bindings_json" jsonb DEFAULT '[]' NOT NULL,
  "output_refs_json" jsonb DEFAULT '[]' NOT NULL,
  "allowed_capabilities_json" jsonb DEFAULT '[]' NOT NULL,
  "retry_policy_json" jsonb NOT NULL,
  "timeout_policy_json" jsonb NOT NULL,
  "metadata_json" jsonb DEFAULT '{}' NOT NULL,
  "step_digest" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "step_snapshots_version_loop_fkey" FOREIGN KEY ("loop_version_id", "loop_id") REFERENCES "loop_versions"("id", "loop_id") ON DELETE RESTRICT,
  CONSTRAINT "step_snapshots_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT,
  CONSTRAINT "step_snapshots_id_version_key" UNIQUE ("id", "loop_version_id"),
  CONSTRAINT "step_snapshots_version_key_uidx" UNIQUE ("loop_version_id", "step_key"),
  CONSTRAINT "step_snapshots_version_sequence_uidx" UNIQUE ("loop_version_id", "sequence"),
  CONSTRAINT "step_snapshots_sequence_check" CHECK ("sequence" > 0),
  CONSTRAINT "step_snapshots_step_digest_check" CHECK ("step_digest" ~ '^[a-f0-9]{64}$')
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "step_snapshots_loop_version_sequence_idx" ON "step_snapshots" ("loop_version_id", "sequence", "id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "step_snapshots_loop_id_idx" ON "step_snapshots" ("loop_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "step_snapshots_workspace_id_idx" ON "step_snapshots" ("workspace_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "step_snapshots_project_id_idx" ON "step_snapshots" ("project_id");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "resolved_primitive_graphs" (
  "id" text PRIMARY KEY,
  "loop_id" text NOT NULL,
  "loop_version_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "graph_version" integer DEFAULT 1 NOT NULL,
  "graph_json" jsonb NOT NULL,
  "graph_digest" text NOT NULL,
  "resolver_version" text NOT NULL,
  "provenance_json" jsonb DEFAULT '{}' NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "resolved_primitive_graphs_version_loop_fkey" FOREIGN KEY ("loop_version_id", "loop_id") REFERENCES "loop_versions"("id", "loop_id") ON DELETE RESTRICT,
  CONSTRAINT "resolved_primitive_graphs_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT,
  CONSTRAINT "resolved_primitive_graphs_id_version_key" UNIQUE ("id", "loop_version_id"),
  CONSTRAINT "resolved_primitive_graphs_version_uidx" UNIQUE ("loop_version_id", "graph_version"),
  CONSTRAINT "resolved_primitive_graphs_version_digest_uidx" UNIQUE ("loop_version_id", "graph_digest"),
  CONSTRAINT "resolved_primitive_graphs_version_check" CHECK ("graph_version" > 0),
  CONSTRAINT "resolved_primitive_graphs_digest_check" CHECK ("graph_digest" ~ '^[a-f0-9]{64}$')
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "resolved_primitive_graphs_loop_id_idx" ON "resolved_primitive_graphs" ("loop_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "resolved_primitive_graphs_workspace_id_idx" ON "resolved_primitive_graphs" ("workspace_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "resolved_primitive_graphs_project_id_idx" ON "resolved_primitive_graphs" ("project_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "resolved_primitive_graphs_digest_idx" ON "resolved_primitive_graphs" ("graph_digest");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "loop_registrations" (
  "id" text PRIMARY KEY,
  "loop_id" text NOT NULL,
  "loop_version_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "registration_kind" text NOT NULL,
  "source_mode" text NOT NULL,
  "source_json" jsonb NOT NULL,
  "source_digest" text NOT NULL,
  "definition_digest" text NOT NULL,
  "graph_digest" text NOT NULL,
  "package_metadata_json" jsonb DEFAULT '[]' NOT NULL,
  "schema_snapshot_json" jsonb DEFAULT '[]' NOT NULL,
  "runner_requirements_json" jsonb DEFAULT '{}' NOT NULL,
  "bundle_metadata_json" jsonb DEFAULT '{}' NOT NULL,
  "registered_by_actor_type" text NOT NULL,
  "registered_by_actor_id" text NOT NULL,
  "delegated_by_user_id" text,
  "imported_from_bundle_digest" text,
  "supersedes_registration_id" text,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "loop_registrations_version_loop_fkey" FOREIGN KEY ("loop_version_id", "loop_id") REFERENCES "loop_versions"("id", "loop_id") ON DELETE RESTRICT,
  CONSTRAINT "loop_registrations_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT,
  CONSTRAINT "loop_registrations_supersedes_fkey" FOREIGN KEY ("supersedes_registration_id") REFERENCES "loop_registrations"("id") ON DELETE RESTRICT,
  CONSTRAINT "loop_registrations_source_digest_check" CHECK ("source_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "loop_registrations_definition_digest_check" CHECK ("definition_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "loop_registrations_graph_digest_check" CHECK ("graph_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "loop_registrations_source_mode_check" CHECK ("source_mode" IN ('direct', 'git_backed') AND jsonb_typeof("source_json") = 'object' AND "source_json"->>'mode' = "source_mode")
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "loop_registrations_version_source_kind_uidx" ON "loop_registrations" ("loop_version_id", "source_digest", "registration_kind");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_registrations_workspace_created_idx" ON "loop_registrations" ("workspace_id", "created_at", "id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_registrations_loop_version_idx" ON "loop_registrations" ("loop_version_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_registrations_source_digest_idx" ON "loop_registrations" ("source_digest");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_registrations_definition_digest_idx" ON "loop_registrations" ("definition_digest");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_registrations_graph_digest_idx" ON "loop_registrations" ("graph_digest");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "loop_version_aliases" (
  "id" text PRIMARY KEY,
  "loop_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "alias" text NOT NULL,
  "alias_kind" text DEFAULT 'custom' NOT NULL,
  "version_id" text NOT NULL,
  "version_digest" text NOT NULL,
  "activated_at" timestamp DEFAULT now() NOT NULL,
  "activated_by_actor_type" text NOT NULL,
  "activated_by_actor_id" text NOT NULL,
  "resource_version" integer DEFAULT 1 NOT NULL,
  CONSTRAINT "loop_version_aliases_loop_workspace_fkey" FOREIGN KEY ("loop_id", "workspace_id") REFERENCES "loops"("id", "workspace_id") ON DELETE RESTRICT,
  CONSTRAINT "loop_version_aliases_version_loop_fkey" FOREIGN KEY ("version_id", "loop_id") REFERENCES "loop_versions"("id", "loop_id") ON DELETE RESTRICT,
  CONSTRAINT "loop_version_aliases_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT,
  CONSTRAINT "loop_version_aliases_alias_check" CHECK ("alias" ~ '^[a-z][a-z0-9_-]{0,63}$'),
  CONSTRAINT "loop_version_aliases_digest_check" CHECK ("version_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "loop_version_aliases_resource_version_check" CHECK ("resource_version" > 0)
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "loop_version_aliases_loop_alias_uidx" ON "loop_version_aliases" ("loop_id", "alias");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_version_aliases_workspace_idx" ON "loop_version_aliases" ("workspace_id", "alias");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_version_aliases_version_id_idx" ON "loop_version_aliases" ("version_id");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "loop_activations" (
  "id" text PRIMARY KEY,
  "loop_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "alias" text NOT NULL,
  "from_version_id" text,
  "to_version_id" text NOT NULL,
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
  CONSTRAINT "loop_activations_loop_workspace_fkey" FOREIGN KEY ("loop_id", "workspace_id") REFERENCES "loops"("id", "workspace_id") ON DELETE RESTRICT,
  CONSTRAINT "loop_activations_from_version_fkey" FOREIGN KEY ("from_version_id", "loop_id") REFERENCES "loop_versions"("id", "loop_id") ON DELETE RESTRICT,
  CONSTRAINT "loop_activations_to_version_fkey" FOREIGN KEY ("to_version_id", "loop_id") REFERENCES "loop_versions"("id", "loop_id") ON DELETE RESTRICT,
  CONSTRAINT "loop_activations_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT,
  CONSTRAINT "loop_activations_alias_check" CHECK ("alias" ~ '^[a-z][a-z0-9_-]{0,63}$'),
  CONSTRAINT "loop_activations_kind_check" CHECK ("kind" IN ('publish', 'activate', 'rollback', 'deprecate', 'disable')),
  CONSTRAINT "loop_activations_expected_resource_version_check" CHECK ("expected_alias_resource_version" >= 0),
  CONSTRAINT "loop_activations_resource_version_check" CHECK ("resource_version" > 0),
  CONSTRAINT "loop_activations_to_digest_check" CHECK ("to_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "loop_activations_from_digest_check" CHECK ("from_digest" IS NULL OR "from_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "loop_activations_id_loop_key" UNIQUE ("id", "loop_id")
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "loop_activations_idempotency_uidx" ON "loop_activations" ("loop_id", "alias", "idempotency_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_activations_loop_created_idx" ON "loop_activations" ("loop_id", "created_at", "id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_activations_to_version_idx" ON "loop_activations" ("to_version_id");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "loop_version_governance" (
  "id" text PRIMARY KEY,
  "loop_id" text NOT NULL,
  "loop_version_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "proposal_id" text,
  "revision" integer,
  "checks_json" jsonb DEFAULT '{}' NOT NULL,
  "risk_level" text NOT NULL,
  "approved_by_actor_type" text,
  "approved_by_actor_id" text,
  "policy_digest" text,
  "applied_by_actor_type" text NOT NULL,
  "applied_by_actor_id" text NOT NULL,
  "delegated_by_user_id" text,
  "activation_id" text,
  "application_result" text NOT NULL,
  "revert_of_governance_id" text,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "loop_version_governance_version_loop_fkey" FOREIGN KEY ("loop_version_id", "loop_id") REFERENCES "loop_versions"("id", "loop_id") ON DELETE RESTRICT,
  CONSTRAINT "loop_version_governance_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT,
  CONSTRAINT "loop_version_governance_revert_fkey" FOREIGN KEY ("revert_of_governance_id") REFERENCES "loop_version_governance"("id") ON DELETE RESTRICT,
  CONSTRAINT "loop_version_governance_activation_fkey" FOREIGN KEY ("activation_id", "loop_id") REFERENCES "loop_activations"("id", "loop_id") ON DELETE RESTRICT,
  CONSTRAINT "loop_version_governance_risk_check" CHECK ("risk_level" IN ('low', 'medium', 'high')),
  CONSTRAINT "loop_version_governance_result_check" CHECK ("application_result" IN ('published', 'activated', 'rolled_back', 'rejected')),
  CONSTRAINT "loop_version_governance_revision_check" CHECK ("revision" IS NULL OR "revision" > 0),
  CONSTRAINT "loop_version_governance_policy_digest_check" CHECK ("policy_digest" IS NULL OR "policy_digest" ~ '^[a-f0-9]{64}$')
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_version_governance_version_idx" ON "loop_version_governance" ("loop_version_id", "created_at", "id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_version_governance_proposal_idx" ON "loop_version_governance" ("proposal_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_version_governance_activation_idx" ON "loop_version_governance" ("activation_id");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "loop_catalog_events" (
  "id" text PRIMARY KEY,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "loop_id" text NOT NULL,
  "loop_version_id" text,
  "activation_id" text,
  "kind" text NOT NULL,
  "payload_json" jsonb DEFAULT '{}' NOT NULL,
  "actor_type" text NOT NULL,
  "actor_id" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "loop_catalog_events_version_loop_fkey" FOREIGN KEY ("loop_version_id", "loop_id") REFERENCES "loop_versions"("id", "loop_id") ON DELETE RESTRICT,
  CONSTRAINT "loop_catalog_events_activation_loop_fkey" FOREIGN KEY ("activation_id", "loop_id") REFERENCES "loop_activations"("id", "loop_id") ON DELETE RESTRICT,
  CONSTRAINT "loop_catalog_events_kind_check" CHECK ("kind" IN ('published', 'activated', 'rolled_back'))
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_catalog_events_loop_created_idx" ON "loop_catalog_events" ("loop_id", "created_at", "id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_catalog_events_version_idx" ON "loop_catalog_events" ("loop_version_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_catalog_events_activation_idx" ON "loop_catalog_events" ("activation_id");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "loop_catalog_outbox" (
  "id" text PRIMARY KEY,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "loop_id" text NOT NULL,
  "event_id" text NOT NULL,
  "effect_key" text NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "payload_json" jsonb DEFAULT '{}' NOT NULL,
  "available_at" timestamp DEFAULT now() NOT NULL,
  "delivered_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "loop_catalog_outbox_event_fkey" FOREIGN KEY ("event_id") REFERENCES "loop_catalog_events"("id") ON DELETE RESTRICT,
  CONSTRAINT "loop_catalog_outbox_status_check" CHECK ("status" IN ('pending', 'delivered', 'failed'))
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "loop_catalog_outbox_effect_key_uidx" ON "loop_catalog_outbox" ("effect_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_catalog_outbox_pending_idx" ON "loop_catalog_outbox" ("status", "available_at", "created_at", "id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_catalog_outbox_loop_idx" ON "loop_catalog_outbox" ("loop_id", "created_at", "id");--> statement-breakpoint

ALTER TABLE "loop_bundle_artifacts" ADD COLUMN IF NOT EXISTS "loop_id" text;--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts" ADD COLUMN IF NOT EXISTS "loop_version_id" text;--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts" ADD COLUMN IF NOT EXISTS "registration_id" text;--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts" ADD COLUMN IF NOT EXISTS "imported_from_bundle_digest" text;--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts" ADD COLUMN IF NOT EXISTS "parent_artifact_id" text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_bundle_artifacts_loop_version_idx" ON "loop_bundle_artifacts" ("loop_version_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_bundle_artifacts_registration_id_idx" ON "loop_bundle_artifacts" ("registration_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "loop_bundle_artifacts_workspace_direction_digest_uidx" ON "loop_bundle_artifacts" ("workspace_id", "direction", "bundle_sha256");--> statement-breakpoint

ALTER TABLE "workflows" DROP CONSTRAINT IF EXISTS "workflows_project_id_projects_id_fkey";--> statement-breakpoint
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "workflow_steps" DROP CONSTRAINT IF EXISTS "workflow_steps_project_id_projects_id_fkey";--> statement-breakpoint
ALTER TABLE "workflow_steps" ADD CONSTRAINT "workflow_steps_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "workflow_steps" DROP CONSTRAINT IF EXISTS "workflow_steps_workflow_id_workflows_id_fkey";--> statement-breakpoint
ALTER TABLE "workflow_steps" DROP CONSTRAINT IF EXISTS "workflow_steps_workflow_project_fkey";--> statement-breakpoint
ALTER TABLE "workflow_steps" DROP CONSTRAINT IF EXISTS "workflow_steps_workflow_version_fkey";--> statement-breakpoint
ALTER TABLE "workflow_steps" ADD CONSTRAINT "workflow_steps_workflow_id_workflows_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "workflow_steps" ADD CONSTRAINT "workflow_steps_workflow_project_fkey" FOREIGN KEY ("workflow_id","project_id") REFERENCES "workflows"("id","project_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "workflow_steps" ADD CONSTRAINT "workflow_steps_workflow_version_fkey" FOREIGN KEY ("workflow_id","workflow_version") REFERENCES "workflows"("id","version") ON DELETE RESTRICT;--> statement-breakpoint

ALTER TABLE "loop_registration_snapshots" DROP CONSTRAINT IF EXISTS "loop_registration_snapshots_project_id_projects_id_fkey";--> statement-breakpoint
ALTER TABLE "loop_registration_snapshots" ADD CONSTRAINT "loop_registration_snapshots_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_registration_snapshots" DROP CONSTRAINT IF EXISTS "loop_registration_snapshots_workflow_id_workflows_id_fkey";--> statement-breakpoint
ALTER TABLE "loop_registration_snapshots" DROP CONSTRAINT IF EXISTS "loop_registration_snapshots_workflow_workspace_fkey";--> statement-breakpoint
ALTER TABLE "loop_registration_snapshots" DROP CONSTRAINT IF EXISTS "loop_registration_snapshots_workflow_project_fkey";--> statement-breakpoint
ALTER TABLE "loop_registration_snapshots" DROP CONSTRAINT IF EXISTS "loop_registration_snapshots_workflow_version_fkey";--> statement-breakpoint
ALTER TABLE "loop_registration_snapshots" ADD CONSTRAINT "loop_registration_snapshots_workflow_id_workflows_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_registration_snapshots" ADD CONSTRAINT "loop_registration_snapshots_workflow_workspace_fkey" FOREIGN KEY ("workflow_id","workspace_id") REFERENCES "workflows"("id","workspace_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_registration_snapshots" ADD CONSTRAINT "loop_registration_snapshots_workflow_project_fkey" FOREIGN KEY ("workflow_id","project_id") REFERENCES "workflows"("id","project_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_registration_snapshots" ADD CONSTRAINT "loop_registration_snapshots_workflow_version_fkey" FOREIGN KEY ("workflow_id","workflow_version") REFERENCES "workflows"("id","version") ON DELETE RESTRICT;--> statement-breakpoint

ALTER TABLE "loop_package_versions" DROP CONSTRAINT IF EXISTS "loop_package_versions_project_id_projects_id_fkey";--> statement-breakpoint
ALTER TABLE "loop_package_versions" ADD CONSTRAINT "loop_package_versions_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_package_versions" DROP CONSTRAINT IF EXISTS "loop_package_versions_workflow_id_workflows_id_fkey";--> statement-breakpoint
ALTER TABLE "loop_package_versions" DROP CONSTRAINT IF EXISTS "loop_package_versions_registration_workflow_version_fkey";--> statement-breakpoint
ALTER TABLE "loop_package_versions" DROP CONSTRAINT IF EXISTS "loop_package_versions_workflow_workspace_fkey";--> statement-breakpoint
ALTER TABLE "loop_package_versions" DROP CONSTRAINT IF EXISTS "loop_package_versions_workflow_project_fkey";--> statement-breakpoint
ALTER TABLE "loop_package_versions" DROP CONSTRAINT IF EXISTS "loop_package_versions_workflow_version_fkey";--> statement-breakpoint
ALTER TABLE "loop_package_versions" ADD CONSTRAINT "loop_package_versions_workflow_id_workflows_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_package_versions" ADD CONSTRAINT "loop_package_versions_registration_workflow_version_fkey" FOREIGN KEY ("registration_snapshot_id","workflow_id","workflow_version") REFERENCES "loop_registration_snapshots"("id","workflow_id","workflow_version") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_package_versions" ADD CONSTRAINT "loop_package_versions_workflow_workspace_fkey" FOREIGN KEY ("workflow_id","workspace_id") REFERENCES "workflows"("id","workspace_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_package_versions" ADD CONSTRAINT "loop_package_versions_workflow_project_fkey" FOREIGN KEY ("workflow_id","project_id") REFERENCES "workflows"("id","project_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_package_versions" ADD CONSTRAINT "loop_package_versions_workflow_version_fkey" FOREIGN KEY ("workflow_id","workflow_version") REFERENCES "workflows"("id","version") ON DELETE RESTRICT;--> statement-breakpoint

ALTER TABLE "loop_bundle_artifacts" DROP CONSTRAINT IF EXISTS "loop_bundle_artifacts_project_id_projects_id_fkey";--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts" ADD CONSTRAINT "loop_bundle_artifacts_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts" DROP CONSTRAINT IF EXISTS "loop_bundle_artifacts_registration_workflow_version_fkey";--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts" DROP CONSTRAINT IF EXISTS "loop_bundle_artifacts_workflow_workspace_fkey";--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts" DROP CONSTRAINT IF EXISTS "loop_bundle_artifacts_workflow_project_fkey";--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts" DROP CONSTRAINT IF EXISTS "loop_bundle_artifacts_workflow_version_fkey";--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts" ADD CONSTRAINT "loop_bundle_artifacts_registration_workflow_version_fkey" FOREIGN KEY ("registration_snapshot_id","workflow_id","workflow_version") REFERENCES "loop_registration_snapshots"("id","workflow_id","workflow_version") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts" ADD CONSTRAINT "loop_bundle_artifacts_loop_workspace_fkey" FOREIGN KEY ("loop_id","workspace_id") REFERENCES "loops"("id","workspace_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts" ADD CONSTRAINT "loop_bundle_artifacts_loop_version_fkey" FOREIGN KEY ("loop_version_id","loop_id") REFERENCES "loop_versions"("id","loop_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts" ADD CONSTRAINT "loop_bundle_artifacts_registration_id_fkey" FOREIGN KEY ("registration_id") REFERENCES "loop_registrations"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts" ADD CONSTRAINT "loop_bundle_artifacts_parent_artifact_fkey" FOREIGN KEY ("parent_artifact_id") REFERENCES "loop_bundle_artifacts"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts" ADD CONSTRAINT "loop_bundle_artifacts_workflow_workspace_fkey" FOREIGN KEY ("workflow_id","workspace_id") REFERENCES "workflows"("id","workspace_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts" ADD CONSTRAINT "loop_bundle_artifacts_workflow_project_fkey" FOREIGN KEY ("workflow_id","project_id") REFERENCES "workflows"("id","project_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts" ADD CONSTRAINT "loop_bundle_artifacts_workflow_version_fkey" FOREIGN KEY ("workflow_id","workflow_version") REFERENCES "workflows"("id","version") ON DELETE RESTRICT;--> statement-breakpoint

ALTER TABLE "workflow_runs" DROP CONSTRAINT IF EXISTS "workflow_runs_project_id_projects_id_fkey";--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "workflow_runs" DROP CONSTRAINT IF EXISTS "workflow_runs_workflow_id_workflows_id_fkey";--> statement-breakpoint
ALTER TABLE "workflow_runs" DROP CONSTRAINT IF EXISTS "workflow_runs_workflow_project_fkey";--> statement-breakpoint
ALTER TABLE "workflow_runs" DROP CONSTRAINT IF EXISTS "workflow_runs_workflow_version_fkey";--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_workflow_id_workflows_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_workflow_project_fkey" FOREIGN KEY ("workflow_id","project_id") REFERENCES "workflows"("id","project_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_workflow_version_fkey" FOREIGN KEY ("workflow_id","workflow_version") REFERENCES "workflows"("id","version") ON DELETE RESTRICT;--> statement-breakpoint

ALTER TABLE "workflow_run_step_states" DROP CONSTRAINT IF EXISTS "workflow_run_step_states_project_id_projects_id_fkey";--> statement-breakpoint
ALTER TABLE "workflow_run_step_states" ADD CONSTRAINT "workflow_run_step_states_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "workflow_run_step_states" DROP CONSTRAINT IF EXISTS "workflow_run_step_states_workflow_step_fkey";--> statement-breakpoint
ALTER TABLE "workflow_run_step_states" ADD CONSTRAINT "workflow_run_step_states_workflow_step_fkey" FOREIGN KEY ("workflow_id","workflow_version","step_key") REFERENCES "workflow_steps"("workflow_id","workflow_version","key") ON DELETE RESTRICT;--> statement-breakpoint

CREATE OR REPLACE FUNCTION kitman_reject_immutable_loop_catalog_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'immutable Loop catalog record % cannot be updated', TG_TABLE_NAME
    USING ERRCODE = 'integrity_constraint_violation';
END;
$$;--> statement-breakpoint
DROP TRIGGER IF EXISTS loop_versions_immutable_update ON "loop_versions";--> statement-breakpoint
CREATE TRIGGER loop_versions_immutable_update BEFORE UPDATE ON "loop_versions" FOR EACH ROW EXECUTE FUNCTION kitman_reject_immutable_loop_catalog_update();--> statement-breakpoint
DROP TRIGGER IF EXISTS step_snapshots_immutable_update ON "step_snapshots";--> statement-breakpoint
CREATE TRIGGER step_snapshots_immutable_update BEFORE UPDATE ON "step_snapshots" FOR EACH ROW EXECUTE FUNCTION kitman_reject_immutable_loop_catalog_update();--> statement-breakpoint
DROP TRIGGER IF EXISTS resolved_primitive_graphs_immutable_update ON "resolved_primitive_graphs";--> statement-breakpoint
CREATE TRIGGER resolved_primitive_graphs_immutable_update BEFORE UPDATE ON "resolved_primitive_graphs" FOR EACH ROW EXECUTE FUNCTION kitman_reject_immutable_loop_catalog_update();--> statement-breakpoint
DROP TRIGGER IF EXISTS loop_registrations_immutable_update ON "loop_registrations";--> statement-breakpoint
CREATE TRIGGER loop_registrations_immutable_update BEFORE UPDATE ON "loop_registrations" FOR EACH ROW EXECUTE FUNCTION kitman_reject_immutable_loop_catalog_update();--> statement-breakpoint
DROP TRIGGER IF EXISTS loop_version_governance_immutable_update ON "loop_version_governance";--> statement-breakpoint
CREATE TRIGGER loop_version_governance_immutable_update BEFORE UPDATE ON "loop_version_governance" FOR EACH ROW EXECUTE FUNCTION kitman_reject_immutable_loop_catalog_update();--> statement-breakpoint
DROP TRIGGER IF EXISTS loop_activations_immutable_update ON "loop_activations";--> statement-breakpoint
CREATE TRIGGER loop_activations_immutable_update BEFORE UPDATE ON "loop_activations" FOR EACH ROW EXECUTE FUNCTION kitman_reject_immutable_loop_catalog_update();--> statement-breakpoint
DROP TRIGGER IF EXISTS loop_catalog_events_immutable_update ON "loop_catalog_events";--> statement-breakpoint
CREATE TRIGGER loop_catalog_events_immutable_update BEFORE UPDATE ON "loop_catalog_events" FOR EACH ROW EXECUTE FUNCTION kitman_reject_immutable_loop_catalog_update();--> statement-breakpoint
DROP TRIGGER IF EXISTS loop_bundle_artifacts_immutable_update ON "loop_bundle_artifacts";--> statement-breakpoint
CREATE TRIGGER loop_bundle_artifacts_immutable_update BEFORE UPDATE ON "loop_bundle_artifacts" FOR EACH ROW EXECUTE FUNCTION kitman_reject_immutable_loop_catalog_update();

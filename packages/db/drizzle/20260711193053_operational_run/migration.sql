CREATE TABLE "agent_definitions" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "name" text NOT NULL,
  "slug" text NOT NULL,
  "current_version" integer,
  "status" text DEFAULT 'draft' NOT NULL,
  "created_by_actor_type" text NOT NULL,
  "created_by_actor_id" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "agent_definitions_id_workspace_uidx" UNIQUE("id","workspace_id")
);
--> statement-breakpoint
CREATE INDEX "agent_definitions_workspace_status_idx" ON "agent_definitions" USING btree ("workspace_id","status","updated_at","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "agent_definitions_workspace_scope_slug_uidx" ON "agent_definitions" USING btree ("workspace_id","project_id","slug");
--> statement-breakpoint
ALTER TABLE "agent_definitions" ADD CONSTRAINT "agent_definitions_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE TABLE "agent_definition_versions" (
  "id" text PRIMARY KEY NOT NULL,
  "agent_definition_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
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
  CONSTRAINT "agent_definition_versions_version_positive_chk" CHECK ("version" > 0),
  CONSTRAINT "agent_definition_versions_digest_sha256_chk" CHECK ("digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE INDEX "agent_definition_versions_workspace_status_idx" ON "agent_definition_versions" USING btree ("workspace_id","status","created_at","id");
--> statement-breakpoint
CREATE INDEX "agent_definition_versions_project_idx" ON "agent_definition_versions" USING btree ("project_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "agent_definition_versions_definition_version_uidx" ON "agent_definition_versions" USING btree ("agent_definition_id","version");
--> statement-breakpoint
CREATE UNIQUE INDEX "agent_definition_versions_definition_digest_uidx" ON "agent_definition_versions" USING btree ("agent_definition_id","digest");
--> statement-breakpoint
ALTER TABLE "agent_definition_versions" ADD CONSTRAINT "agent_definition_versions_definition_fkey" FOREIGN KEY ("agent_definition_id") REFERENCES "agent_definitions"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agent_definition_versions" ADD CONSTRAINT "agent_definition_versions_definition_workspace_fkey" FOREIGN KEY ("agent_definition_id","workspace_id") REFERENCES "agent_definitions"("id","workspace_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agent_definition_versions" ADD CONSTRAINT "agent_definition_versions_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE TABLE "run_messages" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "root_run_id" text NOT NULL,
  "sender_json" jsonb NOT NULL,
  "recipient_json" jsonb NOT NULL,
  "type" text NOT NULL,
  "stream_key" text NOT NULL,
  "sequence" integer NOT NULL,
  "correlation_id" text,
  "causation_id" text,
  "reply_to_message_id" text,
  "payload_schema_json" jsonb,
  "payload_json" jsonb NOT NULL,
  "delivery" text DEFAULT 'created' NOT NULL,
  "idempotency_key" text NOT NULL,
  "expires_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "run_messages_root_stream_sequence_idx" ON "run_messages" USING btree ("root_run_id","stream_key","sequence","id");
--> statement-breakpoint
CREATE INDEX "run_messages_recipient_created_idx" ON "run_messages" USING btree ("workspace_id","recipient_json","created_at","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "run_messages_stream_idempotency_uidx" ON "run_messages" USING btree ("root_run_id","stream_key","idempotency_key");
--> statement-breakpoint
CREATE UNIQUE INDEX "run_messages_stream_sequence_uidx" ON "run_messages" USING btree ("root_run_id","stream_key","sequence");
--> statement-breakpoint
ALTER TABLE "run_messages" ADD CONSTRAINT "run_messages_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE TABLE "run_message_observations" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "message_id" text NOT NULL,
  "kind" text NOT NULL,
  "actor_json" jsonb NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "run_message_observations_message_created_idx" ON "run_message_observations" USING btree ("message_id","created_at","id");
--> statement-breakpoint
ALTER TABLE "run_message_observations" ADD CONSTRAINT "run_message_observations_message_fkey" FOREIGN KEY ("message_id") REFERENCES "run_messages"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE TABLE "run_results" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "run_id" text NOT NULL,
  "root_run_id" text NOT NULL,
  "attempt" integer NOT NULL,
  "outcome" text NOT NULL,
  "output_json" jsonb,
  "failure_json" jsonb,
  "evidence_refs_json" jsonb NOT NULL,
  "child_summary_json" jsonb NOT NULL,
  "usage_json" jsonb,
  "produced_by_json" jsonb NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "finalized_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "run_results_root_created_idx" ON "run_results" USING btree ("root_run_id","created_at","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "run_results_run_uidx" ON "run_results" USING btree ("run_id");
--> statement-breakpoint
ALTER TABLE "run_results" ADD CONSTRAINT "run_results_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE TABLE "run_events" (
  "id" text PRIMARY KEY NOT NULL,
  "event_version" integer DEFAULT 1 NOT NULL,
  "stream_id" text NOT NULL,
  "sequence" integer NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "subject_json" jsonb NOT NULL,
  "root_run_id" text NOT NULL,
  "type" text NOT NULL,
  "actor_json" jsonb,
  "correlation_id" text,
  "causation_id" text,
  "occurred_at" timestamp NOT NULL,
  "data_json" jsonb NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "run_events_stream_sequence_idx" ON "run_events" USING btree ("stream_id","sequence","id");
--> statement-breakpoint
CREATE INDEX "run_events_root_sequence_idx" ON "run_events" USING btree ("root_run_id","sequence","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "run_events_stream_sequence_uidx" ON "run_events" USING btree ("stream_id","sequence");
--> statement-breakpoint
ALTER TABLE "run_events" ADD CONSTRAINT "run_events_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE TABLE "waits" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "run_id" text NOT NULL,
  "root_run_id" text NOT NULL,
  "step_key" text,
  "kind" text NOT NULL,
  "state" text DEFAULT 'open' NOT NULL,
  "correlation_json" jsonb NOT NULL,
  "expected_schema_json" jsonb,
  "timeout_json" jsonb NOT NULL,
  "responder_scope_json" jsonb,
  "created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "waits_run_state_created_idx" ON "waits" USING btree ("run_id","state","created_at","id");
--> statement-breakpoint
CREATE INDEX "waits_root_state_idx" ON "waits" USING btree ("root_run_id","state","id");
--> statement-breakpoint
ALTER TABLE "waits" ADD CONSTRAINT "waits_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE TABLE "wait_resolutions" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "wait_id" text NOT NULL,
  "actor_json" jsonb NOT NULL,
  "kind" text NOT NULL,
  "data_json" jsonb,
  "digest" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "wait_resolutions_digest_sha256_chk" CHECK ("digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE INDEX "wait_resolutions_wait_created_idx" ON "wait_resolutions" USING btree ("wait_id","created_at","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "wait_resolutions_wait_uidx" ON "wait_resolutions" USING btree ("wait_id");
--> statement-breakpoint
ALTER TABLE "wait_resolutions" ADD CONSTRAINT "wait_resolutions_wait_fkey" FOREIGN KEY ("wait_id") REFERENCES "waits"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE TABLE "control_commands" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "target_json" jsonb NOT NULL,
  "kind" text NOT NULL,
  "payload_json" jsonb NOT NULL,
  "requested_by_json" jsonb NOT NULL,
  "idempotency_key" text NOT NULL,
  "expected_resource_version" integer,
  "status" text DEFAULT 'accepted' NOT NULL,
  "rejection_json" jsonb,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "applied_at" timestamp
);
--> statement-breakpoint
CREATE INDEX "control_commands_target_created_idx" ON "control_commands" USING btree ("workspace_id","target_json","created_at","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "control_commands_target_idempotency_uidx" ON "control_commands" USING btree ("workspace_id","idempotency_key");
--> statement-breakpoint
ALTER TABLE "control_commands" ADD CONSTRAINT "control_commands_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION kitman_reject_immutable_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'immutable operational run record cannot be changed' USING ERRCODE = '55006';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER agent_definition_versions_immutable_trg BEFORE UPDATE OR DELETE ON "agent_definition_versions" FOR EACH ROW EXECUTE FUNCTION kitman_reject_immutable_mutation();
--> statement-breakpoint
CREATE TRIGGER run_messages_immutable_trg BEFORE UPDATE OR DELETE ON "run_messages" FOR EACH ROW EXECUTE FUNCTION kitman_reject_immutable_mutation();
--> statement-breakpoint
CREATE TRIGGER run_results_immutable_trg BEFORE UPDATE OR DELETE ON "run_results" FOR EACH ROW EXECUTE FUNCTION kitman_reject_immutable_mutation();
--> statement-breakpoint
CREATE TRIGGER run_events_immutable_trg BEFORE UPDATE OR DELETE ON "run_events" FOR EACH ROW EXECUTE FUNCTION kitman_reject_immutable_mutation();
--> statement-breakpoint
CREATE TRIGGER waits_immutable_trg BEFORE UPDATE OR DELETE ON "waits" FOR EACH ROW EXECUTE FUNCTION kitman_reject_immutable_mutation();
--> statement-breakpoint
CREATE TRIGGER run_message_observations_immutable_trg BEFORE UPDATE OR DELETE ON "run_message_observations" FOR EACH ROW EXECUTE FUNCTION kitman_reject_immutable_mutation();
--> statement-breakpoint
CREATE TRIGGER wait_resolutions_immutable_trg BEFORE UPDATE OR DELETE ON "wait_resolutions" FOR EACH ROW EXECUTE FUNCTION kitman_reject_immutable_mutation();

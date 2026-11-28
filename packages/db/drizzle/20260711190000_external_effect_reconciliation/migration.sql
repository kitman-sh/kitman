CREATE TABLE IF NOT EXISTS "external_effects" (
  "id" text PRIMARY KEY,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "root_run_id" text NOT NULL,
  "run_id" text NOT NULL,
  "work_unit_id" text NOT NULL,
  "step_key" text,
  "participant_key" text,
  "work_unit_kind" text NOT NULL,
  "effect_slot" text NOT NULL,
  "operation_family" text NOT NULL,
  "snapshot_digest" text NOT NULL,
  "authority_digest" text NOT NULL,
  "budget_digest" text NOT NULL,
  "effect_key_digest" text NOT NULL,
  "request_digest" text NOT NULL,
  "provider_target_json" jsonb NOT NULL,
  "provider_target_digest" text NOT NULL,
  "lookup_mode" text NOT NULL,
  "lookup_identity_json" jsonb NOT NULL,
  "lookup_identity_digest" text NOT NULL,
  "provider_idempotency_key" text,
  "provider_idempotency_scope" text,
  "provider_idempotency_retention_seconds" integer,
  "state" text DEFAULT 'prepared' NOT NULL,
  "resource_version" integer DEFAULT 1 NOT NULL,
  "last_reason_code" text,
  "current_reservation_id" text,
  "attempt_count" integer DEFAULT 0 NOT NULL,
  "reconciliation_count" integer DEFAULT 0 NOT NULL,
  "available_at" timestamp NOT NULL,
  "execute_by" timestamp NOT NULL,
  "reservation_expires_at" timestamp,
  "reconcile_by" timestamp NOT NULL,
  "manual_by" timestamp NOT NULL,
  "outcome_json" jsonb DEFAULT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "external_effects_project_workspace_fkey" FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE RESTRICT,
  CONSTRAINT "external_effects_state_check" CHECK ("state" IN ('prepared', 'executing', 'confirmed_applied', 'confirmed_absent', 'unknown', 'reconciling', 'manual')),
  CONSTRAINT "external_effects_resource_version_check" CHECK ("resource_version" > 0),
  CONSTRAINT "external_effects_attempt_count_check" CHECK ("attempt_count" >= 0),
  CONSTRAINT "external_effects_reconciliation_count_check" CHECK ("reconciliation_count" >= 0),
  CONSTRAINT "external_effects_digest_check" CHECK ("effect_key_digest" ~ '^[a-f0-9]{64}$' AND "request_digest" ~ '^[a-f0-9]{64}$' AND "provider_target_digest" ~ '^[a-f0-9]{64}$' AND "lookup_identity_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "external_effects_lookup_check" CHECK ("lookup_mode" IN ('provider_resource', 'provider_idempotency_key', 'provider_query_fingerprint', 'none')),
  CONSTRAINT "external_effects_idempotency_retention_check" CHECK ("provider_idempotency_retention_seconds" IS NULL OR "provider_idempotency_retention_seconds" >= 0),
  CONSTRAINT "external_effects_deadline_order_check" CHECK ("execute_by" >= "available_at" AND "reconcile_by" >= "execute_by" AND "manual_by" >= "reconcile_by")
);--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "external_effects_state_deadline_idx" ON "external_effects" USING btree ("state", "execute_by", "reconcile_by", "id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "external_effects_lookup_idx" ON "external_effects" USING btree ("workspace_id", "lookup_identity_digest");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "external_effects_reservation_idx" ON "external_effects" USING btree ("current_reservation_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "external_effects_work_unit_idx" ON "external_effects" USING btree ("work_unit_id", "id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "external_effects_workspace_effect_key_uidx" ON "external_effects" USING btree ("workspace_id", "effect_key_digest");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "external_effects_id_workspace_uidx" ON "external_effects" USING btree ("id", "workspace_id");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "effect_intents" (
  "id" text PRIMARY KEY,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "kind" text NOT NULL,
  "intent_key" text NOT NULL,
  "payload_digest" text NOT NULL,
  "external_effect_id" text,
  "snapshot_digest" text,
  "target_ref_json" jsonb NOT NULL,
  "payload_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "available_at" timestamp NOT NULL,
  "execute_by" timestamp NOT NULL,
  "reconcile_by" timestamp NOT NULL,
  "publication_status" text DEFAULT 'pending' NOT NULL,
  "resource_version" integer DEFAULT 1 NOT NULL,
  "attempt_count" integer DEFAULT 0 NOT NULL,
  "current_reservation_id" text,
  "last_reason_code" text,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "effect_intents_project_workspace_fkey" FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE RESTRICT,
  CONSTRAINT "effect_intents_external_effect_workspace_fkey" FOREIGN KEY ("external_effect_id", "workspace_id") REFERENCES "external_effects"("id", "workspace_id") ON DELETE RESTRICT,
  CONSTRAINT "effect_intents_publication_status_check" CHECK ("publication_status" IN ('pending', 'claimed', 'executing', 'applied', 'retryable', 'unknown', 'blocked')),
  CONSTRAINT "effect_intents_resource_version_check" CHECK ("resource_version" > 0),
  CONSTRAINT "effect_intents_attempt_count_check" CHECK ("attempt_count" >= 0),
  CONSTRAINT "effect_intents_digest_check" CHECK ("payload_digest" ~ '^[a-f0-9]{64}$')
);--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "effect_intents_pending_idx" ON "effect_intents" USING btree ("publication_status", "available_at", "execute_by", "id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "effect_intents_external_effect_idx" ON "effect_intents" USING btree ("external_effect_id", "created_at", "id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "effect_intents_reservation_idx" ON "effect_intents" USING btree ("current_reservation_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "effect_intents_workspace_kind_key_uidx" ON "effect_intents" USING btree ("workspace_id", "kind", "intent_key");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "effect_intents_id_workspace_uidx" ON "effect_intents" USING btree ("id", "workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "effect_intents_external_effect_key_uidx" ON "effect_intents" USING btree ("external_effect_id", "intent_key") WHERE "external_effect_id" IS NOT NULL;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "effect_reservations" (
  "id" text PRIMARY KEY,
  "workspace_id" text NOT NULL,
  "external_effect_id" text,
  "effect_intent_id" text,
  "attempt" integer NOT NULL,
  "owner_kind" text NOT NULL,
  "owner_id" text NOT NULL,
  "owner_replica_id" text,
  "lease_id" text,
  "fencing_token" text NOT NULL,
  "expected_resource_version" integer NOT NULL,
  "reserved_at" timestamp NOT NULL,
  "expires_at" timestamp NOT NULL,
  "released_at" timestamp,
  "phase" text NOT NULL,
  "reason_code" text,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "effect_reservations_external_effect_workspace_fkey" FOREIGN KEY ("external_effect_id", "workspace_id") REFERENCES "external_effects"("id", "workspace_id") ON DELETE RESTRICT,
  CONSTRAINT "effect_reservations_effect_intent_workspace_fkey" FOREIGN KEY ("effect_intent_id", "workspace_id") REFERENCES "effect_intents"("id", "workspace_id") ON DELETE RESTRICT,
  CONSTRAINT "effect_reservations_target_check" CHECK ((CASE WHEN "external_effect_id" IS NULL THEN 0 ELSE 1 END) + (CASE WHEN "effect_intent_id" IS NULL THEN 0 ELSE 1 END) = 1),
  CONSTRAINT "effect_reservations_phase_check" CHECK ("phase" IN ('claimed', 'executing', 'reconciling', 'settled', 'fenced')),
  CONSTRAINT "effect_reservations_attempt_check" CHECK ("attempt" > 0),
  CONSTRAINT "effect_reservations_resource_version_check" CHECK ("expected_resource_version" > 0)
);--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "effect_reservations_expiry_idx" ON "effect_reservations" USING btree ("phase", "expires_at", "id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "effect_reservations_effect_idx" ON "effect_reservations" USING btree ("external_effect_id", "attempt", "id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "effect_reservations_intent_idx" ON "effect_reservations" USING btree ("effect_intent_id", "attempt", "id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "effect_reservations_owner_idx" ON "effect_reservations" USING btree ("owner_id", "owner_replica_id", "phase");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "effect_reservations_id_workspace_uidx" ON "effect_reservations" USING btree ("id", "workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "effect_reservations_external_effect_active_uidx" ON "effect_reservations" USING btree ("external_effect_id") WHERE "external_effect_id" IS NOT NULL AND "phase" IN ('claimed', 'executing', 'reconciling');--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "effect_reservations_effect_intent_active_uidx" ON "effect_reservations" USING btree ("effect_intent_id") WHERE "effect_intent_id" IS NOT NULL AND "phase" IN ('claimed', 'executing', 'reconciling');--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "effect_observations" (
  "id" text PRIMARY KEY,
  "workspace_id" text NOT NULL,
  "external_effect_id" text,
  "effect_intent_id" text,
  "reservation_id" text,
  "kind" text NOT NULL,
  "provider_path" text,
  "account_scope_digest" text,
  "adapter_version" text,
  "observed_at" timestamp NOT NULL,
  "provider_timestamp" timestamp,
  "classification" text,
  "request_digest" text,
  "response_digest" text,
  "lookup_identity_digest" text,
  "evidence_grade" text DEFAULT 'none' NOT NULL,
  "safe_data_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "effect_observations_external_effect_workspace_fkey" FOREIGN KEY ("external_effect_id", "workspace_id") REFERENCES "external_effects"("id", "workspace_id") ON DELETE RESTRICT,
  CONSTRAINT "effect_observations_effect_intent_workspace_fkey" FOREIGN KEY ("effect_intent_id", "workspace_id") REFERENCES "effect_intents"("id", "workspace_id") ON DELETE RESTRICT,
  CONSTRAINT "effect_observations_reservation_workspace_fkey" FOREIGN KEY ("reservation_id", "workspace_id") REFERENCES "effect_reservations"("id", "workspace_id") ON DELETE RESTRICT,
  CONSTRAINT "effect_observations_target_check" CHECK ((CASE WHEN "external_effect_id" IS NULL THEN 0 ELSE 1 END) + (CASE WHEN "effect_intent_id" IS NULL THEN 0 ELSE 1 END) = 1),
  CONSTRAINT "effect_observations_kind_check" CHECK ("kind" IN ('provider_response', 'provider_lookup', 'local_not_started_proof', 'publisher_target_read', 'timeout', 'cancellation', 'lease_loss', 'cleanup', 'reservation_claimed')),
  CONSTRAINT "effect_observations_classification_check" CHECK ("classification" IS NULL OR "classification" IN ('one_matching', 'none_authoritative', 'ambiguous', 'forbidden', 'unavailable', 'malformed', 'not_started')),
  CONSTRAINT "effect_observations_evidence_grade_check" CHECK ("evidence_grade" IN ('authoritative', 'strong', 'supporting', 'none')),
  CONSTRAINT "effect_observations_digest_check" CHECK ("request_digest" IS NULL OR "request_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "effect_observations_response_digest_check" CHECK ("response_digest" IS NULL OR "response_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "effect_observations_lookup_digest_check" CHECK ("lookup_identity_digest" IS NULL OR "lookup_identity_digest" ~ '^[a-f0-9]{64}$')
);--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "effect_observations_effect_created_idx" ON "effect_observations" USING btree ("external_effect_id", "created_at", "id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "effect_observations_intent_created_idx" ON "effect_observations" USING btree ("effect_intent_id", "created_at", "id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "effect_observations_reservation_idx" ON "effect_observations" USING btree ("reservation_id", "created_at", "id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "effect_observations_lookup_idx" ON "effect_observations" USING btree ("lookup_identity_digest", "created_at", "id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "effect_observations_id_workspace_uidx" ON "effect_observations" USING btree ("id", "workspace_id");

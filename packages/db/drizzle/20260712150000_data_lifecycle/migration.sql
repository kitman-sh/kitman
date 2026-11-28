-- Durable offboarding/data lifecycle authority. All records are additive and restart-safe.
CREATE TABLE IF NOT EXISTS "lifecycle_cases" (
  "id" text PRIMARY KEY NOT NULL,
  "subject_kind" text NOT NULL,
  "subject_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "requested_disposition" text NOT NULL,
  "policy_digest" text NOT NULL,
  "reason_class" text NOT NULL,
  "state" text DEFAULT 'requested' NOT NULL,
  "hold_status" text DEFAULT 'none' NOT NULL,
  "resource_version" integer DEFAULT 1 NOT NULL,
  "containment_version" integer DEFAULT 0 NOT NULL,
  "owner_actor_type" text NOT NULL,
  "owner_actor_id" text NOT NULL,
  "delegated_by_user_id" text,
  "request_idempotency_key" text,
  "request_digest" text NOT NULL,
  "export_manifest_id" text,
  "erasure_id" text,
  "tombstone_id" text,
  "residue_unknown" boolean DEFAULT false NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "lifecycle_cases_project_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "lifecycle_cases_project_workspace_fkey" FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "lifecycle_cases_subject_kind_check" CHECK ("subject_kind" IN ('workspace', 'project', 'task', 'runner', 'runner_replica')),
  CONSTRAINT "lifecycle_cases_disposition_check" CHECK ("requested_disposition" IN ('retain', 'erase', 'tombstone')),
  CONSTRAINT "lifecycle_cases_state_check" CHECK ("state" IN ('active', 'requested', 'draining', 'export_evaluated', 'erased', 'tombstoned', 'blocked_by_hold', 'residue_unknown', 'rejected', 'canceled')),
  CONSTRAINT "lifecycle_cases_hold_status_check" CHECK ("hold_status" IN ('none', 'active', 'released')),
  CONSTRAINT "lifecycle_cases_resource_version_check" CHECK ("resource_version" > 0),
  CONSTRAINT "lifecycle_cases_containment_version_check" CHECK ("containment_version" >= 0),
  CONSTRAINT "lifecycle_cases_residue_unknown_check" CHECK ("residue_unknown" IN (true, false)),
  CONSTRAINT "lifecycle_cases_policy_digest_check" CHECK ("policy_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "lifecycle_cases_request_digest_check" CHECK ("request_digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lifecycle_cases_workspace_state_idx" ON "lifecycle_cases" ("workspace_id", "state", "updated_at", "id");
CREATE INDEX IF NOT EXISTS "lifecycle_cases_subject_idx" ON "lifecycle_cases" ("subject_kind", "subject_id", "workspace_id");
CREATE INDEX IF NOT EXISTS "lifecycle_cases_project_idx" ON "lifecycle_cases" ("project_id");
CREATE UNIQUE INDEX IF NOT EXISTS "lifecycle_cases_request_uidx" ON "lifecycle_cases" ("workspace_id", "request_digest");
CREATE UNIQUE INDEX IF NOT EXISTS "lifecycle_cases_active_subject_uidx" ON "lifecycle_cases" ("subject_kind", "subject_id", "workspace_id") WHERE "state" IN ('requested', 'draining', 'export_evaluated', 'blocked_by_hold', 'residue_unknown');
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "lifecycle_transitions" (
  "id" text PRIMARY KEY NOT NULL,
  "case_id" text NOT NULL,
  "from_state" text,
  "to_state" text NOT NULL,
  "resource_version_before" integer NOT NULL,
  "resource_version_after" integer NOT NULL,
  "request_idempotency_key" text,
  "request_digest" text NOT NULL,
  "actor_type" text NOT NULL,
  "actor_id" text NOT NULL,
  "delegated_by_user_id" text,
  "reason_class" text NOT NULL,
  "metadata_json" jsonb DEFAULT '{}' NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "lifecycle_transitions_case_fkey" FOREIGN KEY ("case_id") REFERENCES "lifecycle_cases"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "lifecycle_transitions_resource_version_check" CHECK ("resource_version_after" > "resource_version_before"),
  CONSTRAINT "lifecycle_transitions_request_digest_check" CHECK ("request_digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lifecycle_transitions_case_created_idx" ON "lifecycle_transitions" ("case_id", "created_at", "id");
CREATE UNIQUE INDEX IF NOT EXISTS "lifecycle_transitions_request_uidx" ON "lifecycle_transitions" ("case_id", "request_digest");
CREATE UNIQUE INDEX IF NOT EXISTS "lifecycle_transitions_idempotency_uidx" ON "lifecycle_transitions" ("case_id", "request_idempotency_key") WHERE "request_idempotency_key" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "lifecycle_events" (
  "id" text PRIMARY KEY NOT NULL,
  "case_id" text NOT NULL,
  "transition_id" text,
  "kind" text NOT NULL,
  "payload_json" jsonb DEFAULT '{}' NOT NULL,
  "actor_type" text NOT NULL,
  "actor_id" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "lifecycle_events_case_fkey" FOREIGN KEY ("case_id") REFERENCES "lifecycle_cases"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "lifecycle_events_transition_fkey" FOREIGN KEY ("transition_id") REFERENCES "lifecycle_transitions"("id") ON DELETE RESTRICT ON UPDATE NO ACTION
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lifecycle_events_case_created_idx" ON "lifecycle_events" ("case_id", "created_at", "id");
CREATE UNIQUE INDEX IF NOT EXISTS "lifecycle_events_transition_uidx" ON "lifecycle_events" ("transition_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "lifecycle_outbox" (
  "id" text PRIMARY KEY NOT NULL,
  "case_id" text NOT NULL,
  "event_id" text NOT NULL,
  "effect_key" text NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "payload_json" jsonb DEFAULT '{}' NOT NULL,
  "available_at" timestamp DEFAULT now() NOT NULL,
  "delivered_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "lifecycle_outbox_case_fkey" FOREIGN KEY ("case_id") REFERENCES "lifecycle_cases"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "lifecycle_outbox_event_fkey" FOREIGN KEY ("event_id") REFERENCES "lifecycle_events"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "lifecycle_outbox_status_check" CHECK ("status" IN ('pending', 'delivered', 'failed'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lifecycle_outbox_pending_idx" ON "lifecycle_outbox" ("status", "available_at", "created_at", "id");
CREATE INDEX IF NOT EXISTS "lifecycle_outbox_case_idx" ON "lifecycle_outbox" ("case_id", "created_at", "id");
CREATE UNIQUE INDEX IF NOT EXISTS "lifecycle_outbox_effect_uidx" ON "lifecycle_outbox" ("effect_key");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "lifecycle_holds" (
  "id" text PRIMARY KEY NOT NULL,
  "case_id" text NOT NULL,
  "scope_kind" text NOT NULL,
  "scope_ref" text NOT NULL,
  "categories_json" jsonb NOT NULL,
  "authority_ref" text NOT NULL,
  "reason_class" text NOT NULL,
  "opened_at" timestamp NOT NULL,
  "review_at" timestamp NOT NULL,
  "released_at" timestamp,
  "policy_digest" text NOT NULL,
  "actor_type" text NOT NULL,
  "actor_id" text NOT NULL,
  "status" text DEFAULT 'active' NOT NULL,
  "idempotency_key" text,
  "request_digest" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "lifecycle_holds_case_fkey" FOREIGN KEY ("case_id") REFERENCES "lifecycle_cases"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "lifecycle_holds_status_check" CHECK ("status" IN ('active', 'released', 'superseded')),
  CONSTRAINT "lifecycle_holds_policy_digest_check" CHECK ("policy_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "lifecycle_holds_request_digest_check" CHECK ("request_digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lifecycle_holds_case_status_idx" ON "lifecycle_holds" ("case_id", "status", "review_at", "id");
CREATE INDEX IF NOT EXISTS "lifecycle_holds_scope_idx" ON "lifecycle_holds" ("scope_kind", "scope_ref", "status");
CREATE UNIQUE INDEX IF NOT EXISTS "lifecycle_holds_active_uidx" ON "lifecycle_holds" ("case_id", "scope_kind", "scope_ref") WHERE "status" = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS "lifecycle_holds_idempotency_uidx" ON "lifecycle_holds" ("case_id", "idempotency_key") WHERE "idempotency_key" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "lifecycle_holds_request_uidx" ON "lifecycle_holds" ("case_id", "request_digest");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "lifecycle_export_manifests" (
  "id" text PRIMARY KEY NOT NULL,
  "case_id" text NOT NULL,
  "subject_kind" text NOT NULL,
  "subject_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "policy_digest" text NOT NULL,
  "member_digests_json" jsonb NOT NULL,
  "omissions_json" jsonb NOT NULL,
  "manifest_digest" text NOT NULL,
  "idempotency_key" text NOT NULL,
  "request_digest" text NOT NULL,
  "actor_type" text NOT NULL,
  "actor_id" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "lifecycle_exports_case_fkey" FOREIGN KEY ("case_id") REFERENCES "lifecycle_cases"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "lifecycle_exports_policy_digest_check" CHECK ("policy_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "lifecycle_exports_manifest_digest_check" CHECK ("manifest_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "lifecycle_exports_request_digest_check" CHECK ("request_digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lifecycle_exports_case_created_idx" ON "lifecycle_export_manifests" ("case_id", "created_at", "id");
CREATE UNIQUE INDEX IF NOT EXISTS "lifecycle_exports_case_uidx" ON "lifecycle_export_manifests" ("case_id");
CREATE UNIQUE INDEX IF NOT EXISTS "lifecycle_exports_idempotency_uidx" ON "lifecycle_export_manifests" ("case_id", "idempotency_key");
CREATE UNIQUE INDEX IF NOT EXISTS "lifecycle_exports_request_uidx" ON "lifecycle_export_manifests" ("case_id", "request_digest");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "lifecycle_erasures" (
  "id" text PRIMARY KEY NOT NULL,
  "case_id" text NOT NULL,
  "status" text NOT NULL,
  "reason_class" text NOT NULL,
  "policy_digest" text NOT NULL,
  "hold_summary" text NOT NULL,
  "final_redaction_epoch" integer NOT NULL,
  "tombstone_id" text,
  "provider_owned_nonclaim" boolean DEFAULT false NOT NULL,
  "event_id" text,
  "idempotency_key" text NOT NULL,
  "request_digest" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "lifecycle_erasures_case_fkey" FOREIGN KEY ("case_id") REFERENCES "lifecycle_cases"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "lifecycle_erasures_event_fkey" FOREIGN KEY ("event_id") REFERENCES "lifecycle_events"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "lifecycle_erasures_status_check" CHECK ("status" IN ('requested', 'blocked_by_hold', 'approved', 'completed', 'provider_owned_nonclaim')),
  CONSTRAINT "lifecycle_erasures_redaction_epoch_check" CHECK ("final_redaction_epoch" > 0),
  CONSTRAINT "lifecycle_erasures_nonclaim_check" CHECK ("provider_owned_nonclaim" IN (true, false)),
  CONSTRAINT "lifecycle_erasures_policy_digest_check" CHECK ("policy_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "lifecycle_erasures_request_digest_check" CHECK ("request_digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lifecycle_erasures_case_idx" ON "lifecycle_erasures" ("case_id", "created_at", "id");
CREATE UNIQUE INDEX IF NOT EXISTS "lifecycle_erasures_case_uidx" ON "lifecycle_erasures" ("case_id");
CREATE UNIQUE INDEX IF NOT EXISTS "lifecycle_erasures_idempotency_uidx" ON "lifecycle_erasures" ("case_id", "idempotency_key");
CREATE UNIQUE INDEX IF NOT EXISTS "lifecycle_erasures_request_uidx" ON "lifecycle_erasures" ("case_id", "request_digest");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "lifecycle_tombstones" (
  "id" text PRIMARY KEY NOT NULL,
  "case_id" text NOT NULL,
  "subject_kind" text NOT NULL,
  "subject_id" text NOT NULL,
  "workspace_id" text,
  "project_id" text,
  "task_id" text,
  "prior_safe_digest" text,
  "final_redaction_epoch" integer NOT NULL,
  "disposition" text NOT NULL,
  "erasure_reason_class" text NOT NULL,
  "retention_policy_digest" text NOT NULL,
  "hold_summary" text NOT NULL,
  "residue_disposition" text,
  "event_ref" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "lifecycle_tombstones_case_fkey" FOREIGN KEY ("case_id") REFERENCES "lifecycle_cases"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "lifecycle_tombstones_event_fkey" FOREIGN KEY ("event_ref") REFERENCES "lifecycle_events"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "lifecycle_tombstones_epoch_check" CHECK ("final_redaction_epoch" > 0),
  CONSTRAINT "lifecycle_tombstones_disposition_check" CHECK ("disposition" IN ('retain', 'erase', 'tombstone')),
  CONSTRAINT "lifecycle_tombstones_residue_check" CHECK ("residue_disposition" IS NULL OR "residue_disposition" IN ('deleted', 'quarantined', 'retained_until', 'unknown')),
  CONSTRAINT "lifecycle_tombstones_retention_digest_check" CHECK ("retention_policy_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "lifecycle_tombstones_prior_digest_check" CHECK ("prior_safe_digest" IS NULL OR "prior_safe_digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lifecycle_tombstones_subject_idx" ON "lifecycle_tombstones" ("subject_kind", "subject_id", "created_at", "id");
CREATE INDEX IF NOT EXISTS "lifecycle_tombstones_case_idx" ON "lifecycle_tombstones" ("case_id");
CREATE UNIQUE INDEX IF NOT EXISTS "lifecycle_tombstones_case_uidx" ON "lifecycle_tombstones" ("case_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "lifecycle_residue" (
  "id" text PRIMARY KEY NOT NULL,
  "case_id" text NOT NULL,
  "resource_kind" text NOT NULL,
  "resource_ref" text NOT NULL,
  "disposition" text NOT NULL,
  "retained_until" timestamp,
  "owner_ref" text,
  "policy_digest" text NOT NULL,
  "next_check_at" timestamp,
  "receipt_digest" text,
  "request_idempotency_key" text NOT NULL,
  "request_digest" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "lifecycle_residue_case_fkey" FOREIGN KEY ("case_id") REFERENCES "lifecycle_cases"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "lifecycle_residue_disposition_check" CHECK ("disposition" IN ('deleted', 'quarantined', 'retained_until', 'unknown')),
  CONSTRAINT "lifecycle_residue_retention_check" CHECK ("disposition" <> 'retained_until' OR ("retained_until" IS NOT NULL AND "owner_ref" IS NOT NULL)),
  CONSTRAINT "lifecycle_residue_policy_digest_check" CHECK ("policy_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "lifecycle_residue_request_digest_check" CHECK ("request_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "lifecycle_residue_receipt_digest_check" CHECK ("receipt_digest" IS NULL OR "receipt_digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lifecycle_residue_case_idx" ON "lifecycle_residue" ("case_id", "created_at", "id");
CREATE INDEX IF NOT EXISTS "lifecycle_residue_disposition_idx" ON "lifecycle_residue" ("disposition", "next_check_at", "id");
CREATE UNIQUE INDEX IF NOT EXISTS "lifecycle_residue_resource_uidx" ON "lifecycle_residue" ("case_id", "resource_kind", "resource_ref");
CREATE UNIQUE INDEX IF NOT EXISTS "lifecycle_residue_request_uidx" ON "lifecycle_residue" ("case_id", "request_idempotency_key", "resource_kind", "resource_ref");
CREATE UNIQUE INDEX IF NOT EXISTS "lifecycle_residue_request_digest_uidx" ON "lifecycle_residue" ("case_id", "request_digest", "resource_kind", "resource_ref");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "lifecycle_revocations" (
  "id" text PRIMARY KEY NOT NULL,
  "case_id" text NOT NULL,
  "resource_kind" text NOT NULL,
  "resource_ref" text NOT NULL,
  "credential_kind" text NOT NULL,
  "credential_ref_digest" text NOT NULL,
  "status" text DEFAULT 'revoked' NOT NULL,
  "revoked_at" timestamp NOT NULL,
  "actor_type" text NOT NULL,
  "actor_id" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "lifecycle_revocations_case_fkey" FOREIGN KEY ("case_id") REFERENCES "lifecycle_cases"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "lifecycle_revocations_status_check" CHECK ("status" IN ('revoked', 'expired', 'failed')),
  CONSTRAINT "lifecycle_revocations_credential_digest_check" CHECK ("credential_ref_digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lifecycle_revocations_case_idx" ON "lifecycle_revocations" ("case_id", "created_at", "id");
CREATE UNIQUE INDEX IF NOT EXISTS "lifecycle_revocations_resource_uidx" ON "lifecycle_revocations" ("case_id", "resource_kind", "resource_ref", "credential_kind");

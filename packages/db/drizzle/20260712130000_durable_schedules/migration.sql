CREATE TABLE IF NOT EXISTS "schedule_versions" (
  "id" text PRIMARY KEY NOT NULL,
  "schedule_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "version" integer NOT NULL,
  "status" text NOT NULL,
  "timezone" text NOT NULL,
  "rule_json" jsonb NOT NULL,
  "misfire_policy" text NOT NULL,
  "overlap_policy" text NOT NULL,
  "max_catch_up" integer NOT NULL,
  "misfire_grace_seconds" integer DEFAULT 0 NOT NULL,
  "definition_digest" text NOT NULL,
  "created_by_actor_type" text NOT NULL,
  "created_by_actor_id" text NOT NULL,
  "created_at" timestamp NOT NULL,
  "published_at" timestamp,
  CONSTRAINT "schedule_versions_project_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT,
  CONSTRAINT "schedule_versions_project_workspace_fkey" FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE RESTRICT,
  CONSTRAINT "schedule_versions_version_check" CHECK ("version" > 0),
  CONSTRAINT "schedule_versions_max_catch_up_check" CHECK ("max_catch_up" BETWEEN 0 AND 200),
  CONSTRAINT "schedule_versions_misfire_grace_check" CHECK ("misfire_grace_seconds" BETWEEN 0 AND 604800),
  CONSTRAINT "schedule_versions_digest_check" CHECK ("definition_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "schedule_versions_status_check" CHECK ("status" IN ('draft','published','disabled','archived')),
  CONSTRAINT "schedule_versions_misfire_policy_check" CHECK ("misfire_policy" IN ('skip','fire_once','catch_up')),
  CONSTRAINT "schedule_versions_overlap_policy_check" CHECK ("overlap_policy" IN ('allow','skip','coalesce'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "schedule_versions_workspace_status_idx" ON "schedule_versions" ("workspace_id", "status", "created_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "schedule_versions_schedule_idx" ON "schedule_versions" ("schedule_id", "version");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "schedule_versions_schedule_version_uidx" ON "schedule_versions" ("schedule_id", "version");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "schedule_versions_schedule_digest_uidx" ON "schedule_versions" ("schedule_id", "definition_digest");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "schedule_versions_id_workspace_uidx" ON "schedule_versions" ("id", "workspace_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "schedule_versions_id_schedule_uidx" ON "schedule_versions" ("id", "schedule_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "schedule_fire_ledger" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "schedule_id" text NOT NULL,
  "schedule_version_id" text NOT NULL,
  "binding_id" text NOT NULL,
  "fire_key" text NOT NULL,
  "timezone" text NOT NULL,
  "local_date" text NOT NULL,
  "local_time" text NOT NULL,
  "fold" integer NOT NULL,
  "scheduled_at" timestamp,
  "disposition" text NOT NULL,
  "disposition_reason" text,
  "occurrence_id" text,
  "dispatch_id" text,
  "run_id" text,
  "created_at" timestamp NOT NULL,
  CONSTRAINT "schedule_fire_ledger_project_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT,
  CONSTRAINT "schedule_fire_ledger_project_workspace_fkey" FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE RESTRICT,
  CONSTRAINT "schedule_fire_ledger_version_fkey" FOREIGN KEY ("schedule_version_id", "schedule_id") REFERENCES "schedule_versions"("id", "schedule_id") ON DELETE RESTRICT,
  CONSTRAINT "schedule_fire_ledger_fire_key_check" CHECK ("fire_key" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "schedule_fire_ledger_fold_check" CHECK ("fold" IN (0,1)),
  CONSTRAINT "schedule_fire_ledger_local_date_check" CHECK ("local_date" ~ '^\d{4}-\d{2}-\d{2}$'),
  CONSTRAINT "schedule_fire_ledger_disposition_check" CHECK ("disposition" IN ('on_time','catch_up','catch_up_bounded','misfire_skipped','dst_gap_skipped','overlap_skipped','overlap_coalesced')),
  CONSTRAINT "schedule_fire_ledger_scheduled_at_check" CHECK ("disposition" = 'dst_gap_skipped' OR "scheduled_at" IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "schedule_fire_ledger_schedule_time_idx" ON "schedule_fire_ledger" ("schedule_id", "scheduled_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "schedule_fire_ledger_binding_disposition_idx" ON "schedule_fire_ledger" ("binding_id", "disposition", "created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "schedule_fire_ledger_fire_key_uidx" ON "schedule_fire_ledger" ("workspace_id", "fire_key");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "schedule_fire_ledger_schedule_binding_local_uidx" ON "schedule_fire_ledger" ("schedule_version_id", "binding_id", "local_date", "local_time", "fold");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "schedule_cursors" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "schedule_id" text NOT NULL,
  "schedule_version_id" text NOT NULL,
  "binding_id" text NOT NULL,
  "last_evaluated_at" timestamp,
  "last_fire_key" text,
  "resource_version" integer DEFAULT 1 NOT NULL,
  "updated_at" timestamp NOT NULL,
  CONSTRAINT "schedule_cursors_version_fkey" FOREIGN KEY ("schedule_version_id", "schedule_id") REFERENCES "schedule_versions"("id", "schedule_id") ON DELETE RESTRICT,
  CONSTRAINT "schedule_cursors_resource_version_check" CHECK ("resource_version" > 0),
  CONSTRAINT "schedule_cursors_last_fire_key_check" CHECK ("last_fire_key" IS NULL OR "last_fire_key" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "schedule_cursors_due_idx" ON "schedule_cursors" ("workspace_id", "last_evaluated_at", "updated_at", "id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "schedule_cursors_schedule_binding_uidx" ON "schedule_cursors" ("schedule_version_id", "binding_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "schedule_cursors_id_workspace_uidx" ON "schedule_cursors" ("id", "workspace_id");
--> statement-breakpoint
DROP TRIGGER IF EXISTS schedule_versions_immutable_trg ON "schedule_versions";
--> statement-breakpoint
CREATE TRIGGER schedule_versions_immutable_trg BEFORE UPDATE OR DELETE ON "schedule_versions" FOR EACH ROW EXECUTE FUNCTION kitman_reject_immutable_mutation();
--> statement-breakpoint
DROP TRIGGER IF EXISTS schedule_fire_ledger_immutable_trg ON "schedule_fire_ledger";
--> statement-breakpoint
CREATE TRIGGER schedule_fire_ledger_immutable_trg BEFORE UPDATE OR DELETE ON "schedule_fire_ledger" FOR EACH ROW EXECUTE FUNCTION kitman_reject_immutable_mutation();

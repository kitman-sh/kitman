CREATE TABLE IF NOT EXISTS "inbox_occurrences" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "source_adapter" text NOT NULL,
  "dedupe_key" text NOT NULL,
  "state" text NOT NULL,
  "group" text NOT NULL,
  "rank_score" integer NOT NULL,
  "condition_at" timestamp NOT NULL,
  "updated_at" timestamp NOT NULL,
  "occurrence_json" jsonb NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "inbox_occurrences_project_workspace_fkey" FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "inbox_occurrences_source_uidx" ON "inbox_occurrences" ("workspace_id", "source_adapter", "dedupe_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inbox_occurrences_scope_rank_idx" ON "inbox_occurrences" ("workspace_id", "project_id", "rank_score", "condition_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inbox_occurrences_scope_state_idx" ON "inbox_occurrences" ("workspace_id", "project_id", "state", "group");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "inbox_projection_snapshots" (
  "scope_key" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "snapshot_id" text NOT NULL,
  "watermark" text NOT NULL,
  "state" text NOT NULL,
  "sources_json" jsonb NOT NULL,
  "captured_at" timestamp NOT NULL,
  CONSTRAINT "inbox_projection_snapshots_project_workspace_fkey" FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inbox_projection_snapshots_workspace_project_idx" ON "inbox_projection_snapshots" ("workspace_id", "project_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "inbox_action_results" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "item_id" text NOT NULL,
  "idempotency_key" text NOT NULL,
  "payload_digest" text NOT NULL,
  "command_id" text NOT NULL,
  "state" text NOT NULL,
  "occurrence_json" jsonb,
  "rejection_json" jsonb,
  "created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "inbox_action_results_key_uidx" ON "inbox_action_results" ("workspace_id", "idempotency_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inbox_action_results_item_idx" ON "inbox_action_results" ("workspace_id", "item_id", "created_at");

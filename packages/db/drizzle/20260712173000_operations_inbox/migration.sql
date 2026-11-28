CREATE TABLE IF NOT EXISTS "operations_inbox" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "dedupe_key" text NOT NULL,
  "category" text NOT NULL,
  "severity" text NOT NULL,
  "reason_code" text NOT NULL,
  "state" text DEFAULT 'open' NOT NULL,
  "condition_at" timestamp NOT NULL,
  "detected_at" timestamp NOT NULL,
  "safe_summary" text,
  "traceparent" text,
  "metadata_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "operations_inbox_project_workspace_fkey" FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE cascade,
  CONSTRAINT "operations_inbox_severity_check" CHECK ("severity" IN ('page', 'ticket')),
  CONSTRAINT "operations_inbox_state_check" CHECK ("state" IN ('open', 'acknowledged', 'resolved'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "operations_inbox_workspace_dedupe_uidx" ON "operations_inbox" ("workspace_id", "dedupe_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "operations_inbox_workspace_state_idx" ON "operations_inbox" ("workspace_id", "state", "detected_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "operations_inbox_category_reason_idx" ON "operations_inbox" ("category", "reason_code", "detected_at");

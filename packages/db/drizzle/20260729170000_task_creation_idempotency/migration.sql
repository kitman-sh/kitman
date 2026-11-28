CREATE TABLE IF NOT EXISTS "task_creation_idempotency" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "idempotency_key" text NOT NULL,
  "payload_digest" text NOT NULL,
  "task_id" text NOT NULL,
  "home_placement_id" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "task_creation_idempotency_workspace_key_uidx"
  ON "task_creation_idempotency" ("workspace_id", "idempotency_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "task_creation_idempotency_task_idx"
  ON "task_creation_idempotency" ("workspace_id", "task_id");
--> statement-breakpoint
ALTER TABLE "task_creation_idempotency"
  ADD CONSTRAINT "task_creation_idempotency_task_fkey"
  FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "task_creation_idempotency"
  ADD CONSTRAINT "task_creation_idempotency_home_placement_fkey"
  FOREIGN KEY ("home_placement_id") REFERENCES "task_placements"("id") ON DELETE CASCADE;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "task_relation_creation_idempotency" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "idempotency_key" text NOT NULL,
  "payload_digest" text NOT NULL,
  "relation_id" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "task_relation_creation_idempotency_workspace_key_uidx"
  ON "task_relation_creation_idempotency" ("workspace_id", "idempotency_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "task_relation_creation_idempotency_relation_idx"
  ON "task_relation_creation_idempotency" ("workspace_id", "relation_id");
--> statement-breakpoint
ALTER TABLE "task_relation_creation_idempotency"
  ADD CONSTRAINT "task_relation_creation_idempotency_relation_fkey"
  FOREIGN KEY ("relation_id") REFERENCES "task_relations"("id") ON DELETE CASCADE;

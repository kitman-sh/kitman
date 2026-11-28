CREATE TABLE IF NOT EXISTS "work_follows" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "actor_type" text NOT NULL,
  "actor_id" text NOT NULL,
  "target_kind" text NOT NULL,
  "target_key" text NOT NULL,
  "target_project_id" text,
  "target_json" jsonb NOT NULL,
  "preset" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "work_follows_actor_type_check" CHECK ("actor_type" IN ('human', 'delegated_agent', 'agent')),
  CONSTRAINT "work_follows_target_kind_check" CHECK ("target_kind" IN ('task', 'lane', 'task_view')),
  CONSTRAINT "work_follows_preset_check" CHECK ("preset" IN ('attention', 'all'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "work_follows_actor_target_uidx"
  ON "work_follows" ("workspace_id", "actor_type", "actor_id", "target_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "work_follows_workspace_actor_idx"
  ON "work_follows" ("workspace_id", "actor_type", "actor_id", "updated_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "work_follows_workspace_project_idx"
  ON "work_follows" ("workspace_id", "target_project_id");
--> statement-breakpoint
ALTER TABLE "inbox_occurrences"
  ADD COLUMN IF NOT EXISTS "recipient_actor_type" text,
  ADD COLUMN IF NOT EXISTS "recipient_actor_id" text;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'inbox_occurrences_recipient_pair_check'
      AND conrelid = 'inbox_occurrences'::regclass
  ) THEN
    ALTER TABLE "inbox_occurrences"
      ADD CONSTRAINT "inbox_occurrences_recipient_pair_check"
      CHECK (("recipient_actor_type" IS NULL) = ("recipient_actor_id" IS NULL));
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inbox_occurrences_recipient_idx"
  ON "inbox_occurrences" ("workspace_id", "recipient_actor_type", "recipient_actor_id", "state", "group");

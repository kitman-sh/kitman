CREATE TABLE "storage_disposals" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"object_key" text NOT NULL,
	"bytes" bigint DEFAULT 0 NOT NULL,
	"purpose" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp DEFAULT now() NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "storage_disposals_bytes_check" CHECK ("bytes" >= 0),
	CONSTRAINT "storage_disposals_purpose_check" CHECK ("purpose" IS NULL OR "purpose" IN ('run_file', 'task_asset', 'checkpoint'))
);
--> statement-breakpoint
CREATE TABLE "workspace_storage" (
	"workspace_id" text PRIMARY KEY,
	"run_file_used_bytes" bigint DEFAULT 0 NOT NULL,
	"run_file_reserved_bytes" bigint DEFAULT 0 NOT NULL,
	"task_asset_used_bytes" bigint DEFAULT 0 NOT NULL,
	"task_asset_reserved_bytes" bigint DEFAULT 0 NOT NULL,
	"checkpoint_used_bytes" bigint DEFAULT 0 NOT NULL,
	"checkpoint_reserved_bytes" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_storage_bytes_check" CHECK (LEAST("run_file_used_bytes", "run_file_reserved_bytes", "task_asset_used_bytes", "task_asset_reserved_bytes", "checkpoint_used_bytes", "checkpoint_reserved_bytes") >= 0)
);
--> statement-breakpoint
ALTER TABLE "step_attempt_checkpoints" ADD COLUMN "session_byte_size" integer;--> statement-breakpoint
CREATE UNIQUE INDEX "storage_disposals_object_key_uidx" ON "storage_disposals" ("object_key");--> statement-breakpoint
CREATE INDEX "storage_disposals_due_idx" ON "storage_disposals" ("next_attempt_at","id");--> statement-breakpoint
CREATE INDEX "storage_disposals_workspace_idx" ON "storage_disposals" ("workspace_id");--> statement-breakpoint
-- Stored Task assets are used bytes and pending ones reserved. Checkpoint sessions kept their sizes nowhere, so they count none.
INSERT INTO "workspace_storage" ("workspace_id", "task_asset_used_bytes", "task_asset_reserved_bytes")
SELECT "workspace_id",
  COALESCE(SUM("byte_size") FILTER (WHERE "status" = 'available'), 0),
  COALESCE(SUM("byte_size") FILTER (WHERE "status" = 'pending'), 0)
FROM "task_assets"
WHERE "status" IN ('available', 'pending')
GROUP BY "workspace_id";

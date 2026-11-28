ALTER TABLE "kit_sources" ADD COLUMN IF NOT EXISTS "owner_workspace_id" text;--> statement-breakpoint
ALTER TABLE "kit_sources" ADD COLUMN IF NOT EXISTS "visibility" text DEFAULT 'private' NOT NULL;--> statement-breakpoint
UPDATE "kit_sources"
SET
  "owner_workspace_id" = COALESCE("owner_workspace_id", "workspace_id"),
  "visibility" = CASE WHEN "workspace_id" IS NULL THEN 'public' ELSE 'private' END;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kit_sources_owner_workspace_id_idx" ON "kit_sources" ("owner_workspace_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kit_sources_visibility_idx" ON "kit_sources" ("visibility");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "kit_sources_owner_workspace_slug_uidx" ON "kit_sources" ("owner_workspace_id","slug");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "kit_sources_public_slug_uidx" ON "kit_sources" ("slug") WHERE "visibility" = 'public';--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'kit_sources_visibility_check'
      AND conrelid = 'kit_sources'::regclass
  ) THEN
    ALTER TABLE "kit_sources" ADD CONSTRAINT "kit_sources_visibility_check" CHECK ("visibility" IN ('private', 'public'));
  END IF;
END $$;

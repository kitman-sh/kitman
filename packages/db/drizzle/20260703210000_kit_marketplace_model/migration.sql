ALTER TABLE "kit_sources" ADD COLUMN IF NOT EXISTS "visibility" text DEFAULT 'public' NOT NULL;--> statement-breakpoint
ALTER TABLE "kit_sources" ADD COLUMN IF NOT EXISTS "lifecycle_status" text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "kit_versions" ADD COLUMN IF NOT EXISTS "compatibility_json" jsonb DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "kit_versions" ADD COLUMN IF NOT EXISTS "lifecycle_status" text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "kit_versions" ADD COLUMN IF NOT EXISTS "review_metadata_json" jsonb DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "kit_installations" ADD COLUMN IF NOT EXISTS "lifecycle_status" text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "kit_installations" ADD COLUMN IF NOT EXISTS "installed_by_actor_type" text;--> statement-breakpoint
ALTER TABLE "kit_installations" ADD COLUMN IF NOT EXISTS "installed_by_actor_id" text;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "kit_activations" (
	"id" text PRIMARY KEY,
	"kit_installation_id" text NOT NULL,
	"kit_source_id" text NOT NULL,
	"kit_version_id" text,
	"scope_type" text NOT NULL,
	"scope_id" text NOT NULL,
	"activation_type" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"active_through" text,
	"metadata_json" jsonb DEFAULT '{}' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kit_sources_visibility_idx" ON "kit_sources" ("visibility");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kit_sources_lifecycle_status_idx" ON "kit_sources" ("lifecycle_status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kit_versions_lifecycle_status_idx" ON "kit_versions" ("lifecycle_status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kit_installations_lifecycle_status_idx" ON "kit_installations" ("lifecycle_status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kit_activations_installation_id_idx" ON "kit_activations" ("kit_installation_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kit_activations_kit_source_id_idx" ON "kit_activations" ("kit_source_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kit_activations_scope_idx" ON "kit_activations" ("scope_type","scope_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "kit_activations_scope_source_type_uidx" ON "kit_activations" ("scope_type","scope_id","kit_source_id","activation_type");--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'kit_activations_kit_installation_id_kit_installations_id_fkey'
      AND conrelid = 'kit_activations'::regclass
  ) THEN
    ALTER TABLE "kit_activations" ADD CONSTRAINT "kit_activations_kit_installation_id_kit_installations_id_fkey" FOREIGN KEY ("kit_installation_id") REFERENCES "kit_installations"("id") ON DELETE CASCADE;
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'kit_activations_kit_source_id_kit_sources_id_fkey'
      AND conrelid = 'kit_activations'::regclass
  ) THEN
    ALTER TABLE "kit_activations" ADD CONSTRAINT "kit_activations_kit_source_id_kit_sources_id_fkey" FOREIGN KEY ("kit_source_id") REFERENCES "kit_sources"("id") ON DELETE CASCADE;
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'kit_activations_version_source_fkey'
      AND conrelid = 'kit_activations'::regclass
  ) THEN
    ALTER TABLE "kit_activations" ADD CONSTRAINT "kit_activations_version_source_fkey" FOREIGN KEY ("kit_version_id","kit_source_id") REFERENCES "kit_versions"("id","kit_source_id");
  END IF;
END $$;

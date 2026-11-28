ALTER TABLE "kit_sources" ADD COLUMN IF NOT EXISTS "license_expression" text;
--> statement-breakpoint
ALTER TABLE "kit_sources"
  ADD CONSTRAINT "kit_sources_shared_license_check"
  CHECK ("visibility" = 'workspace' OR "license_expression" IS NOT NULL);

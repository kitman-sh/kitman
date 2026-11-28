ALTER TABLE "kit_sources" ADD COLUMN IF NOT EXISTS "license_expression" text;
--> statement-breakpoint
UPDATE "kit_sources"
SET "license_expression" = 'NOASSERTION'
WHERE "visibility" <> 'workspace'
  AND "license_expression" IS NULL;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'kit_sources_shared_license_check'
      AND conrelid = 'kit_sources'::regclass
  ) THEN
    ALTER TABLE "kit_sources"
      ADD CONSTRAINT "kit_sources_shared_license_check"
      CHECK ("visibility" = 'workspace' OR "license_expression" IS NOT NULL);
  END IF;
END $$;

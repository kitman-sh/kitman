DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'loop_versions_status_check'
      AND conrelid = 'loop_versions'::regclass
  ) THEN
    ALTER TABLE "loop_versions"
      ADD CONSTRAINT "loop_versions_status_check"
      CHECK ("status" IN ('draft', 'published', 'deprecated', 'disabled', 'archived'));
  END IF;
END
$$;

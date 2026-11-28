DO $$
BEGIN
  IF to_regclass('public.organizations') IS NOT NULL
    AND to_regclass('public.organizations_slug_uidx') IS NOT NULL
    AND EXISTS (
      SELECT 1
        FROM pg_constraint
       WHERE conrelid = 'public.organizations'::regclass
         AND conname = 'organizations_slug_key'
         AND contype = 'u'
    ) THEN
    DROP INDEX "organizations_slug_uidx";
  END IF;
END $$;

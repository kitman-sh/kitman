DO $$
DECLARE
  legacy_constraint_name text;
BEGIN
  IF to_regclass('public.personal_agent_identity_defaults') IS NOT NULL
    AND to_regclass('public.user') IS NOT NULL THEN
    SELECT constraint_name
      INTO legacy_constraint_name
      FROM information_schema.table_constraints
     WHERE table_schema = 'public'
       AND table_name = 'personal_agent_identity_defaults'
       AND constraint_type = 'FOREIGN KEY'
       AND constraint_name IN (
         SELECT conname
           FROM pg_constraint
          WHERE conrelid = 'public.personal_agent_identity_defaults'::regclass
            AND confrelid = 'public.user'::regclass
       );

    IF legacy_constraint_name IS NOT NULL THEN
      EXECUTE format(
        'ALTER TABLE "personal_agent_identity_defaults" DROP CONSTRAINT %I',
        legacy_constraint_name
      );
    END IF;
  END IF;

  IF to_regclass('public.personal_agent_identity_defaults') IS NOT NULL
    AND NOT EXISTS (
      SELECT 1
        FROM pg_constraint
       WHERE conrelid = 'public.personal_agent_identity_defaults'::regclass
         AND confrelid = 'public.users'::regclass
         AND contype = 'f'
    ) THEN
    ALTER TABLE "personal_agent_identity_defaults"
      ADD CONSTRAINT "personal_agent_identity_defaults_user_id_users_id_fk"
      FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;
  END IF;
END $$;

DROP TABLE IF EXISTS "user";

DO $$
BEGIN
  IF to_regclass('public.users') IS NULL THEN
    RAISE EXCEPTION 'Cannot prepare Better Auth user foreign-key bridge: users table is missing';
  END IF;

  CREATE TABLE IF NOT EXISTS "user" (
    "id" text PRIMARY KEY REFERENCES "users"("id") ON DELETE CASCADE
  );

  INSERT INTO "user" ("id")
  SELECT "id" FROM "users"
  ON CONFLICT ("id") DO NOTHING;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'loops_project_workspace_fkey'
      AND conrelid = 'loops'::regclass
  ) THEN
    ALTER TABLE "loops"
      ADD CONSTRAINT "loops_project_workspace_fkey"
      FOREIGN KEY ("project_id", "workspace_id")
      REFERENCES "projects"("id", "workspace_id")
      ON DELETE RESTRICT;
  END IF;
END
$$;

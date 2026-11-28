ALTER TABLE "runners" DROP CONSTRAINT "runners_scope_shape_check";--> statement-breakpoint
-- Personal Runners reached every Project their owner could access.
UPDATE "runners" SET "project_access_mode" = 'all' WHERE "scope_kind" = 'personal';--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_scope_shape_check" CHECK ((
        ("scope_kind" = 'workspace' AND "scope_project_id" IS NULL AND "owner_user_id" IS NULL AND "project_access_mode" IN ('all', 'selected')) OR
        ("scope_kind" = 'project' AND "scope_project_id" IS NOT NULL AND "owner_user_id" IS NULL AND "project_access_mode" IS NULL) OR
        ("scope_kind" = 'personal' AND "scope_project_id" IS NULL AND "owner_user_id" IS NOT NULL AND "project_access_mode" IS NOT NULL AND "project_access_mode" IN ('all', 'selected'))
      ));--> statement-breakpoint
CREATE OR REPLACE FUNCTION "kitman_clear_runner_project_grants_on_rescope"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.project_access_mode IS DISTINCT FROM 'selected' THEN
    DELETE FROM runner_project_grants WHERE runner_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "kitman_assert_runner_project_grant_scope"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  runner_workspace_id text;
  runner_project_access_mode text;
BEGIN
  SELECT workspace_id, project_access_mode
    INTO runner_workspace_id, runner_project_access_mode
    FROM runners
   WHERE id = NEW.runner_id;

  IF runner_workspace_id IS NULL
     OR runner_workspace_id <> NEW.workspace_id
     OR runner_project_access_mode IS DISTINCT FROM 'selected' THEN
    RAISE EXCEPTION 'Runner Project grants require a same-Workspace Runner with selected Project access';
  END IF;

  RETURN NEW;
END;
$$;

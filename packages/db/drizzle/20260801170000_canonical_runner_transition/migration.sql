DO $$
BEGIN
  IF to_regclass('public.agent_runners') IS NOT NULL
    AND to_regclass('public.runners') IS NULL THEN
    ALTER TABLE "agent_runners" RENAME TO "runners";
  END IF;

  IF to_regclass('public.agent_runner_replicas') IS NOT NULL
    AND to_regclass('public.runner_replicas') IS NULL THEN
    ALTER TABLE "agent_runner_replicas" RENAME TO "runner_replicas";
    ALTER TABLE "runner_replicas" RENAME COLUMN "agent_runner_id" TO "runner_id";
  END IF;

  IF to_regclass('public.agent_runner_project_grants') IS NOT NULL
    AND to_regclass('public.runner_project_grants') IS NULL THEN
    ALTER TABLE "agent_runner_project_grants" RENAME TO "runner_project_grants";
    ALTER TABLE "runner_project_grants" RENAME COLUMN "agent_runner_id" TO "runner_id";
  END IF;
END $$;
--> statement-breakpoint
DO $$
DECLARE
  legacy_prefix text;
  canonical_prefix text;
  constraint_record record;
  index_record record;
BEGIN
  FOR legacy_prefix, canonical_prefix IN
    VALUES
      ('agent_runner_project_grants', 'runner_project_grants'),
      ('agent_runner_replicas', 'runner_replicas'),
      ('agent_runners', 'runners')
  LOOP
    FOR constraint_record IN
      SELECT conrelid::regclass AS relation_name, conname
      FROM pg_constraint
      WHERE connamespace = 'public'::regnamespace
        AND conname LIKE legacy_prefix || '%'
    LOOP
      EXECUTE format(
        'ALTER TABLE %s RENAME CONSTRAINT %I TO %I',
        constraint_record.relation_name,
        constraint_record.conname,
        replace(constraint_record.conname, legacy_prefix, canonical_prefix)
      );
    END LOOP;

    FOR index_record IN
      SELECT index_class.relname
      FROM pg_class index_class
      JOIN pg_namespace index_namespace ON index_namespace.oid = index_class.relnamespace
      WHERE index_namespace.nspname = 'public'
        AND index_class.relkind = 'i'
        AND index_class.relname LIKE legacy_prefix || '%'
    LOOP
      EXECUTE format(
        'ALTER INDEX public.%I RENAME TO %I',
        index_record.relname,
        replace(index_record.relname, legacy_prefix, canonical_prefix)
      );
    END LOOP;
  END LOOP;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "agent_runners_personal_owner_scope_trigger" ON "runners";
DROP TRIGGER IF EXISTS "agent_runners_identity_scope_trigger" ON "runners";
DROP TRIGGER IF EXISTS "agent_runners_clear_project_grants_trigger" ON "runners";
DROP TRIGGER IF EXISTS "agent_runner_project_grants_scope_trigger" ON "runner_project_grants";
DROP TRIGGER IF EXISTS "runners_personal_owner_scope_trigger" ON "runners";
DROP TRIGGER IF EXISTS "runners_identity_scope_trigger" ON "runners";
DROP TRIGGER IF EXISTS "runners_clear_project_grants_trigger" ON "runners";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "kitman_assert_runner_personal_owner_scope"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.scope_kind = 'personal' AND NOT EXISTS (
    SELECT 1 FROM members
    WHERE organization_id = NEW.workspace_id AND user_id = NEW.owner_user_id
  ) THEN
    RAISE EXCEPTION 'Personal Runner owner must belong to the runner Workspace';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "kitman_assert_runner_identity_scope"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE identity_workspace_id text;
BEGIN
  SELECT NULLIF((CASE WHEN pg_input_is_valid(metadata, 'jsonb')
    AND jsonb_typeof(metadata::jsonb) = 'object'
    AND jsonb_typeof(metadata::jsonb -> 'workspaceId') = 'string'
    THEN metadata::jsonb ELSE '{}'::jsonb END)->>'workspaceId', '')
  INTO identity_workspace_id FROM agents WHERE id = NEW.agent_identity_id;
  IF identity_workspace_id IS NULL OR identity_workspace_id <> NEW.workspace_id THEN
    RAISE EXCEPTION 'Runner AgentIdentity must belong to the runner Workspace';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "kitman_assert_agent_identity_runner_scope"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE identity_workspace_id text;
BEGIN
  identity_workspace_id := NULLIF((CASE WHEN pg_input_is_valid(NEW.metadata, 'jsonb')
    AND jsonb_typeof(NEW.metadata::jsonb) = 'object'
    AND jsonb_typeof(NEW.metadata::jsonb -> 'workspaceId') = 'string'
    THEN NEW.metadata::jsonb ELSE '{}'::jsonb END)->>'workspaceId', '');
  IF EXISTS (
    SELECT 1 FROM runners runner
    WHERE runner.agent_identity_id = NEW.id
      AND (identity_workspace_id IS NULL OR runner.workspace_id <> identity_workspace_id)
  ) THEN
    RAISE EXCEPTION 'AgentIdentity Workspace cannot diverge from a Runner Workspace';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "kitman_clear_runner_project_grants_on_rescope"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.scope_kind <> 'workspace' OR NEW.project_access_mode <> 'selected' THEN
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
  runner_scope_kind text;
  runner_project_access_mode text;
BEGIN
  SELECT workspace_id, scope_kind, project_access_mode
    INTO runner_workspace_id, runner_scope_kind, runner_project_access_mode
    FROM runners
   WHERE id = NEW.runner_id;

  IF runner_workspace_id IS NULL
     OR runner_workspace_id <> NEW.workspace_id
     OR runner_scope_kind <> 'workspace'
     OR runner_project_access_mode <> 'selected' THEN
    RAISE EXCEPTION 'Runner Project grants require a same-Workspace selected workspace runner';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "runners_personal_owner_scope_trigger"
BEFORE INSERT OR UPDATE OF workspace_id, scope_kind, owner_user_id ON "runners"
FOR EACH ROW EXECUTE FUNCTION "kitman_assert_runner_personal_owner_scope"();
CREATE TRIGGER "runners_identity_scope_trigger"
BEFORE INSERT OR UPDATE OF workspace_id, agent_identity_id ON "runners"
FOR EACH ROW EXECUTE FUNCTION "kitman_assert_runner_identity_scope"();
DROP TRIGGER IF EXISTS "agents_runner_scope_trigger" ON "agents";
CREATE TRIGGER "agents_runner_scope_trigger"
BEFORE UPDATE OF metadata ON "agents"
FOR EACH ROW EXECUTE FUNCTION "kitman_assert_agent_identity_runner_scope"();
CREATE TRIGGER "runners_clear_project_grants_trigger"
AFTER UPDATE OF scope_kind, project_access_mode ON "runners"
FOR EACH ROW EXECUTE FUNCTION "kitman_clear_runner_project_grants_on_rescope"();
DROP TRIGGER IF EXISTS "runner_project_grants_scope_trigger" ON "runner_project_grants";
CREATE TRIGGER "runner_project_grants_scope_trigger"
BEFORE INSERT OR UPDATE OF runner_id, workspace_id, project_id ON "runner_project_grants"
FOR EACH ROW EXECUTE FUNCTION "kitman_assert_runner_project_grant_scope"();

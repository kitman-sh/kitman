-- The claim-hardening migration installs scope triggers that inspect the
-- legacy text metadata column. Keep malformed and non-string workspace
-- metadata fail-closed without allowing a raw jsonb cast error to escape
-- from a trigger.
CREATE OR REPLACE FUNCTION "kitman_assert_agent_runner_identity_scope"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  identity_workspace_id text;
BEGIN
  SELECT NULLIF(
           (CASE
              WHEN pg_input_is_valid(metadata, 'jsonb') THEN
                CASE
                  WHEN jsonb_typeof(metadata::jsonb) = 'object'
                    AND jsonb_typeof(metadata::jsonb -> 'workspaceId') = 'string'
                    THEN metadata::jsonb
                  ELSE '{}'::jsonb
                END
              ELSE '{}'::jsonb
            END)->>'workspaceId',
           ''
         )
    INTO identity_workspace_id
    FROM agents
   WHERE id = NEW.agent_identity_id;

  IF identity_workspace_id IS NULL OR identity_workspace_id <> NEW.workspace_id THEN
    RAISE EXCEPTION 'AgentRunner AgentIdentity must belong to the runner Workspace';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "kitman_assert_agent_identity_runner_scope"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  identity_workspace_id text;
BEGIN
  identity_workspace_id := NULLIF(
    (CASE
       WHEN pg_input_is_valid(NEW.metadata, 'jsonb') THEN
         CASE
           WHEN jsonb_typeof(NEW.metadata::jsonb) = 'object'
             AND jsonb_typeof(NEW.metadata::jsonb -> 'workspaceId') = 'string'
             THEN NEW.metadata::jsonb
           ELSE '{}'::jsonb
         END
       ELSE '{}'::jsonb
     END)->>'workspaceId',
    ''
  );

  IF EXISTS (
    SELECT 1
      FROM agent_runners runner
     WHERE runner.agent_identity_id = NEW.id
       AND (identity_workspace_id IS NULL OR runner.workspace_id <> identity_workspace_id)
  ) THEN
    RAISE EXCEPTION 'AgentIdentity Workspace cannot diverge from an AgentRunner Workspace';
  END IF;

  RETURN NEW;
END;
$$;

ALTER TABLE "agent_runs"
  ADD COLUMN IF NOT EXISTS "routing_revision" integer DEFAULT 1 NOT NULL;

UPDATE "agent_runs"
SET "routing_revision" = 1
WHERE "routing_revision" IS NULL;

ALTER TABLE "agent_runs"
  ADD CONSTRAINT "agent_runs_routing_revision_check"
  CHECK ("routing_revision" > 0);

-- Legacy AgentIdentity rows predate the Workspace marker used by runner
-- authorization. Only identities bound to one unambiguous Workspace are
-- backfilled; an identity bound across Workspaces remains fail-closed.
WITH single_workspace_runner AS (
  SELECT "agent_identity_id", min("workspace_id") AS "workspace_id"
    FROM "agent_runners"
   GROUP BY "agent_identity_id"
  HAVING count(DISTINCT "workspace_id") = 1
)
UPDATE "agents" identity
   SET "metadata" = (
         CASE
           WHEN identity."metadata" IS NULL OR btrim(identity."metadata") = '' THEN '{}'::jsonb
           WHEN pg_input_is_valid(identity."metadata", 'jsonb')
             AND jsonb_typeof(identity."metadata"::jsonb) = 'object' THEN identity."metadata"::jsonb
           ELSE '{}'::jsonb
         END || jsonb_build_object('workspaceId', single_workspace_runner."workspace_id")
       )::text,
       "updated_at" = clock_timestamp()
  FROM single_workspace_runner
 WHERE identity."id" = single_workspace_runner."agent_identity_id";

UPDATE "agent_runs" run
SET "lease_owner_id" = NULL,
       "lease_expires_at" = NULL,
       "last_heartbeat_at" = NULL,
       "work_unit_lease_owner_id" = NULL,
       "work_unit_runner_replica_id" = NULL,
       "work_unit_lease_id" = NULL,
       "work_unit_fencing_token" = NULL,
       "work_unit_capacity_slot" = NULL,
       "work_unit_lease_expires_at" = NULL,
       "work_unit_last_heartbeat_at" = NULL,
       "status" = CASE
         WHEN run."status" IN ('claimed', 'running', 'blocked') THEN 'expired'
         ELSE run."status"
       END
 WHERE run."work_unit_runner_replica_id" IS NULL
    OR num_nonnulls(
         run."work_unit_lease_owner_id",
         run."work_unit_runner_replica_id",
         run."work_unit_lease_id",
         run."work_unit_fencing_token",
         run."work_unit_capacity_slot",
         run."work_unit_lease_expires_at"
       ) NOT IN (0, 6)
    OR NOT EXISTS (
      SELECT 1
        FROM "agent_runner_replicas" replica
        JOIN "agent_runners" runner ON runner."id" = replica."agent_runner_id"
       WHERE replica."id" = run."work_unit_runner_replica_id"
         AND replica."workspace_id" = run."workspace_id"
         AND runner."workspace_id" = run."workspace_id"
         AND run."work_unit_lease_owner_id" = runner."id"
    );

UPDATE "workflow_run_step_states" step
   SET "lease_owner_id" = NULL,
       "lease_runner_replica_id" = NULL,
       "lease_id" = NULL,
       "fencing_token" = NULL,
       "capacity_slot" = NULL,
       "lease_expires_at" = NULL,
       "last_heartbeat_at" = NULL,
       "waiting_for_json" = NULL,
       "status" = CASE WHEN step."status" = 'running' THEN 'waiting' ELSE step."status" END
 WHERE step."lease_runner_replica_id" IS NULL
    OR num_nonnulls(
         step."lease_owner_id",
         step."lease_runner_replica_id",
         step."lease_id",
         step."fencing_token",
         step."capacity_slot",
         step."lease_expires_at"
       ) NOT IN (0, 6)
    OR NOT EXISTS (
      SELECT 1
        FROM "agent_runner_replicas" replica
        JOIN "agent_runners" runner ON runner."id" = replica."agent_runner_id"
       WHERE replica."id" = step."lease_runner_replica_id"
         AND replica."workspace_id" = step."workspace_id"
         AND runner."workspace_id" = step."workspace_id"
         AND step."lease_owner_id" = runner."id"
    );

UPDATE "agent_runner_replicas" replica
   SET "workspace_id" = runner."workspace_id"
  FROM "agent_runners" runner
 WHERE runner."id" = replica."agent_runner_id"
   AND replica."workspace_id" <> runner."workspace_id";

DELETE FROM "agent_runner_replicas" replica
 WHERE NOT EXISTS (
   SELECT 1
     FROM "agent_runners" runner
    WHERE runner."id" = replica."agent_runner_id"
      AND runner."workspace_id" = replica."workspace_id"
 );

ALTER TABLE "agent_runner_replicas"
  DROP CONSTRAINT IF EXISTS "agent_runner_replicas_agent_runner_id_agent_runners_id_fk";

CREATE UNIQUE INDEX IF NOT EXISTS "agent_runner_replicas_id_workspace_uidx"
  ON "agent_runner_replicas" USING btree ("id", "workspace_id");

ALTER TABLE "agent_runs"
  DROP CONSTRAINT IF EXISTS "agent_runs_work_unit_runner_replica_id_agent_runner_replicas_id_fk";

ALTER TABLE "workflow_run_step_states"
  DROP CONSTRAINT IF EXISTS "workflow_run_step_states_lease_runner_replica_id_agent_runner_replicas_id_fk";

ALTER TABLE "agent_runner_replicas"
  ADD CONSTRAINT "agent_runner_replicas_runner_workspace_fkey"
  FOREIGN KEY ("agent_runner_id", "workspace_id")
  REFERENCES "public"."agent_runners" ("id", "workspace_id")
  ON DELETE cascade ON UPDATE no action;

ALTER TABLE "agent_runs"
  ADD CONSTRAINT "agent_runs_lease_replica_workspace_fkey"
  FOREIGN KEY ("work_unit_runner_replica_id", "workspace_id")
  REFERENCES "public"."agent_runner_replicas" ("id", "workspace_id")
  ON DELETE no action ON UPDATE no action;

ALTER TABLE "workflow_run_step_states"
  ADD CONSTRAINT "workflow_run_step_states_lease_replica_workspace_fkey"
  FOREIGN KEY ("lease_runner_replica_id", "workspace_id")
  REFERENCES "public"."agent_runner_replicas" ("id", "workspace_id")
  ON DELETE no action ON UPDATE no action;

CREATE OR REPLACE FUNCTION "kitman_assert_agent_runner_personal_owner_scope"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.scope_kind = 'personal' AND NOT EXISTS (
    SELECT 1
      FROM members
     WHERE organization_id = NEW.workspace_id
       AND user_id = NEW.owner_user_id
  ) THEN
    RAISE EXCEPTION 'Personal AgentRunner owner must belong to the runner Workspace';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "agent_runners_personal_owner_scope_trigger" ON "agent_runners";
CREATE TRIGGER "agent_runners_personal_owner_scope_trigger"
BEFORE INSERT OR UPDATE OF workspace_id, scope_kind, owner_user_id
ON "agent_runners"
FOR EACH ROW
EXECUTE FUNCTION "kitman_assert_agent_runner_personal_owner_scope"();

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

DROP TRIGGER IF EXISTS "agent_runners_identity_scope_trigger" ON "agent_runners";
CREATE TRIGGER "agent_runners_identity_scope_trigger"
BEFORE INSERT OR UPDATE OF workspace_id, agent_identity_id
ON "agent_runners"
FOR EACH ROW
EXECUTE FUNCTION "kitman_assert_agent_runner_identity_scope"();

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

DROP TRIGGER IF EXISTS "agents_runner_scope_trigger" ON "agents";
CREATE TRIGGER "agents_runner_scope_trigger"
BEFORE UPDATE OF metadata
ON "agents"
FOR EACH ROW
EXECUTE FUNCTION "kitman_assert_agent_identity_runner_scope"();

CREATE OR REPLACE FUNCTION "kitman_clear_agent_runner_project_grants_on_rescope"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.scope_kind <> 'workspace' OR NEW.project_access_mode <> 'selected' THEN
    DELETE FROM agent_runner_project_grants
     WHERE agent_runner_id = NEW.id;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "agent_runners_clear_project_grants_trigger" ON "agent_runners";
CREATE TRIGGER "agent_runners_clear_project_grants_trigger"
AFTER UPDATE OF scope_kind, project_access_mode
ON "agent_runners"
FOR EACH ROW
EXECUTE FUNCTION "kitman_clear_agent_runner_project_grants_on_rescope"();

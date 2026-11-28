ALTER TABLE "runners" ADD COLUMN "credential_provisioned_at" timestamp;--> statement-breakpoint
-- Provisioning wrote the Runner into its identity's metadata; that names the Runner only where the Runner names it back.
UPDATE "runners" SET "credential_provisioned_at" = COALESCE("agents"."activated_at", "agents"."updated_at")
FROM "agents"
WHERE "agents"."id" = "runners"."agent_identity_id"
  AND pg_input_is_valid("agents"."metadata", 'jsonb')
  AND jsonb_typeof("agents"."metadata"::jsonb) = 'object'
  AND "agents"."metadata"::jsonb ->> 'runnerId' = "runners"."id";--> statement-breakpoint
CREATE UNIQUE INDEX "runners_provisioned_agent_identity_uidx" ON "runners" ("agent_identity_id") WHERE "credential_provisioned_at" IS NOT NULL;--> statement-breakpoint
DROP TRIGGER IF EXISTS "agents_runner_scope_trigger" ON "agents";--> statement-breakpoint
DROP FUNCTION IF EXISTS "kitman_assert_agent_identity_runner_scope"();--> statement-breakpoint
-- An identity's Runners and personal identity default all name one Workspace.
CREATE OR REPLACE FUNCTION "kitman_assert_runner_identity_scope"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM runners
    WHERE agent_identity_id = NEW.agent_identity_id AND id <> NEW.id AND workspace_id <> NEW.workspace_id
  ) OR EXISTS (
    SELECT 1 FROM personal_agent_identity_defaults
    WHERE agent_identity_id = NEW.agent_identity_id AND workspace_id <> NEW.workspace_id
  ) THEN
    RAISE EXCEPTION 'Runner AgentIdentity must belong to the runner Workspace';
  END IF;
  RETURN NEW;
END;
$$;

ALTER TABLE "agent_runners"
  ADD COLUMN IF NOT EXISTS "scope_kind" text DEFAULT 'workspace' NOT NULL;

ALTER TABLE "agent_runners"
  ADD COLUMN IF NOT EXISTS "scope_project_id" text;

ALTER TABLE "agent_runners"
  ADD COLUMN IF NOT EXISTS "owner_user_id" text;

ALTER TABLE "agent_runners"
  ADD COLUMN IF NOT EXISTS "project_access_mode" text;

UPDATE "agent_runners"
SET "scope_kind" = 'workspace',
    "project_access_mode" = 'all'
WHERE "scope_kind" IS NULL
   OR "project_access_mode" IS NULL;

ALTER TABLE "agent_runners"
  ADD CONSTRAINT "agent_runners_scope_shape_check"
  CHECK (
    ("scope_kind" = 'workspace' AND "scope_project_id" IS NULL AND "owner_user_id" IS NULL AND "project_access_mode" IN ('all', 'selected')) OR
    ("scope_kind" = 'project' AND "scope_project_id" IS NOT NULL AND "owner_user_id" IS NULL AND "project_access_mode" IS NULL) OR
    ("scope_kind" = 'personal' AND "scope_project_id" IS NULL AND "owner_user_id" IS NOT NULL AND "project_access_mode" IS NULL)
  );

ALTER TABLE "agent_runners"
  ADD CONSTRAINT "agent_runners_owner_user_id_users_id_fk"
  FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id")
  ON DELETE restrict ON UPDATE no action;

ALTER TABLE "agent_runners"
  ADD CONSTRAINT "agent_runners_scope_project_workspace_fkey"
  FOREIGN KEY ("scope_project_id", "workspace_id")
  REFERENCES "public"."projects"("id", "workspace_id")
  ON DELETE restrict ON UPDATE no action;

CREATE UNIQUE INDEX IF NOT EXISTS "agent_runners_id_workspace_id_uidx"
  ON "agent_runners" USING btree ("id", "workspace_id");

CREATE INDEX IF NOT EXISTS "agent_runners_scope_idx"
  ON "agent_runners" USING btree ("workspace_id", "scope_kind", "scope_project_id", "owner_user_id");

CREATE TABLE IF NOT EXISTS "agent_runner_project_grants" (
  "id" text PRIMARY KEY NOT NULL,
  "agent_runner_id" text NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text NOT NULL,
  "created_by_user_id" text,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

ALTER TABLE "agent_runner_project_grants"
  ADD CONSTRAINT "agent_runner_project_grants_runner_workspace_fkey"
  FOREIGN KEY ("agent_runner_id", "workspace_id")
  REFERENCES "public"."agent_runners"("id", "workspace_id")
  ON DELETE cascade ON UPDATE no action;

ALTER TABLE "agent_runner_project_grants"
  ADD CONSTRAINT "agent_runner_project_grants_project_workspace_fkey"
  FOREIGN KEY ("project_id", "workspace_id")
  REFERENCES "public"."projects"("id", "workspace_id")
  ON DELETE cascade ON UPDATE no action;

ALTER TABLE "agent_runner_project_grants"
  ADD CONSTRAINT "agent_runner_project_grants_created_by_user_id_users_id_fk"
  FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id")
  ON DELETE set null ON UPDATE no action;

CREATE UNIQUE INDEX IF NOT EXISTS "agent_runner_project_grants_runner_project_uidx"
  ON "agent_runner_project_grants" USING btree ("agent_runner_id", "project_id");

CREATE INDEX IF NOT EXISTS "agent_runner_project_grants_workspace_project_idx"
  ON "agent_runner_project_grants" USING btree ("workspace_id", "project_id");

CREATE INDEX IF NOT EXISTS "agent_runner_project_grants_runner_idx"
  ON "agent_runner_project_grants" USING btree ("agent_runner_id");

CREATE OR REPLACE FUNCTION "kitman_assert_agent_runner_project_grant_scope"()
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
    FROM agent_runners
   WHERE id = NEW.agent_runner_id;

  IF runner_workspace_id IS NULL
     OR runner_workspace_id <> NEW.workspace_id
     OR runner_scope_kind <> 'workspace'
     OR runner_project_access_mode <> 'selected' THEN
    RAISE EXCEPTION 'AgentRunner Project grants require a same-Workspace selected workspace runner';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "agent_runner_project_grants_scope_trigger" ON "agent_runner_project_grants";
CREATE TRIGGER "agent_runner_project_grants_scope_trigger"
BEFORE INSERT OR UPDATE OF agent_runner_id, workspace_id, project_id
ON "agent_runner_project_grants"
FOR EACH ROW
EXECUTE FUNCTION "kitman_assert_agent_runner_project_grant_scope"();

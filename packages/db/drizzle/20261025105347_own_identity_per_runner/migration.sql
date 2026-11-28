-- Every Runner without a provisioned credential gets its own identity and host, keeping its old identity's grants.
DO $$
DECLARE
  runner record;
  new_host text;
  new_identity text;
BEGIN
  FOR runner IN
    SELECT "runners"."id", "runners"."name", "runners"."agent_identity_id", "users"."id" AS "user_id"
    FROM "runners"
    LEFT JOIN "users" ON "users"."id" = COALESCE("runners"."owner_user_id", "runners"."created_by_user_id")
    WHERE "runners"."credential_provisioned_at" IS NULL
  LOOP
    new_host := gen_random_uuid()::text;
    new_identity := gen_random_uuid()::text;

    INSERT INTO "agent_hosts" ("id", "name", "user_id", "status", "created_at", "updated_at")
    VALUES (new_host, runner."name", runner."user_id", 'active', now(), now());

    INSERT INTO "agents" ("id", "name", "host_id", "status", "mode", "public_key", "created_at", "updated_at")
    VALUES (new_identity, runner."name", new_host, 'active', 'autonomous', 'pending-public-key', now(), now());

    INSERT INTO "agent_capability_grants" ("id", "agent_id", "capability", "granted_by", "status", "reason", "constraints", "created_at", "updated_at")
    SELECT gen_random_uuid()::text, new_identity, "capability", "granted_by", 'active', "reason", "constraints", now(), now()
    FROM "agent_capability_grants"
    WHERE "agent_id" = runner."agent_identity_id" AND "status" = 'active';

    UPDATE "runners"
    SET "agent_identity_id" = new_identity, "credential_host_id" = new_host, "updated_at" = now()
    WHERE "id" = runner."id";
  END LOOP;
END $$;

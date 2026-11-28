import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261025105347_own_identity_per_runner'

contract('Own identity per Runner migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect(
      'gives a Runner on the disabled shared personal identity its own active one, and leaves a provisioned Runner be',
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient

          yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
          yield* sql`INSERT INTO users (id, name, email) VALUES ('ada', 'Ada', 'ada@example.test')`
          yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at) VALUES ('ada-member', 'acme', 'ada', 'member', now())`
          yield* sql`INSERT INTO agent_hosts (id, user_id, status, created_at, updated_at) VALUES
            ('shared-host', 'ada', 'expired', now(), now()),
            ('server-host', 'ada', 'active', now(), now())`
          yield* sql`INSERT INTO agents (id, name, host_id, status, mode, public_key, created_at, updated_at) VALUES
            ('shared', 'Ada''s agent', 'shared-host', 'disabled', 'autonomous', 'pending-public-key', now(), now()),
            ('server', 'server', 'server-host', 'active', 'autonomous', '{"kty":"OKP"}', now(), now())`
          yield* sql`INSERT INTO agent_capability_grants (id, agent_id, capability, granted_by, status, created_at, updated_at)
            VALUES ('grant', 'shared', 'kitman_get_task', 'ada', 'active', now(), now())`
          yield* sql`INSERT INTO personal_agent_identity_defaults (id, workspace_id, user_id, purpose, agent_identity_id, created_at, updated_at)
            VALUES ('default', 'acme', 'ada', 'personal_development_v1', 'shared', now(), now())`
          yield* sql`INSERT INTO runners (id, workspace_id, agent_identity_id, scope_kind, owner_user_id, project_access_mode, credential_host_id, name, capabilities_json, created_by_user_id, created_at, updated_at, credential_provisioned_at) VALUES
            ('laptop', 'acme', 'shared', 'personal', 'ada', 'all', NULL, 'mk-desktop', '{}', 'ada', now(), now(), NULL),
            ('server-runner', 'acme', 'server', 'workspace', NULL, 'all', 'server-host', 'Server', '{}', 'ada', now(), now(), now())`

          yield* (yield* Migrations).apply(migration)

          const [laptop] = yield* sql`
            SELECT runners.agent_identity_id AS identity, agents.status AS identity_status, agents.public_key,
              agent_hosts.status AS host_status, agent_hosts.user_id AS host_user,
              runners.credential_host_id = agents.host_id AS credential_host,
              (SELECT string_agg(capability, ',') FROM agent_capability_grants WHERE agent_id = agents.id) AS grants
            FROM runners
            JOIN agents ON agents.id = runners.agent_identity_id
            JOIN agent_hosts ON agent_hosts.id = agents.host_id
            WHERE runners.id = 'laptop'`

          expect(laptop?.identity).not.toBe('shared')
          expect(laptop).toMatchObject({
            identity_status: 'active',
            public_key: 'pending-public-key',
            host_status: 'active',
            host_user: 'ada',
            credential_host: true,
            grants: 'kitman_get_task'
          })

          expect(
            yield* sql`SELECT agent_identity_id, credential_host_id FROM runners WHERE id = 'server-runner'`
          ).toEqual([{ agent_identity_id: 'server', credential_host_id: 'server-host' }])
          expect(yield* sql`SELECT status FROM agents WHERE id IN ('shared', 'server') ORDER BY id`).toEqual([
            { status: 'active' },
            { status: 'disabled' }
          ])
        })
    )
  })
})

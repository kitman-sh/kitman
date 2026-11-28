import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261018165020_runner_credential_provisioned'

contract('Runner credential provisioned migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('marks a Runner provisioned only where the Runner its identity names names that identity', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO agent_hosts (id, status, created_at, updated_at) VALUES ('host', 'active', now(), now())`
        yield* sql`INSERT INTO agents (id, name, host_id, mode, public_key, metadata, activated_at, created_at, updated_at) VALUES
          ('bound', 'bound', 'host', 'autonomous', '{}', '{"workspaceId": "acme", "runnerId": "bound-runner"}', '2026-10-01', now(), now()),
          ('claims', 'claims', 'host', 'autonomous', '{}', '{"workspaceId": "acme", "runnerId": "other-runner"}', now(), now(), now()),
          ('other', 'other', 'host', 'autonomous', '{}', '{"workspaceId": "acme"}', now(), now(), now())`
        yield* sql`INSERT INTO runners (id, workspace_id, agent_identity_id, project_access_mode, name, capabilities_json, created_at, updated_at) VALUES
          ('bound-runner', 'acme', 'bound', 'all', 'Bound', '{}', now(), now()),
          ('second-runner', 'acme', 'bound', 'all', 'Second', '{}', now(), now()),
          ('other-runner', 'acme', 'other', 'all', 'Other', '{}', now(), now()),
          ('claims-runner', 'acme', 'claims', 'all', 'Claims', '{}', now(), now())`

        yield* (yield* Migrations).apply(migration)

        expect(
          yield* sql<{ readonly id: string; readonly provisioned: string | null }>`
            SELECT id, to_char(credential_provisioned_at, 'YYYY-MM-DD') AS provisioned FROM runners ORDER BY id`
        ).toEqual([
          { id: 'bound-runner', provisioned: '2026-10-01' },
          { id: 'claims-runner', provisioned: null },
          { id: 'other-runner', provisioned: null },
          { id: 'second-runner', provisioned: null }
        ])
      })
    )

    it.effect("binds a Runner's identity to one Workspace through Kitman rows, not metadata", () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('globex', 'Globex', 'globex', now())`
        yield* sql`INSERT INTO agents (id, name, host_id, mode, public_key, metadata, created_at, updated_at)
          VALUES ('fresh', 'fresh', 'host', 'autonomous', '{}', '{"workspaceId": "globex"}', now(), now())`
        yield* sql`INSERT INTO runners (id, workspace_id, agent_identity_id, project_access_mode, name, capabilities_json, created_at, updated_at)
          VALUES ('fresh-runner', 'acme', 'fresh', 'all', 'Fresh', '{}', now(), now())`

        const elsewhere = yield* Effect.flip(
          sql`INSERT INTO runners (id, workspace_id, agent_identity_id, project_access_mode, name, capabilities_json, created_at, updated_at)
            VALUES ('elsewhere-runner', 'globex', 'fresh', 'all', 'Elsewhere', '{}', now(), now())`
        )

        expect(elsewhere).toMatchObject({
          cause: { cause: { message: 'Runner AgentIdentity must belong to the runner Workspace' } }
        })

        const twice = yield* Effect.flip(
          sql`UPDATE runners SET credential_provisioned_at = now() WHERE agent_identity_id = 'bound'`
        )

        expect(twice).toMatchObject({ cause: { cause: { constraint: 'runners_provisioned_agent_identity_uidx' } } })
      })
    )
  })
})

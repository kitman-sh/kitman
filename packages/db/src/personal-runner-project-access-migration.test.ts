import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261019185658_personal_runner_project_access'

contract('Personal Runner project access migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('keeps every personal Runner reaching all its owner’s Projects, and requires a mode from then on', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO users (id, name, email) VALUES ('ada', 'Ada', 'ada@example.test')`
        yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at) VALUES ('ada-member', 'acme', 'ada', 'member', now())`
        yield* sql`INSERT INTO agent_hosts (id, status, created_at, updated_at) VALUES ('host', 'active', now(), now())`
        yield* sql`INSERT INTO agents (id, name, host_id, mode, public_key, metadata, created_at, updated_at)
          VALUES ('laptop', 'laptop', 'host', 'autonomous', '{}', '{}', now(), now())`
        yield* sql`INSERT INTO runners (id, workspace_id, agent_identity_id, scope_kind, owner_user_id, name, capabilities_json, created_at, updated_at)
          VALUES ('laptop-runner', 'acme', 'laptop', 'personal', 'ada', 'Laptop', '{}', now(), now())`

        yield* (yield* Migrations).apply(migration)

        expect(yield* sql`SELECT project_access_mode FROM runners WHERE id = 'laptop-runner'`).toEqual([
          { project_access_mode: 'all' }
        ])

        const unset = yield* Effect.flip(sql`UPDATE runners SET project_access_mode = NULL WHERE id = 'laptop-runner'`)

        expect(unset).toMatchObject({ cause: { cause: { constraint: 'runners_scope_shape_check' } } })
      })
    )
  })
})

import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, migrationNamed, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = await Effect.runPromise(migrationNamed('repo_tokens'))

contract('Repository tokens migration', () => {
  layer(databaseBefore(migration))(it => {
    it.effect('has the people of each GitLab connection in use still to be told, and nobody else', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO integrations (id, workspace_id, provider, connection_key, status, settings_json, created_at, updated_at) VALUES
          ('connected', 'acme', 'gitlab', 'a', 'connected', '{}', now(), now()),
          ('degraded', 'acme', 'gitlab', 'b', 'degraded', '{}', now(), now()),
          ('disconnected', 'acme', 'gitlab', 'c', 'disconnected', '{}', now(), now()),
          ('github', 'acme', 'github', 'd', 'connected', '{}', now(), now())`

        yield* (yield* Migrations).apply(migration)

        expect(
          yield* sql<{ readonly id: string }>`SELECT id FROM integrations WHERE runner_token_notice_due ORDER BY id`
        ).toEqual([{ id: 'connected' }, { id: 'degraded' }])
      })
    )
  })
})

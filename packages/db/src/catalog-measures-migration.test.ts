import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261209132533_catalog_measures'

contract('Catalog measures at migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect(
      'sets when an already active Vision last became active to its creation, and gives catalog measures the catalog unit and direction',
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient

          yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
          yield* sql`INSERT INTO visions (id, workspace_id, name, status, created_at, updated_at)
        SELECT id, 'acme', id, status, created::timestamp, now()
        FROM (VALUES ('active', 'active', '2026-10-01 08:00'), ('paused', 'paused', '2026-10-02 08:00'), ('planned', 'planned', '2026-10-03 08:00')) AS v(id, status, created)`
          yield* sql`INSERT INTO vision_measures (id, vision_id, name, unit, direction, target, source, created_at, updated_at)
        VALUES ('bugs', 'active', 'Bugs', 'bugs', 'up', 0, 'open_bugs', now(), now()),
          ('rate', 'active', 'Rate', 'ratio', 'down', 90, 'build_finish_rate', now(), now()),
          ('users', 'active', 'Users', 'users', 'up', 100, 'recorded', now(), now())`

          yield* (yield* Migrations).apply(migration)

          expect(
            yield* sql`SELECT id, to_char(last_activated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS last_activated FROM visions ORDER BY id`
          ).toEqual([
            { id: 'active', last_activated: '2026-10-01 08:00' },
            { id: 'paused', last_activated: null },
            { id: 'planned', last_activated: null }
          ])
          expect(yield* sql`SELECT id, unit, direction FROM vision_measures ORDER BY id`).toEqual([
            { id: 'bugs', unit: 'count', direction: 'down' },
            { id: 'rate', unit: '%', direction: 'up' },
            { id: 'users', unit: 'users', direction: 'up' }
          ])
        })
    )
  })
})

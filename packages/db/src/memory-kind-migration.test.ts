import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, migrationNamed, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = await Effect.runPromise(migrationNamed('approval_question_decisions'))

contract('The kind of Memory', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('reads every existing Memory as a rule, and takes taste but no other kind after', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO memories (id, workspace_id, scope_type, scope_id, content, status, created_by_actor_type, created_by_actor_id, created_at, updated_at) VALUES
        ('accepted', 'acme', 'workspace', 'acme', 'Ship daily.', 'accepted', 'human', 'ada', now(), now()),
        ('proposed', 'acme', 'team', 'platform', 'Tabs, always.', 'proposed', 'agent', 'agent-1', now(), now())`

        yield* (yield* Migrations).apply(migration)

        expect(yield* sql`SELECT id, kind FROM memories ORDER BY id`).toEqual([
          { id: 'accepted', kind: 'rule' },
          { id: 'proposed', kind: 'rule' }
        ])

        yield* sql`INSERT INTO memories (id, workspace_id, scope_type, scope_id, kind, content, status, created_by_actor_type, created_by_actor_id, created_at, updated_at)
        VALUES ('taste', 'acme', 'workspace', 'acme', 'taste', 'Plain words over icons.', 'accepted', 'human', 'ada', now(), now())`

        const other = yield* Effect.flip(
          sql`INSERT INTO memories (id, workspace_id, scope_type, scope_id, kind, content, status, created_by_actor_type, created_by_actor_id, created_at, updated_at)
          VALUES ('fact', 'acme', 'workspace', 'acme', 'fact', 'Not a kind.', 'accepted', 'human', 'ada', now(), now())`
        )

        expect(other).toMatchObject({ cause: { cause: { constraint: 'memories_kind_check' } } })
      })
    )
  })
})

import { describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { workFollows } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { Db, DbLive } from '../infra/db'
import { listFollowRows } from './following.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `follow-pages-${createId()}`

const scope = { workspaceId: `${id}-workspace`, actorType: 'human' as const, actorId: `${id}-user` }

const database = DbLive.pipe(
  Layer.provideMerge(kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') }))
)

contract('Follow pages against Postgres', () => {
  it.effect('pages through Follows made at one instant to the microsecond, each once', () =>
    Effect.gen(function* () {
      const db = yield* Db

      yield* db.insert(workFollows).values(
        ['a', 'b', 'c'].map(suffix => ({
          id: `${id}-${suffix}`,
          ...scope,
          targetKind: 'task' as const,
          targetKey: `task:${id}-${suffix}`,
          targetJson: { kind: 'task' as const, taskId: `${id}-${suffix}` },
          preset: 'all' as const,
          createdAt: sql`'2026-06-25 10:00:00.123456'::timestamp`
        }))
      )

      const seen: string[] = []
      let cursor: string | undefined

      // Bounded, as a millisecond cursor returned the first Follow on every page.
      for (let page = 0; page < 5; page += 1) {
        const result = yield* listFollowRows(db, scope, { limit: 1, cursor })

        seen.push(...result.rows.map(row => row.id))
        cursor = result.nextCursor

        if (cursor === undefined) break
      }

      expect(seen).toEqual([`${id}-a`, `${id}-b`, `${id}-c`])
    }).pipe(Effect.provide(database))
  )
})

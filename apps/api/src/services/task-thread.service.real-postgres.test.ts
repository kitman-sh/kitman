import { describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { organizations, taskThreadEntries } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { Db, DbLive } from '../infra/db'
import { listThreadEntries } from './task-thread.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `thread-pages-${createId()}`

const workspaceId = `${id}-workspace`

const taskId = `${id}-task`

const database = DbLive.pipe(
  Layer.provideMerge(kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') }))
)

contract('Task thread pages against Postgres', () => {
  it.effect('pages through entries recorded at one instant to the microsecond', () =>
    Effect.gen(function* () {
      const db = yield* Db

      yield* db
        .insert(organizations)
        .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: sql`now()` })
      yield* seedTeam(db, { workspaceId, teamId: `${id}-team`, key: 'THR' })
      yield* seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'THR', number: 1, title: 'Thread' })
      yield* db.insert(taskThreadEntries).values(
        ['a', 'b', 'c'].map(suffix => ({
          id: `${id}-${suffix}`,
          workspaceId,
          taskId,
          kind: 'comment',
          content: suffix,
          actorType: 'system',
          actorId: 'test',
          createdAt: sql`'2026-06-25 10:00:00.123456'::timestamp`
        }))
      )

      const seen: string[] = []
      let cursor: string | undefined

      do {
        const page = yield* listThreadEntries(db, taskId, { limit: 1, cursor })

        seen.push(...page.rows.map(row => row.id))
        cursor = page.nextCursor
      } while (cursor !== undefined)

      expect(seen).toEqual([`${id}-c`, `${id}-b`, `${id}-a`])
    }).pipe(Effect.provide(database))
  )
})

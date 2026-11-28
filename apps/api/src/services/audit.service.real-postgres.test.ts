import { describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { auditEvents, organizations } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { Db, DbLive } from '../infra/db'
import { listAuditEvents } from './audit.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const workspaceId = `audit-pages-${createId()}`

const database = DbLive.pipe(
  Layer.provideMerge(kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') }))
)

contract('Audit event pages against Postgres', () => {
  it.effect('pages through events recorded at one instant to the microsecond', () =>
    Effect.gen(function* () {
      const db = yield* Db

      yield* db
        .insert(organizations)
        .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: sql`now()` })
      yield* db.insert(auditEvents).values(
        ['a', 'b', 'c'].map(suffix => ({
          id: `${workspaceId}-${suffix}`,
          workspaceId,
          actorType: 'system' as const,
          actorId: 'test',
          action: 'task_updated' as const,
          entityType: 'task',
          entityId: 'task-1',
          metadataJson: {},
          createdAt: sql`'2026-06-25 10:00:00.123456'::timestamp`
        }))
      )

      const seen: string[] = []
      let cursor: string | undefined

      do {
        const page = yield* listAuditEvents(db, {
          workspaceId,
          limit: 1,
          ...(cursor === undefined ? undefined : { cursor })
        })

        seen.push(...page.items.map(item => item.id))
        cursor = page.pageInfo?.nextCursor
      } while (cursor !== undefined)

      expect(seen).toEqual([`${workspaceId}-c`, `${workspaceId}-b`, `${workspaceId}-a`])
    }).pipe(Effect.provide(database))
  )
})

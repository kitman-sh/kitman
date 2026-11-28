import { encodeJsonStringSync } from '@kitman/core/json'
import { InternalError } from '../http-error'
import { toDate } from '@kitman/core/time'
import * as Cause from 'effect/Cause'
import { auditEvents } from '@kitman/db'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { PgDialect } from 'drizzle-orm/pg-core'
import { describe, expect, test, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { Db } from '../infra/db'
import { AuditService, AuditServiceLive, type AuditAction } from './audit.service'

function createService<DbType>(db: DbType) {
  // SAFETY: test double; only the members this test exercises are provided.
  const context = Context.empty().pipe(Context.add(Db, db as never))

  return Effect.runPromise(AuditService.pipe(Effect.provide(AuditServiceLive), Effect.provide(context)))
}

describe('AuditServiceLive', () => {
  it.effect('persists delegated actor attribution and metadata', () =>
    Effect.gen(function* () {
      const actor: ActorContext = {
        actorType: 'delegated_agent',
        actorId: 'agent-1',
        delegatedByUserId: 'user-1',
        toolName: 'OpenCode'
      }

      let insertedValues: typeof auditEvents.$inferInsert | undefined

      const db = {
        insert: <TableType>(table: TableType) => {
          expect(table).toBe(auditEvents)

          return {
            values: (values: typeof auditEvents.$inferInsert) => {
              insertedValues = values

              return {
                returning: () => Effect.succeed([values])
              }
            }
          }
        }
      }

      const service = yield* Effect.promise(() => createService(db))

      yield* service.record({
        actor,
        workspaceId: 'ws_1',
        action: 'status_changed',
        entityType: 'task',
        entityId: 'task-1',
        metadata: { from: 'incoming', to: 'blocked' }
      })

      expect(insertedValues).toMatchObject({
        workspaceId: 'ws_1',
        actorType: 'delegated_agent',
        actorId: 'agent-1',
        delegatedByUserId: 'user-1',
        action: 'status_changed',
        entityType: 'task',
        entityId: 'task-1',
        metadataJson: { from: 'incoming', to: 'blocked' }
      })
      expect(insertedValues?.id).toEqual(expect.any(String))
      expect(insertedValues?.createdAt).toBeInstanceOf(Date)
    })
  )

  it.effect('defaults metadata and delegated user for human actors', () =>
    Effect.gen(function* () {
      const actor: ActorContext = { actorType: 'human', actorId: 'user-1', userId: 'user-1' }
      let insertedValues: typeof auditEvents.$inferInsert | undefined

      const db = {
        insert: <TableType>(table: TableType) => {
          expect(table).toBe(auditEvents)

          return {
            values: (values: typeof auditEvents.$inferInsert) => {
              insertedValues = values

              return {
                returning: () => Effect.succeed([values])
              }
            }
          }
        }
      }

      const service = yield* Effect.promise(() => createService(db))

      yield* service.record({
        actor,
        workspaceId: 'ws_1',
        action: 'memory_proposed',
        entityType: 'memory',
        entityId: 'memory-1'
      })

      expect(insertedValues).toMatchObject({
        actorType: 'human',
        actorId: 'user-1',
        delegatedByUserId: null,
        metadataJson: {}
      })
    })
  )

  it.effect('persists an audit batch in one insert', () =>
    Effect.gen(function* () {
      const actor: ActorContext = { actorType: 'human', actorId: 'user-1', userId: 'user-1' }
      const insertBatchSizes: number[] = []

      const db = {
        insert: <TableType>(table: TableType) => {
          expect(table).toBe(auditEvents)

          return {
            values: (values: readonly (typeof auditEvents.$inferInsert)[]) => ({
              returning: () => {
                insertBatchSizes.push(values.length)

                return Effect.succeed(values)
              }
            })
          }
        }
      }

      const service = yield* Effect.promise(() => createService(db))
      yield* service.recordMany([
        { actor, workspaceId: 'ws_1', action: 'task_updated', entityType: 'task', entityId: 'task-1' },
        { actor, workspaceId: 'ws_1', action: 'task_updated', entityType: 'task', entityId: 'task-2' }
      ])

      expect(insertBatchSizes).toEqual([2])
    })
  )

  it.effect('lists entity audit events newest first with a bounded limit', () =>
    Effect.gen(function* () {
      const rows = [
        {
          id: 'audit-2',
          workspaceId: 'ws_1',
          actorType: 'human',
          actorId: 'user-1',
          delegatedByUserId: null,
          action: 'task_updated',
          entityType: 'task',
          entityId: 'task-1',
          metadataJson: { title: 'Updated' },
          createdAt: toDate('2026-06-25T10:00:00.000Z')
        }
      ]

      let limitedTo: number | undefined

      const db = {
        select: () => ({
          from: <TableType>(table: TableType) => {
            expect(table).toBe(auditEvents)

            return {
              where: () => ({
                orderBy: () => ({
                  limit: (limit: number) => {
                    limitedTo = limit

                    return Effect.succeed(rows)
                  }
                })
              })
            }
          }
        })
      }

      const service = yield* Effect.promise(() => createService(db))

      expect(
        yield* service.list({
          workspaceId: 'ws_1',
          entityType: 'task',
          entityId: 'task-1',
          limit: 500
        })
      ).toEqual({
        items: [
          {
            id: 'audit-2',
            workspaceId: 'ws_1',
            actorType: 'human',
            actorId: 'user-1',
            delegatedByUserId: null,
            action: 'task_updated',
            entityType: 'task',
            entityId: 'task-1',
            metadata: { title: 'Updated' },
            createdAt: '2026-06-25T10:00:00.000Z'
          }
        ],
        pageInfo: { limit: 100, hasNextPage: false }
      })
      expect(limitedTo).toBe(101)
    })
  )

  it.effect('lists workspace audit events with optional filters', () =>
    Effect.gen(function* () {
      const rows = [
        {
          id: 'audit-3',
          workspaceId: 'ws_1',
          actorType: 'delegated_agent',
          actorId: 'agent-1',
          delegatedByUserId: 'user-1',
          action: 'proposal_applied',
          entityType: 'proposal',
          entityId: 'proposal-1',
          metadataJson: { teamId: 'team-1', riskLevel: 'high' },
          createdAt: toDate('2026-06-25T11:00:00.000Z')
        }
      ]

      let limitedTo: number | undefined

      const db = {
        select: () => ({
          from: <TableType>(table: TableType) => {
            expect(table).toBe(auditEvents)

            return {
              where: () => ({
                orderBy: () => ({
                  limit: (limit: number) => {
                    limitedTo = limit

                    return Effect.succeed(rows)
                  }
                })
              })
            }
          }
        })
      }

      const service = yield* Effect.promise(() => createService(db))

      expect(
        yield* service.list({
          workspaceId: 'ws_1',
          action: 'proposal_applied',
          actorType: 'delegated_agent',
          actorId: 'agent-1',
          limit: 10
        })
      ).toEqual({
        items: [
          {
            id: 'audit-3',
            workspaceId: 'ws_1',
            actorType: 'delegated_agent',
            actorId: 'agent-1',
            delegatedByUserId: 'user-1',
            action: 'proposal_applied',
            entityType: 'proposal',
            entityId: 'proposal-1',
            metadata: { teamId: 'team-1', riskLevel: 'high' },
            createdAt: '2026-06-25T11:00:00.000Z'
          }
        ],
        pageInfo: { limit: 10, hasNextPage: false }
      })
      expect(limitedTo).toBe(11)
    })
  )

  it.effect('returns an opaque continuation from the last visible row when more events exist', () =>
    Effect.gen(function* () {
      const rows = ['audit-3', 'audit-2', 'audit-1'].map((id, index) => ({
        id,
        workspaceId: 'ws_1',
        actorType: 'human',
        actorId: 'user-1',
        delegatedByUserId: null,
        action: 'task_updated',
        entityType: 'task',
        entityId: 'task-1',
        metadataJson: {},
        createdAt: toDate(`2026-06-25T10:00:0${3 - index}.000Z`),
        cursorAt: `2026-06-25T10:00:0${3 - index}.000000`
      }))

      const db = {
        select: () => ({
          from: () => ({
            where: () => ({
              orderBy: () => ({
                limit: () => Effect.succeed(rows)
              })
            })
          })
        })
      }

      const service = yield* Effect.promise(() => createService(db))

      const result = yield* service.list({ workspaceId: 'ws_1', limit: 2 })

      expect(result.items.map(item => item.id)).toEqual(['audit-3', 'audit-2'])
      expect(result.pageInfo).toMatchObject({ limit: 2, hasNextPage: true, nextCursor: expect.any(String) })

      if (result.pageInfo?.nextCursor === undefined)
        throw new InternalError({ message: 'Expected an audit continuation cursor' })
      expect(result.pageInfo.nextCursor).not.toContain('audit-2')
      expect(result.pageInfo.nextCursor).not.toContain('2026-06-25')
    })
  )

  it.effect('applies continuation and user-visible filters before taking a bounded page', () =>
    Effect.gen(function* () {
      let whereCondition: Parameters<PgDialect['sqlToQuery']>[0] | undefined

      const db = {
        select: () => ({
          from: () => ({
            where: (condition: Parameters<PgDialect['sqlToQuery']>[0]) => {
              whereCondition = condition

              return {
                orderBy: () => ({
                  limit: () => Effect.succeed([])
                })
              }
            }
          })
        })
      }

      const service = yield* Effect.promise(() => createService(db))
      const cursor = `v2.${Buffer.from(encodeJsonStringSync(['2026-06-25T10:00:00.123456', 'audit-2'])).toString('base64url')}`

      yield* service.list({
        workspaceId: 'ws_1',
        cursor,
        search: 'release',
        target: 'proposal',
        team: 'team-1',
        task: 'task-1',
        loop: 'loop-1',
        proposal: 'proposal-1',
        risk: 'high',
        createdAfter: '2026-06-01T00:00:00.000Z'
      })

      if (whereCondition === undefined) throw new InternalError({ message: 'Expected an audit where condition' })
      const query = new PgDialect().sqlToQuery(whereCondition)
      expect(query.sql).toContain('("audit_events"."created_at", "audit_events"."id") < (')
      expect(query.sql).toContain('"audit_events"."metadata_json"->>')
      expect(query.params).toEqual(
        expect.arrayContaining([
          'ws_1',
          '%release%',
          '%proposal%',
          '%team-1%',
          '%task-1%',
          '%loop-1%',
          '%proposal-1%',
          'teamId',
          'riskLevel',
          'high',
          '2026-06-01T00:00:00.000Z',
          '2026-06-25T10:00:00.123456',
          'audit-2'
        ])
      )
    })
  )

  it.effect('rejects malformed continuation before querying audit storage', () =>
    Effect.gen(function* () {
      let selected = false

      const service = yield* Effect.promise(() =>
        createService({
          select: () => {
            selected = true
            throw new Error('must not query')
          }
        })
      )

      const impossible = `v2.${Buffer.from(encodeJsonStringSync(['2026-02-31T10:00:00.000000', 'audit-2'])).toString('base64url')}`

      for (const cursor of ['v1.not-json', impossible])
        expect(
          Cause.squash(yield* Effect.flip(Effect.sandbox(service.list({ workspaceId: 'ws_1', cursor }))))
        ).toMatchObject({ status: 400 })
      expect(selected).toBe(false)
    })
  )

  test('supports Milestone 4 audit actions', () => {
    const actions: readonly AuditAction[] = [
      'task_created',
      'status_changed',
      'human_assigned',
      'human_unassigned',
      'memory_proposed',
      'memory_approved',
      'memory_rejected',
      'memory_deprecated',
      'session_update_recorded',
      'context_pack_generated'
    ]

    expect(actions).toContain('context_pack_generated')
  })
})

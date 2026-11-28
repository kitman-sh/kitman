import { InternalError } from '../http-error'
import { toDate } from '@kitman/core/time'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { LiveEventTypes, type LiveEvent } from '@kitman/core'
import { auditEvents, teams, tasks, workFollows } from '@kitman/db'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { describe, expect, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { Db } from '../infra/db'
import { testDbValue } from '../test/db-value'
import { WorkspaceAccessService } from './workspace-access.service'
import { FollowingService, FollowingServiceLive } from './following.service'
import { LiveEventService, type LiveEventTransaction } from './live-event.service'
import type { LiveEventServiceValue } from './live-event.service'

type FollowUpdateValues = { readonly [field: string]: JsonValue }

const actor: ActorContext = {
  actorType: 'human',
  actorId: 'user-1',
  userId: 'user-1',
  workspaceId: 'workspace-1',
  activeWorkspaceId: 'workspace-1'
}

function createDb() {
  const follows: Array<typeof workFollows.$inferSelect> = []
  const audit: Array<typeof auditEvents.$inferInsert> = []
  const team = { id: 'team-1', workspaceId: 'workspace-1', teamId: 'team-1' }
  const task = { id: 'task-1', workspaceId: 'workspace-1', teamId: 'team-1' }

  let followListSelectCalls = 0

  const selectRows = <TableType>(table: TableType, requestedLimit?: number) => {
    if (table === workFollows) {
      if (requestedLimit === undefined || requestedLimit === 1) return follows
      const pageSize = requestedLimit - 1
      const offset = followListSelectCalls * pageSize
      followListSelectCalls += 1

      // A page's rows carry created_at as the cursor does, to the microsecond.
      return follows
        .slice(offset, offset + requestedLimit)
        .map(row => ({ ...row, cursorAt: `${row.createdAt.toISOString().slice(0, 23)}000` }))
    }

    if (table === teams) return [team]

    if (table === tasks) return [task]

    return []
  }

  const query = () => {
    let table: unknown
    let requestedLimit: number | undefined

    const effect = Object.assign(
      Effect.sync(() => selectRows(table, requestedLimit)),
      {
        from<NextTableType>(nextTable: NextTableType) {
          table = nextTable

          return effect
        },
        where() {
          return effect
        },
        orderBy() {
          return effect
        },
        limit(value: number) {
          requestedLimit = value

          return effect
        },
        for() {
          return effect
        }
      }
    )

    return effect
  }

  const db = {
    select: () => query(),
    insert: <TableType>(table: TableType) => ({
      values: <ValueType>(value: ValueType) => ({
        returning: () =>
          Effect.sync(() => {
            if (table === workFollows) {
              // SAFETY: test double; only the members this test exercises are provided.
              follows.push(value as typeof workFollows.$inferSelect)

              return [value]
            }

            if (table === auditEvents) {
              // SAFETY: test double; only the members this test exercises are provided.
              audit.push(value as typeof auditEvents.$inferInsert)

              return [value]
            }

            return []
          })
      })
    }),
    update: <TableType>(table: TableType) => ({
      set: (values: FollowUpdateValues) => ({
        where: () => ({
          returning: () =>
            Effect.sync(() => {
              if (table === workFollows) {
                if (follows.length === 0) return []
                // SAFETY: test double; only the members this test exercises are provided.
                const updated = { ...follows[0], ...values } as typeof workFollows.$inferSelect
                follows[0] = updated

                return [updated]
              }

              return []
            })
        })
      })
    }),
    delete: <TableType>(table: TableType) => ({
      where: () => ({
        returning: () =>
          Effect.sync(() => {
            if (table !== workFollows || follows.length === 0) return []
            const deleted = follows.pop()

            if (deleted === undefined) return []

            return [deleted]
          })
      })
    }),
    execute: () => Effect.succeed([]),
    transaction: <Result>(operation: <TransactionType>(transaction: TransactionType) => Result) => operation(db)
  }

  return {
    db: testDbValue(db),
    follows,
    audit,
    resetPagination: () => {
      followListSelectCalls = 0
    }
  }
}

function createRuntime(
  options: {
    readonly liveEvents?: LiveEventServiceValue | ((state: ReturnType<typeof createDb>) => LiveEventServiceValue)
  } = {}
) {
  const state = createDb()
  const providedLiveEvents = RuntimeType.isFunction(options.liveEvents) ? options.liveEvents(state) : options.liveEvents

  const workspaceAccess = WorkspaceAccessService.of({
    requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'member' })
  })

  const dependencies = Layer.mergeAll(
    Layer.succeed(Db, state.db),
    Layer.succeed(WorkspaceAccessService, workspaceAccess),
    ...(providedLiveEvents === undefined ? [] : [Layer.succeed(LiveEventService, providedLiveEvents)])
  )

  return { state, runtime: ManagedRuntime.make(FollowingServiceLive.pipe(Layer.provide(dependencies))) }
}

describe('FollowingService', () => {
  it.effect('returns follow pages with a continuation cursor instead of silently dropping later follows', () =>
    Effect.gen(function* () {
      const { state, runtime } = createRuntime()
      const createdAt = (index: number) => toDate(Date.UTC(2026, 0, 1, 0, 0, index))
      state.follows.push(
        ...Array.from({ length: 101 }, (_, index) => ({
          id: `follow-${index}`,
          workspaceId: 'workspace-1',
          actorType: 'human' as const,
          actorId: 'user-1',
          targetKind: 'task' as const,
          targetKey: `task:task-${index}`,
          targetTeamId: 'team-1',
          targetJson: { kind: 'task' as const, taskId: 'task-1' },
          preset: 'attention' as const,
          createdAt: createdAt(index),
          updatedAt: createdAt(index)
        }))
      )
      const service = yield* Effect.promise(() => runtime.runPromise(Effect.service(FollowingService)))

      const firstPage = yield* service.list(actor, 'workspace-1', { limit: 100 })
      expect(firstPage.items).toHaveLength(100)
      expect(firstPage.pageInfo).toMatchObject({ limit: 100, hasNextPage: true, nextCursor: expect.any(String) })

      if (!firstPage.pageInfo.hasNextPage) throw new InternalError({ message: 'Expected a follow continuation cursor' })

      const secondPage = yield* service.list(actor, 'workspace-1', {
        limit: 100,
        cursor: firstPage.pageInfo.nextCursor
      })

      expect(secondPage.items.map(item => item.id)).toEqual(['follow-100'])
      expect(secondPage.pageInfo).toEqual({ limit: 100, hasNextPage: false })
      yield* Effect.promise(() => runtime.dispose())
    })
  )

  it.effect('emits a durable live change on unfollow', () =>
    Effect.gen(function* () {
      const emitted: unknown[] = []

      const { state, runtime } = createRuntime({
        liveEvents: state =>
          // SAFETY: test double; only the members this test exercises are provided.
          LiveEventService.of({
            withTransaction: <A>(operation: (transaction: LiveEventTransaction) => Effect.Effect<A, Error>) =>
              operation({
                // SAFETY: test double; only the members this test exercises are provided.
                db: state.db as never,
                append: (event: LiveEvent) =>
                  Effect.sync(() => {
                    emitted.push(event)

                    // SAFETY: test double; only the members this test exercises are provided.
                    return event as never
                  }),
                appendMany: events =>
                  Effect.sync(() => {
                    emitted.push(...events)

                    // SAFETY: test double; only the members this test exercises are provided.
                    return events as never
                  })
              })
          } as never)
      })

      state.follows.push({
        id: 'follow-to-delete',
        workspaceId: 'workspace-1',
        actorType: 'human',
        actorId: 'user-1',
        targetKind: 'task',
        targetKey: 'task:task-1',
        targetTeamId: 'team-1',
        targetJson: { kind: 'task', taskId: 'task-1' },
        preset: 'attention',
        createdAt: toDate('2026-01-01T00:00:00.000Z'),
        updatedAt: toDate('2026-01-01T00:00:00.000Z')
      })

      const service = yield* Effect.promise(() => runtime.runPromise(Effect.service(FollowingService)))
      yield* service.unfollow(actor, 'workspace-1', 'follow-to-delete')

      expect(emitted).toHaveLength(1)
      expect(emitted[0]).toMatchObject({
        type: LiveEventTypes.SelectorChanged,
        data: {
          selectorKind: 'workspace',
          reason: 'Following changed.'
        }
      })
      yield* service.unfollow(actor, 'workspace-1', 'follow-to-delete')
      expect(emitted).toHaveLength(1)
      yield* Effect.promise(() => runtime.dispose())
    })
  )

  it.effect('is idempotent per actor and target while auditing follow lifecycle changes', () =>
    Effect.gen(function* () {
      const { state, runtime } = createRuntime()
      const service = yield* Effect.promise(() => runtime.runPromise(Effect.service(FollowingService)))

      const first = yield* service.follow(actor, 'workspace-1', {
        target: { kind: 'task', taskId: 'task-1' },
        preset: 'attention'
      })

      const replay = yield* service.follow(actor, 'workspace-1', {
        target: { kind: 'task', taskId: 'task-1' },
        preset: 'attention'
      })

      expect(replay.id).toBe(first.id)
      expect(state.follows).toHaveLength(1)
      expect(state.audit.map(row => row.action)).toEqual(['follow_created'])

      yield* service.follow(actor, 'workspace-1', {
        target: { kind: 'task', taskId: 'task-1' },
        preset: 'all'
      })
      expect(state.follows[0]?.preset).toBe('all')
      expect(state.audit.map(row => row.action)).toEqual(['follow_created', 'follow_updated'])
      expect(state.audit[1]?.metadataJson).toMatchObject({ previousPreset: 'attention', preset: 'all' })

      yield* service.unfollow(actor, 'workspace-1', first.id)
      expect(state.follows).toHaveLength(0)
      expect(state.audit.map(row => row.action)).toEqual(['follow_created', 'follow_updated', 'follow_deleted'])

      expect(yield* service.unfollow(actor, 'workspace-1', first.id)).toEqual({
        deleted: true
      })
      expect(state.audit.map(row => row.action)).toEqual(['follow_created', 'follow_updated', 'follow_deleted'])
      yield* Effect.promise(() => runtime.dispose())
    })
  )
})

import { toDate } from '@kitman/core/time'
import { TestFailure } from '@kitman/core/test-failure'
import * as Cause from 'effect/Cause'
import { LiveEventTypes, type LiveEvent } from '@kitman/core'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import type { ActorContext } from '../auth/actor-context'
import { createDomainChangeModule } from './domain-change'
import { liveEvent } from './live-event-builder'
import type { LiveEventServiceValue } from './live-event.service'

const actor = { actorType: 'human', actorId: 'user-1', userId: 'user-1' } satisfies ActorContext

const task = { id: 'task-1', workspaceId: 'workspace-1', teamId: 'team-1' }

function domainEvent(type: LiveEvent['type'] = LiveEventTypes.TaskUpdated): LiveEvent {
  return liveEvent({
    type,
    actor,
    workspaceId: task.workspaceId,
    teamId: task.teamId,
    taskId: task.id,
    time: toDate(0),
    entityVersion: '1',
    data: { kind: 'task', operation: 'updated', workspaceId: task.workspaceId, taskId: task.id }
  })
}

function harness(options: { failMutation?: boolean; failAppend?: boolean } = {}) {
  const order: string[] = []

  const liveEvents = {
    withTransaction: operation =>
      operation({
        // SAFETY: test double; only the members this test exercises are provided.
        db: {} as never,
        append: event =>
          Effect.gen(function* () {
            // SAFETY: test double; only the members this test exercises are provided.
            order.push(`event:${String((event as { type?: string }).type)}`)

            if (options.failAppend) return yield* new TestFailure({ message: 'append failed' })

            // SAFETY: test double; only the members this test exercises are provided.
            return event as never
          }),
        appendMany: events =>
          Effect.forEach(
            events,
            event =>
              Effect.gen(function* () {
                order.push(`event:${event.type}`)

                if (options.failAppend) return yield* new TestFailure({ message: 'append failed' })

                return event
              }),
            { concurrency: 1 }
          )
      }),
    append: () => Effect.fail(new TestFailure({ message: 'not used' })),
    replay: () => Effect.fail(new TestFailure({ message: 'not used' }))
  } satisfies LiveEventServiceValue

  const changes = createDomainChangeModule(liveEvents, {
    invalidateTaskContext: input =>
      Effect.sync(() => {
        order.push(`invalidate:${input.change.reason}`)
      })
  })

  const commit = () =>
    changes.commit({
      actor,
      taskContext: task,
      change: { reason: 'task_changed', changedEntityType: 'task', changedEntityId: task.id },
      mutate: () =>
        Effect.gen(function* () {
          order.push('mutation')

          if (options.failMutation) return yield* new TestFailure({ message: 'mutation failed' })

          return { result: 'done', events: [domainEvent()] }
        })
    })

  return { commit, order }
}

describe('Domain change interface', () => {
  it.effect('orders mutation, durable events, and context invalidation inside one transaction', () =>
    Effect.gen(function* () {
      const { commit, order } = harness()
      expect(yield* commit()).toBe('done')
      expect(order).toEqual(['mutation', `event:${LiveEventTypes.TaskUpdated}`, 'invalidate:task_changed'])
    })
  )

  it.effect('keeps owned database work and durable event append behind one transaction interface', () =>
    Effect.gen(function* () {
      const order: string[] = []
      const database = { kind: 'transaction' }

      const changes = createDomainChangeModule({
        withTransaction: operation =>
          operation({
            // SAFETY: test double; only the members this test exercises are provided.
            db: database as never,
            append: event =>
              Effect.sync(() => {
                // SAFETY: test double; only the members this test exercises are provided.
                order.push(`event:${String((event as { type?: string }).type)}`)

                // SAFETY: test double; only the members this test exercises are provided.
                return event as never
              }),
            appendMany: events => Effect.succeed(events)
          })
      })

      expect(
        yield* changes.withTransaction(({ db, append }) =>
          Effect.gen(function* () {
            expect(db).toBe(database)
            order.push('mutation')
            yield* append(domainEvent(LiveEventTypes.TaskUpdated))

            return 'done'
          })
        )
      ).toBe('done')
      expect(order).toEqual(['mutation', `event:${LiveEventTypes.TaskUpdated}`])
    })
  )

  it.effect('uses the set-based transaction append when it is available', () =>
    Effect.gen(function* () {
      const batches: number[] = []

      const changes = createDomainChangeModule({
        withTransaction: operation =>
          operation({
            // SAFETY: test double; only the members this test exercises are provided.
            db: {} as never,
            append: () => Effect.fail(new TestFailure({ message: 'Single append must not run' })),
            appendMany: events =>
              Effect.sync(() => {
                batches.push(events.length)

                return events
              })
          })
      })

      yield* changes.commit({
        mutate: () =>
          Effect.succeed({
            result: 'done',
            events: [domainEvent(), domainEvent(LiveEventTypes.TaskStatusChanged)]
          })
      })

      expect(batches).toEqual([2])
    })
  )

  it.effect('does not append an event or invalidate context when mutation fails', () =>
    Effect.gen(function* () {
      const { commit, order } = harness({ failMutation: true })
      expect(Cause.squash(yield* Effect.flip(Effect.sandbox(commit())))).toMatchObject({
        message: expect.stringContaining('mutation failed')
      })
      expect(order).toEqual(['mutation'])
    })
  )

  it.effect('does not invalidate context when durable event append fails', () =>
    Effect.gen(function* () {
      const { commit, order } = harness({ failAppend: true })
      expect(Cause.squash(yield* Effect.flip(Effect.sandbox(commit())))).toMatchObject({
        message: expect.stringContaining('append failed')
      })
      expect(order).toEqual(['mutation', `event:${LiveEventTypes.TaskUpdated}`])
    })
  )

  it.effect('exposes explicit context invalidation without leaking transaction details', () =>
    Effect.gen(function* () {
      const { order } = harness()

      // SAFETY: test double; only the members this test exercises are provided.
      const liveEvents = {
        withTransaction: operation =>
          operation({
            // SAFETY: test double; only the members this test exercises are provided.
            db: {} as never,
            // SAFETY: test double; only the members this test exercises are provided.
            append: event => Effect.succeed(event as never),
            appendMany: events => Effect.succeed(events)
          })
      } as Pick<LiveEventServiceValue, 'withTransaction'>

      const changes = createDomainChangeModule(liveEvents, {
        invalidateTaskContext: input =>
          Effect.sync(() => {
            order.push(`invalidate:${input.change.reason}`)
          })
      })

      yield* changes.invalidateTaskContext({
        actor,
        taskContext: task,
        change: { reason: 'manual_refresh', changedEntityType: 'task' }
      })
      expect(order).toEqual(['invalidate:manual_refresh'])
    })
  )

  it.effect('applies result-derived task and team invalidations after durable events', () =>
    Effect.gen(function* () {
      const order: string[] = []

      // SAFETY: test double; only the members this test exercises are provided.
      const liveEvents = {
        withTransaction: operation =>
          operation({
            // SAFETY: test double; only the members this test exercises are provided.
            db: {} as never,
            append: event =>
              Effect.sync(() => {
                // SAFETY: test double; only the members this test exercises are provided.
                order.push(`event:${String((event as { type?: string }).type)}`)

                // SAFETY: test double; only the members this test exercises are provided.
                return event as never
              }),
            appendMany: events =>
              Effect.sync(() => {
                order.push(...events.map(event => `event:${event.type}`))

                return events
              })
          })
      } as Pick<LiveEventServiceValue, 'withTransaction'>

      const changes = createDomainChangeModule(liveEvents, {
        invalidateTaskContext: input =>
          Effect.sync(() => {
            order.push(`task:${input.task.id}`)
          }),
        invalidateTeamContext: input =>
          Effect.sync(() => {
            order.push(`team:${input.teamId}`)
          })
      })

      yield* changes.commit({
        actor,
        change: { reason: 'memory_accepted', changedEntityType: 'memory' },
        mutate: () =>
          Effect.succeed({
            result: 'memory-1',
            events: [domainEvent(LiveEventTypes.MemoryAccepted)],
            invalidations: [
              { kind: 'task' as const, task, change: { reason: 'memory_accepted', changedEntityType: 'memory' } },
              {
                kind: 'team' as const,
                workspaceId: 'workspace-1',
                teamId: 'team-2',
                change: { reason: 'memory_accepted', changedEntityType: 'memory' }
              }
            ]
          })
      })
      expect(order).toEqual([`event:${LiveEventTypes.MemoryAccepted}`, 'task:task-1', 'team:team-2'])
    })
  )

  it.effect('publishes event-only changes without irrelevant invalidation metadata', () =>
    Effect.gen(function* () {
      const order: string[] = []

      const changes = createDomainChangeModule({
        withTransaction: operation =>
          operation({
            // SAFETY: test double; only the members this test exercises are provided.
            db: {} as never,
            append: event =>
              Effect.sync(() => {
                // SAFETY: test double; only the members this test exercises are provided.
                order.push(`event:${String((event as { type?: string }).type)}`)

                // SAFETY: test double; only the members this test exercises are provided.
                return event as never
              }),
            appendMany: events =>
              Effect.sync(() => {
                order.push(...events.map(event => `event:${event.type}`))

                return events
              })
          })
      })

      expect(
        yield* changes.commit({
          mutate: () => Effect.succeed({ result: 'done', events: [domainEvent(LiveEventTypes.AccessChanged)] })
        })
      ).toBe('done')
      expect(order).toEqual([`event:${LiveEventTypes.AccessChanged}`])
    })
  )

  it.effect('supports idempotent changes that produce no mutation or event', () =>
    Effect.gen(function* () {
      const changes = createDomainChangeModule({
        withTransaction: operation =>
          operation({
            // SAFETY: test double; only the members this test exercises are provided.
            db: {} as never,
            append: () => Effect.fail(new TestFailure({ message: 'append must not run' })),
            appendMany: () => Effect.fail(new TestFailure({ message: 'appendMany must not run' }))
          })
      })

      expect(
        yield* changes.commitOptional({
          mutate: () => Effect.undefined
        })
      ).toBeUndefined()
    })
  )
})

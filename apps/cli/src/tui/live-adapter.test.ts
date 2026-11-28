import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import { LiveEventTypes, type LiveEvent, type LiveSubscribeInput } from '@kitman/core'
import { describe, expect, test, it } from '@effect/vitest'
import { buildTuiLiveScopes, createTuiLiveAdapter, type TuiLiveClient } from './live-adapter'

const event = (id: string, overrides: Partial<LiveEvent> = {}): LiveEvent => ({
  id,
  specversion: '1.0',
  type: LiveEventTypes.TaskStatusChanged,
  source: '/workspaces/ws_1/tasks/task-1',
  subject: 'task-1',
  time: '2026-05-31T12:00:00.000Z',
  datacontenttype: 'application/json',
  workspaceid: 'ws_1',
  teamid: 'team-1',
  taskid: 'task-1',
  data: { from: 'ready', to: 'in_progress' },
  ...overrides
})

describe('TUI live adapter', () => {
  test('builds subscriptions for workspace, team, selected task, dependency refs, and context invalidation scopes', () => {
    const scopes = buildTuiLiveScopes({
      workspaceId: 'ws_1',
      teamId: 'team-1',
      selectedTask: { id: 'task-1', workspaceId: 'ws_1', teamId: 'team-1' },
      dependencies: [
        {
          id: 'dependency-1',
          workspaceId: 'ws_1',
          dependentTask: {
            redacted: false,
            taskId: 'task-1',
            teamId: 'team-1',
            taskKey: 'KIT-1',
            title: 'Current task',
            state: { id: 'team-1:Todo', name: 'Todo', category: 'unstarted' }
          },
          blockingTask: {
            redacted: false,
            taskId: 'task-2',
            teamId: 'team-1',
            taskKey: 'KIT-2',
            title: 'Blocking task',
            state: { id: 'team-1:In Review', name: 'In Review', category: 'started' }
          },
          reason: 'Needs blocker first.',
          createdAt: '2026-05-31T12:00:00.000Z',
          updatedAt: '2026-05-31T12:00:00.000Z'
        },
        {
          id: 'dependency-2',
          workspaceId: 'ws_1',
          dependentTask: {
            redacted: false,
            taskId: 'task-1',
            teamId: 'team-1',
            taskKey: 'KIT-1',
            title: 'Current task',
            state: { id: 'team-1:Todo', name: 'Todo', category: 'unstarted' }
          },
          blockingTask: { redacted: true, taskId: 'task-secret', teamId: 'team-secret' },
          createdAt: '2026-05-31T12:00:00.000Z',
          updatedAt: '2026-05-31T12:00:00.000Z'
        }
      ],
      contextPackIds: ['context-pack-1']
    })

    expect(scopes).toEqual([
      { kind: 'workspace', workspaceId: 'ws_1' },
      { kind: 'team', workspaceId: 'ws_1', teamId: 'team-1' },
      { kind: 'task', workspaceId: 'ws_1', taskId: 'task-1' },
      { kind: 'task', workspaceId: 'ws_1', taskId: 'task-2' },
      { kind: 'context_pack', workspaceId: 'ws_1', teamId: 'team-1', contextPackId: 'context-pack-1' }
    ])
  })

  it.effect(
    'uses a mocked live client to apply events, ack deliveries, and expose connection states without sockets',
    () =>
      Effect.gen(function* () {
        const subscribeInputs: LiveSubscribeInput[] = []
        const acked: string[] = []
        const states: string[] = []
        const received: LiveEvent[] = []
        const liveEvent = event('evt-1')
        const client = fakeLiveClient({ subscribeInputs, acked, replayEvents: [liveEvent] })

        const adapter = createTuiLiveAdapter({
          client,
          onStateChange: state => {
            states.push(state)
          },
          onEvents: (events, snapshot) => {
            received.push(...events)
            expect(snapshot.projections.tasks['task-1']?.status).toBe('in_progress')
          }
        })

        yield* adapter.sync({
          workspaceId: 'ws_1',
          teamId: 'team-1',
          selectedTask: { id: 'task-1', workspaceId: 'ws_1', teamId: 'team-1' }
        })

        expect(subscribeInputs).toEqual([
          { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
          { scope: { kind: 'team', workspaceId: 'ws_1', teamId: 'team-1' } },
          { scope: { kind: 'task', workspaceId: 'ws_1', taskId: 'task-1' } }
        ])
        expect(received.map(item => item.id)).toEqual(['evt-1'])
        expect(acked).toEqual(['sub-1:evt-1'])
        expect(states).toContain('connecting')
        expect(states).toContain('replaying')
        expect(states.at(-1)).toBe('caught_up')
      })
  )

  it.effect('reports degraded subscription failures and disconnected disposal without sockets', () =>
    Effect.gen(function* () {
      const states: string[] = []
      const client = fakeLiveClient({ subscribeInputs: [], acked: [], replayEvents: [], failSubscribe: true })

      const adapter = createTuiLiveAdapter({
        client,
        onStateChange: state => {
          states.push(state)
        },
        onEvents: () => undefined
      })

      const error = yield* Effect.flip(adapter.sync({ workspaceId: 'ws_1', teamId: 'team-1' }))

      expect(error.message).toBe('subscribe failed')
      expect(adapter.state()).toBe('degraded')

      yield* adapter.dispose

      expect(states).toContain('degraded')
      expect(states.at(-1)).toBe('disconnected')
    })
  )

  it.effect('serializes overlapping syncs so stale selected Task scopes are removed', () =>
    Effect.gen(function* () {
      const runPromise = Effect.runPromiseWith(yield* Effect.context<never>())
      let state: TuiLiveClient['state'] = 'disconnected'
      let subscribeCount = 0
      const firstSubscribeStarted = yield* Deferred.make<void>()
      const releaseFirstSubscribe = yield* Deferred.make<void>()
      const subscribeInputs: LiveSubscribeInput[] = []

      const client: TuiLiveClient = {
        get state() {
          return state
        },
        connect: () => Promise.resolve(void (state = 'caught_up')),
        subscribe: subscribeInput => {
          subscribeInputs.push(subscribeInput)
          subscribeCount += 1

          const subscription = {
            subscriptionId: `sub-${subscribeCount}`,
            intentId: `intent-${subscribeCount}`,
            lastAcknowledgedCursor: undefined,
            scope: subscribeInput.scope,
            close: () => Promise.resolve()
          }

          if (subscribeCount !== 1) return Promise.resolve(subscription)

          // The first subscription stalls until the second sync has been requested.
          Deferred.doneUnsafe(firstSubscribeStarted, Effect.void)

          return runPromise(Effect.as(Deferred.await(releaseFirstSubscribe), subscription))
        },
        ack: () => Promise.resolve(),
        disconnect: () => Promise.resolve(void (state = 'disconnected'))
      }

      const adapter = createTuiLiveAdapter({ client, onStateChange: () => undefined, onEvents: () => undefined })

      const firstSync = yield* Effect.forkChild(
        adapter.sync({
          workspaceId: 'ws_1',
          teamId: 'team-1',
          selectedTask: { id: 'task-1', workspaceId: 'ws_1', teamId: 'team-1' }
        }),
        { startImmediately: true }
      )

      yield* Deferred.await(firstSubscribeStarted)

      const secondSync = yield* Effect.forkChild(
        adapter.sync({
          workspaceId: 'ws_1',
          teamId: 'team-1',
          selectedTask: { id: 'task-2', workspaceId: 'ws_1', teamId: 'team-1' }
        }),
        { startImmediately: true }
      )

      yield* Deferred.succeed(releaseFirstSubscribe, undefined)
      yield* Fiber.joinAll([firstSync, secondSync])

      expect(adapter.snapshot().subscriptionScopes).toEqual([
        { kind: 'workspace', workspaceId: 'ws_1' },
        { kind: 'team', workspaceId: 'ws_1', teamId: 'team-1' },
        { kind: 'task', workspaceId: 'ws_1', taskId: 'task-2' }
      ])
    })
  )
})

function fakeLiveClient(input: {
  readonly subscribeInputs: LiveSubscribeInput[]
  readonly acked: string[]
  readonly replayEvents: readonly LiveEvent[]
  readonly failSubscribe?: boolean
}): TuiLiveClient {
  let state: TuiLiveClient['state'] = 'disconnected'

  return {
    get state() {
      return state
    },
    connect: () => Promise.resolve(void (state = 'caught_up')),
    subscribe: (subscribeInput, sink) => {
      if (input.failSubscribe === true) return Promise.reject(new Error('subscribe failed'))

      input.subscribeInputs.push(subscribeInput)

      return sink.deliverBatch(input.subscribeInputs.length === 1 ? input.replayEvents : []).then(() => {
        state = 'caught_up'

        return {
          subscriptionId: `sub-${input.subscribeInputs.length}`,
          intentId: `intent-${input.subscribeInputs.length}`,
          lastAcknowledgedCursor: undefined,
          scope: subscribeInput.scope,
          close: () => Promise.resolve()
        }
      })
    },
    ack: ackInput => Promise.resolve(void input.acked.push(`${ackInput.subscriptionId ?? 'none'}:${ackInput.eventId}`)),
    disconnect: () => Promise.resolve(void (state = 'disconnected'))
  }
}

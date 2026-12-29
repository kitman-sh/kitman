import { describe, expect, it } from '@effect/vitest'
import { LiveEventTypes, type LiveEvent, type LivePresenceEntry, type LiveScope } from '@kitman/core'
import { TestFailure } from '@kitman/core/test-failure'
import { createKitmanLiveClient } from '@kitman/live'
import {
  LivePresenceSubscriptionOpened,
  LiveRpcError,
  LiveRpcs,
  LiveSubscriptionEvent,
  LiveSubscriptionOpened
} from '@kitman/live/rpc/live'
import { connectKitmanLiveRoot } from '@kitman/live/rpc/live-client'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Schedule from 'effect/Schedule'
import * as Stream from 'effect/Stream'
import { RpcClient, RpcTest } from 'effect/rpc'
import { AgentBindings } from '../auth/agent-actor'
import { BetterAuthService } from '../auth/auth'
import { LiveEventService, type LiveEventSink, type LiveEventServiceValue } from '../services/live-event.service'
import { SessionService, type SessionServiceValue } from '../services/session.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { KitmanLiveRoot } from './live-root'
import { createLiveWebSocketHandlers, liveRpcLayer } from './live-websocket'
import { namingWork } from '../main-thread-watch'
import { blockUntilLogged, messages, watched } from '../main-thread-watch.fixture'
import { inProcessRpcSockets } from './rpc-websocket.fixture'

const taskScope: LiveScope = { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' }

const liveEvent = (id: string): LiveEvent => ({
  id,
  specversion: '1.0',
  type: LiveEventTypes.TaskUpdated,
  source: '/workspaces/ws_1/tasks/task-1',
  time: '2026-05-30T12:00:00.000Z',
  datacontenttype: 'application/json',
  workspaceid: 'ws_1',
  teamid: 'team-1',
  taskid: 'task-1',
  data: { changedFields: ['status'] }
})

const presenceEntry: LivePresenceEntry = {
  id: 'presence-1',
  workspaceId: 'ws_1',
  scope: taskScope,
  state: 'viewing_task',
  subjectId: 'task-1',
  metadata: {},
  actorId: 'user-1',
  actorType: 'human',
  clientKind: 'tui',
  updatedAt: '2026-05-31T12:00:00.000Z',
  expiresAt: '2026-05-31T12:01:00.000Z'
}

const tuiHeaders = {
  authorization: 'Bearer human-token',
  'x-kitman-workspace-id': 'ws_1',
  'x-kitman-client-kind': 'tui'
}

/** A Task's durable event log; a subscription replays after its cursor, then receives what is published. */
function liveHarness(overrides: Partial<LiveEventServiceValue> = {}) {
  const log: LiveEvent[] = []
  const sinks = new Set<LiveEventSink>()
  const disposed: string[] = []

  const liveEvents: LiveEventServiceValue = {
    append: () => Effect.fail(new TestFailure({ message: 'not used' })),
    replay: () => Effect.succeed([...log]),
    withTransaction: operation =>
      operation({
        // SAFETY: test double; only the members this test exercises are provided.
        db: {} as never,
        append: () => Effect.fail(new TestFailure({ message: 'not used' })),
        appendMany: () => Effect.fail(new TestFailure({ message: 'not used' }))
      }),
    subscribe: (_actor, input, sink) =>
      Effect.sync(() => {
        sinks.add(sink)
        const after = input.fromEventId === undefined ? -1 : log.findIndex(event => event.id === input.fromEventId)
        const subscriptionId = `sub-${sinks.size}-${disposed.length}`

        return {
          subscriptionId,
          events: log.slice(after + 1),
          status: () => Effect.succeed({ state: 'active' as const }),
          dispose: () =>
            Effect.sync(() => {
              sinks.delete(sink)
              disposed.push(subscriptionId)
            })
        }
      }),
    publishPresence: () => Effect.succeed(presenceEntry),
    subscribePresence: () =>
      Effect.succeed({ subscriptionId: 'presence-sub-1', entries: [presenceEntry], dispose: () => Effect.void }),
    ...overrides
  }

  const auth = {
    api: {
      getAgentSession: () => Promise.resolve(null),
      oauth2UserInfo: ({ headers }: { readonly headers: Headers }) =>
        Promise.resolve(headers.get('authorization') === 'Bearer human-token' ? { sub: 'user-1' } : null)
    }
  }

  const context = Context.empty().pipe(
    // SAFETY: test double; only the members this test exercises are provided.
    Context.add(BetterAuthService, BetterAuthService.of({ auth: auth as never })),
    Context.add(
      AgentBindings,
      AgentBindings.of({ holdsRunner: () => Effect.succeed(true), find: () => Effect.undefined })
    ),
    Context.add(LiveEventService, LiveEventService.of(liveEvents)),
    // SAFETY: test double; session RPCs are not exercised here.
    Context.add(SessionService, SessionService.of({} as SessionServiceValue)),
    Context.add(
      WorkspaceAccessService,
      WorkspaceAccessService.of({
        requireWorkspaceMember: () => Effect.succeed({})
      })
    )
  )

  const run = Effect.runPromiseWith(context)

  return {
    context,
    disposed,
    subscribers: () => sinks.size,
    run,
    publish: (event: LiveEvent) =>
      Effect.promise(() => {
        log.push(event)

        return Promise.all([...sinks].map(sink => Promise.resolve(sink.deliver(event))))
      }),
    client: Effect.suspend(() =>
      RpcTest.makeClient(LiveRpcs).pipe(Effect.provide(liveRpcLayer(new KitmanLiveRoot(run)).layer))
    )
  }
}

const asTui = <A, E, R>(effect: Effect.Effect<A, E, R>) => RpcClient.withHeaders(effect, tuiHeaders)

describe('live RPC group', () => {
  it.effect('refuses a call without a bearer', () =>
    Effect.gen(function* () {
      const client = yield* liveHarness().client

      const refused = yield* Effect.exit(
        RpcClient.withHeaders(client.Session(undefined), { 'x-kitman-client-kind': 'tui' })
      )

      expect(Exit.isFailure(refused)).toBe(true)
    }).pipe(Effect.scoped)
  )

  it.live('subscribes with a replay, delivers what is published, and closes the subscription with the stream', () =>
    Effect.gen(function* () {
      const harness = liveHarness()
      const client = yield* harness.client

      yield* harness.publish(liveEvent('evt-1'))
      expect(yield* asTui(client.Session(undefined))).toEqual({ workspaceId: 'ws_1', clientKind: 'tui' })

      const messages = yield* asTui(Stream.runCollect(Stream.take(client.Subscribe({ scope: taskScope }), 2))).pipe(
        Effect.forkChild
      )

      yield* waitUntil(() => harness.subscribers() === 1)
      yield* harness.publish(liveEvent('evt-2'))
      const [opened, delivered] = yield* Fiber.join(messages)

      expect(opened).toEqual(LiveSubscriptionOpened.make({ subscriptionId: 'sub-1-0', events: [liveEvent('evt-1')] }))
      expect(delivered).toEqual(LiveSubscriptionEvent.make({ event: liveEvent('evt-2') }))
      expect(harness.disposed).toHaveLength(1)
    }).pipe(Effect.scoped)
  )

  it.effect('keeps framed web calls from other client kinds', () =>
    Effect.gen(function* () {
      const client = yield* liveHarness().client

      const refused = yield* Effect.flip(asTui(client.ReplayWeb({ scope: taskScope })))

      expect(refused).toBeInstanceOf(LiveRpcError)
      expect(refused).toMatchObject({ code: 'live_client_kind_mismatch', status: 400 })
    }).pipe(Effect.scoped)
  )

  it.effect('publishes and subscribes to presence', () =>
    Effect.gen(function* () {
      const client = yield* liveHarness().client

      const published = yield* asTui(
        client.PublishPresence({ scope: taskScope, state: 'viewing_task', subjectId: 'task-1' })
      )

      const [opened] = yield* asTui(Stream.runCollect(Stream.take(client.SubscribePresence({ scope: taskScope }), 1)))

      expect(published).toEqual(presenceEntry)
      expect(opened).toEqual(
        LivePresenceSubscriptionOpened.make({ subscriptionId: 'presence-sub-1', entries: [presenceEntry] })
      )
    }).pipe(Effect.scoped)
  )

  it.live('fails a subscription still opening when its connection closes, rather than leaving it pending', () =>
    Effect.gen(function* () {
      const harness = liveHarness({ subscribe: () => Effect.never })
      const handlers = createLiveWebSocketHandlers(harness.run)
      const sockets = inProcessRpcSockets(handlers, () => new Request('http://kitman.test/v1/live'))
      const root = connectKitmanLiveRoot(sockets.protocol)

      const session = yield* Effect.promise(() =>
        root.authenticate({ token: 'human-token', workspaceId: 'ws_1', clientKind: 'tui' })
      )

      const opening = yield* Effect.tryPromise(() =>
        session.subscribe(
          { scope: taskScope },
          { deliver: () => Promise.resolve(), deliverBatch: () => Promise.resolve(), ping: () => Promise.resolve() }
        )
      ).pipe(Effect.exit, Effect.forkChild)

      yield* Effect.sleep('50 millis')
      root[Symbol.dispose]()

      const settled = yield* Fiber.join(opening).pipe(Effect.timeout('2 seconds'))

      expect(Exit.isFailure(settled)).toBe(true)
    })
  )

  it.live('resumes a subscription from its cursor after the connection drops, losing and repeating nothing', () =>
    Effect.gen(function* () {
      const harness = liveHarness()
      const handlers = createLiveWebSocketHandlers(harness.run)
      const sockets = inProcessRpcSockets(handlers, () => new Request('http://kitman.test/v1/live'))
      const root = connectKitmanLiveRoot(sockets.protocol)
      const received: string[] = []

      const client = createKitmanLiveClient({
        root,
        auth: { token: 'human-token', workspaceId: 'ws_1', clientKind: 'tui' }
      })

      yield* Effect.promise(() =>
        client.subscribe(
          { scope: taskScope },
          {
            deliver: event => Promise.resolve(void received.push(event.id)),
            deliverBatch: events => Promise.resolve(void received.push(...events.map(event => event.id))),
            ping: () => Promise.resolve()
          }
        )
      )

      yield* harness.publish(liveEvent('evt-1'))
      yield* waitUntil(() => received.length === 1)

      // Published as the connection drops, so it is lost in flight and must come back through the resume.
      sockets.drop()
      yield* harness.publish(liveEvent('evt-2'))
      yield* waitUntil(() => client.state === 'caught_up' && received.length === 2)
      yield* harness.publish(liveEvent('evt-3'))
      yield* waitUntil(() => received.length === 3)

      expect(received).toEqual(['evt-1', 'evt-2', 'evt-3'])
      yield* Effect.promise(() => client.disconnect())
      root[Symbol.dispose]()
      yield* waitUntil(() => harness.subscribers() === 0)
    })
  )

  it.live('has the log name the procedure whose handler blocks the API', () =>
    Effect.gen(function* () {
      const logged = yield* watched
      const run = Effect.runPromiseWith(Context.merge(yield* Effect.context<never>(), liveHarness().context))
      let blocks = false

      const handlers = createLiveWebSocketHandlers((program, options) => {
        // Before the work it is given has a fiber of its own, so in the handler's.
        if (blocks) blockUntilLogged(logged)

        return run(program, options)
      })

      const root = connectKitmanLiveRoot(
        inProcessRpcSockets(handlers, () => {
          // The server has started by the time a socket opens.
          queueMicrotask(() => (blocks = true))

          return new Request('http://kitman.test/v1/live')
        }).protocol
      )

      yield* Effect.promise(() => root.authenticate({ token: 'human-token', workspaceId: 'ws_1', clientKind: 'tui' }))
      root[Symbol.dispose]()

      expect(messages(logged())[0]).toEqual(['api.blocked', 'live RPC Session'])
    }).pipe(Effect.scoped, namingWork)
  )

  it.live('has the log name the live operation that blocks the API', () =>
    Effect.gen(function* () {
      const logged = yield* watched

      const { context } = liveHarness({
        replay: () => Effect.sync(() => (blockUntilLogged(logged), []))
      })

      const handlers = createLiveWebSocketHandlers(
        Effect.runPromiseWith(Context.merge(yield* Effect.context<never>(), context))
      )

      const root = connectKitmanLiveRoot(
        inProcessRpcSockets(handlers, () => new Request('http://kitman.test/v1/live')).protocol
      )

      const session = yield* Effect.promise(() =>
        root.authenticate({ token: 'human-token', workspaceId: 'ws_1', clientKind: 'tui' })
      )

      yield* Effect.promise(() => session.replay({ scope: taskScope }))
      root[Symbol.dispose]()

      expect(messages(logged())[0]).toEqual(['api.blocked', 'live.replay'])
    }).pipe(Effect.scoped, namingWork)
  )
})

const waitUntil = (condition: () => boolean) =>
  Effect.suspend(() =>
    condition() ? Effect.void : Effect.fail(new TestFailure({ message: `never held: ${condition.toString()}` }))
  ).pipe(Effect.retry({ times: 300, schedule: Schedule.spaced('10 millis') }))

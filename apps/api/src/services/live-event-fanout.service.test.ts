import { decodeJsonStringSync, encodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import { InternalError } from '../http-error'
import { toDate, toIso, wallClockDate, wallClockMillis } from '@kitman/core/time'
import type { ClientConfig, Notification } from 'pg'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Random from 'effect/Random'
import * as Fiber from 'effect/Fiber'
import { TestClock } from 'effect/testing'
import { describe, expect, test, vi, it } from '@effect/vitest'
import { LiveEventTypes, type LiveEvent, type LivePresenceMessage } from '@kitman/core'
import {
  createLiveEventFanoutRuntime,
  liveEventFanoutNotificationPayload,
  type LiveEventFanoutClient,
  type LiveEventFanoutLifecycleEvent,
  type LiveEventFanoutNotification,
  type WorkSignalFanoutNotification
} from './live-event-fanout.service'

class FakeClient implements LiveEventFanoutClient {
  readonly queries: Array<{ readonly text: string; readonly values?: readonly string[] }> = []
  endCount = 0
  connectFailure: Error | undefined
  queryFailure: Error | undefined
  /** While set, notify queries wait for it; a never-completed Deferred blocks them forever. */
  queryBlock: Deferred.Deferred<void> | undefined
  private notificationHandlers = new Set<(notification: Notification) => void>()
  private errorHandler: ((error: Error) => void) | undefined
  private endHandler: (() => void) | undefined

  connect() {
    return this.connectFailure === undefined ? Promise.resolve() : Promise.reject(this.connectFailure)
  }

  query(text: string, values?: readonly string[]) {
    if (this.queryFailure !== undefined) return Promise.reject(this.queryFailure)
    this.queries.push({ text, ...(values === undefined ? undefined : { values }) })

    return this.queryBlock === undefined ? Promise.resolve() : Effect.runPromise(Deferred.await(this.queryBlock))
  }

  end() {
    this.endCount += 1

    return Promise.resolve()
  }

  onNotification(handler: (notification: Notification) => void) {
    this.notificationHandlers.add(handler)
  }

  offNotification(handler: (notification: Notification) => void) {
    this.notificationHandlers.delete(handler)
  }

  onError(handler: (error: Error) => void) {
    this.errorHandler = handler
  }

  offError(handler: (error: Error) => void) {
    if (this.errorHandler === handler) this.errorHandler = undefined
  }

  onEnd(handler: () => void) {
    this.endHandler = handler
  }

  offEnd(handler: () => void) {
    if (this.endHandler === handler) this.endHandler = undefined
  }

  emitNotification(payload: string) {
    for (const handler of this.notificationHandlers)
      handler({ processId: 1, channel: 'kitman_live_event_fanout', payload })
  }

  emitPresence(payload: string) {
    for (const handler of this.notificationHandlers)
      handler({ processId: 1, channel: 'kitman_live_presence_fanout', payload })
  }

  emitWorkSignal(payload: string) {
    for (const handler of this.notificationHandlers)
      handler({ processId: 1, channel: 'kitman_work_signal_fanout', payload })
  }

  emitError(error = new InternalError({ message: 'listen disconnected' })) {
    this.errorHandler?.(error)
  }

  emitEnd() {
    this.endHandler?.()
  }
}

const config: ClientConfig = { connectionString: 'postgres://redacted' }

const event: LiveEvent = {
  id: 'event-1',
  specversion: '1.0',
  type: LiveEventTypes.SelectorChanged,
  source: '/workspaces/ws-1',
  time: '2026-07-15T12:00:00.000Z',
  datacontenttype: 'application/json',
  workspaceid: 'ws-1',
  cursor: 'v1.MQ',
  data: {
    kind: 'selector',
    operation: 'changed',
    workspaceId: 'ws-1',
    selectorKind: 'workspace',
    authorized: true
  }
}

const presenceMessage = (id: string): LivePresenceMessage => ({
  type: 'upsert',
  entry: {
    id,
    workspaceId: 'ws-1',
    scope: { kind: 'workspace', workspaceId: 'ws-1' },
    state: 'online',
    metadata: {},
    actorId: 'actor-1',
    actorType: 'human',
    clientKind: 'web',
    updatedAt: wallClockDate().toISOString(),
    expiresAt: toDate(wallClockMillis() + 30_000).toISOString()
  }
})

type FanoutOptions = Omit<NonNullable<Parameters<typeof createLiveEventFanoutRuntime>[1]>, 'createClient'>

/** A fanout runtime over fake PostgreSQL clients, disposed when the test's scope closes. */
const fanout = (
  options: FanoutOptions = {},
  configure: (client: FakeClient, index: number) => void = () => undefined
) =>
  Effect.gen(function* () {
    const clients: FakeClient[] = []

    const runtime = yield* Effect.acquireRelease(
      createLiveEventFanoutRuntime(config, {
        ...options,
        createClient: () => {
          const client = new FakeClient()
          configure(client, clients.length)
          clients.push(client)

          return client
        }
      }),
      created => created.dispose()
    )

    const lifecycle: LiveEventFanoutLifecycleEvent[] = []
    yield* runtime.subscribeLifecycle(entry => Effect.sync(() => lifecycle.push(entry)))

    return { runtime, clients, lifecycle }
  })

describe('createLiveEventFanoutRuntime', () => {
  test('builds a stable event notification payload shared by local and transactional writers', () => {
    expect(
      liveEventFanoutNotificationPayload({
        id: 'event-1',
        specversion: '1.0',
        type: LiveEventTypes.SelectorChanged,
        source: '/workspaces/ws-1',
        time: toIso(0),
        datacontenttype: 'application/json',
        workspaceid: 'ws-1',
        data: {
          kind: 'selector',
          operation: 'changed',
          workspaceId: 'ws-1',
          selectorKind: 'workspace',
          authorized: true
        }
      })
    ).toBe(encodeJsonStringSync({ eventId: 'event-1', workspaceId: 'ws-1' }))
  })

  it.effect('exposes bounded LISTEN disconnect/reconnect lifecycle without claiming continuity', () =>
    Effect.gen(function* () {
      const { runtime, clients, lifecycle } = yield* fanout({
        reconnectBaseMs: 10,
        reconnectMaxMs: 20,
        reconnectJitterRatio: 0
      })

      clients[0]?.emitError()
      clients[0]?.emitEnd()

      expect(lifecycle).toEqual([
        { kind: 'listen_disconnected', attempt: 0 },
        { kind: 'listen_reconnecting', attempt: 1, delayMs: 10 }
      ])
      expect(yield* runtime.status).toMatchObject({ listen: 'reconnecting', reconnectAttempt: 1 })

      yield* TestClock.adjust(10)
      expect(clients).toHaveLength(2)
      expect(lifecycle.at(-1)).toEqual({ kind: 'listen_reconnected', attempt: 1 })
      expect(yield* runtime.status).toMatchObject({ listen: 'connected', reconnectAttempt: 0 })
    }).pipe(Effect.scoped)
  )

  it.effect('bounds exponential reconnect backoff after repeated connection failures', () =>
    Effect.gen(function* () {
      const { clients, lifecycle } = yield* fanout(
        { reconnectBaseMs: 10, reconnectMaxMs: 20, reconnectJitterRatio: 0 },
        (client, index) => {
          if (index === 1) client.connectFailure = new InternalError({ message: 'reconnect failed' })
        }
      )

      clients[0]?.emitError()
      yield* TestClock.adjust(10)
      yield* TestClock.adjust(20)

      expect(lifecycle).toContainEqual({ kind: 'listen_reconnecting', attempt: 1, delayMs: 10 })
      expect(lifecycle).toContainEqual({ kind: 'listen_reconnecting', attempt: 2, delayMs: 20 })
      expect(lifecycle.some(entry => entry.kind === 'listen_reconnecting' && entry.delayMs > 20)).toBe(false)
      expect(lifecycle).toContainEqual({ kind: 'listen_reconnected', attempt: 2 })
    }).pipe(Effect.scoped)
  )

  it.effect('exposes a read-delay lifecycle signal while leaving event continuity to database recovery', () =>
    Effect.gen(function* () {
      const { runtime, clients, lifecycle } = yield* fanout({ readDelayThresholdMs: 1 })
      const received: LiveEventFanoutNotification[] = []

      yield* runtime.subscribe(notification =>
        Effect.sleep(5).pipe(Effect.andThen(Effect.sync(() => received.push(notification))))
      )

      clients[0]?.emitNotification(encodeJsonStringSync({ eventId: 'event-1', workspaceId: 'ws-1', cursor: 'v1.MQ' }))
      yield* TestClock.adjust(20)

      expect(lifecycle).toContainEqual({ kind: 'read_delayed', eventId: 'event-1', delayMs: expect.any(Number) })
      expect(received).toEqual([{ eventId: 'event-1', workspaceId: 'ws-1', cursor: 'v1.MQ' }])
      expect(yield* runtime.status).toMatchObject({ listen: 'connected', read: 'ready' })
    }).pipe(Effect.scoped)
  )

  it.effect('emits periodic database catchup lifecycle signals while LISTEN is healthy', () =>
    Effect.gen(function* () {
      const { lifecycle } = yield* fanout({ catchupIntervalMs: 10 })

      yield* TestClock.adjust(10)

      expect(lifecycle).toContainEqual({ kind: 'read_catchup' })
    }).pipe(Effect.scoped)
  )

  it.effect('adds bounded jitter to reconnect delays', () =>
    Effect.gen(function* () {
      const { clients, lifecycle } = yield* fanout({
        reconnectBaseMs: 100,
        reconnectMaxMs: 200,
        reconnectJitterRatio: 0.2
      }).pipe(Effect.provideService(Random.Random, { nextIntUnsafe: () => 0, nextDoubleUnsafe: () => 1 }))

      clients[0]?.emitError()

      expect(lifecycle).toContainEqual({ kind: 'listen_reconnecting', attempt: 1, delayMs: 120 })
    }).pipe(Effect.scoped)
  )

  it.effect('tracks handler dispatches and waits for them during bounded disposal', () =>
    Effect.gen(function* () {
      const { runtime, clients } = yield* fanout()
      const release = yield* Deferred.make<void>()
      let handled = false

      yield* runtime.subscribe(() =>
        Effect.andThen(
          Deferred.await(release),
          Effect.sync(() => (handled = true))
        )
      )
      clients[0]?.emitNotification(encodeJsonStringSync({ eventId: 'event-1', workspaceId: 'ws-1' }))

      const disposing = yield* Effect.forkChild(runtime.dispose())
      yield* Effect.yieldNow
      expect(handled).toBe(false)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(disposing)
      expect(handled).toBe(true)
    }).pipe(Effect.scoped)
  )

  it.effect('coalesces bounded dispatch work, records overflow, and rejects after disposal', () =>
    Effect.gen(function* () {
      const { runtime, clients } = yield* fanout({ maxPendingDispatches: 1, maxInFlightHandlers: 1 })
      const release = yield* Deferred.make<void>()

      yield* runtime.subscribe(() => Deferred.await(release))
      clients[0]?.emitNotification(encodeJsonStringSync({ eventId: 'event-1', workspaceId: 'ws-1' }))
      yield* Effect.yieldNow
      clients[0]?.emitNotification(encodeJsonStringSync({ eventId: 'event-2', workspaceId: 'ws-1' }))
      clients[0]?.emitNotification(encodeJsonStringSync({ eventId: 'event-3', workspaceId: 'ws-1' }))
      yield* Deferred.succeed(release, undefined)
      yield* Effect.yieldNow

      expect(yield* runtime.status).toMatchObject({ droppedDispatches: 1 })

      yield* runtime.dispose()
      expect((yield* Effect.flip(runtime.notify(event))).message).toContain('disposed')
      expect((yield* Effect.flip(runtime.subscribe(() => Effect.void))).message).toContain('disposed')
    }).pipe(Effect.scoped)
  )

  it.effect('propagates ephemeral presence through the shared PostgreSQL notification channel', () =>
    Effect.gen(function* () {
      const { runtime, clients } = yield* fanout()
      const received: LivePresenceMessage[] = []
      const message = presenceMessage('presence-1')

      yield* runtime.subscribePresence(value => Effect.sync(() => received.push(value)))
      yield* runtime.notifyPresence(message)
      expect(clients[1]?.queries.at(-1)?.values?.[1]).toBe(encodeUnknownJsonStringSync(message))

      clients[0]?.emitPresence(encodeUnknownJsonStringSync(message))
      yield* Effect.yieldNow

      expect(received).toEqual([message])
    }).pipe(Effect.scoped)
  )

  it.effect('retains notify failure status for committed-but-recoverable events', () =>
    Effect.gen(function* () {
      const { runtime } = yield* fanout({}, (client, index) => {
        if (index > 0) client.queryFailure = new InternalError({ message: 'notify unavailable' })
      })

      expect((yield* Effect.flip(runtime.notify(event))).message).toBe('notify unavailable')
      expect(yield* runtime.status).toMatchObject({
        lastNotifyFailure: { channel: 'event', at: expect.any(Number) }
      })
    }).pipe(Effect.scoped)
  )

  it.live('tracks notifier clients and bounds disposal while a notify query is blocked', () =>
    Effect.gen(function* () {
      const notifierConfigs: ClientConfig[] = []
      const clients: FakeClient[] = []

      const runtime = yield* createLiveEventFanoutRuntime(config, {
        notifyTimeoutMs: 10,
        disposeTimeoutMs: 20,
        createClient: clientConfig => {
          const client = new FakeClient()
          clients.push(client)

          if (clients.length === 2) {
            notifierConfigs.push(clientConfig)
            client.queryBlock = Deferred.makeUnsafe<void>()
          }

          return client
        }
      })

      const notifying = yield* Effect.forkChild(Effect.flip(runtime.notify(event)))
      yield* Effect.yieldNow
      yield* runtime.dispose()

      expect((yield* Fiber.join(notifying)).message).toContain('timed out')
      expect(clients[1]?.endCount).toBe(1)
      expect(notifierConfigs[0]).toMatchObject({
        connectionTimeoutMillis: 10,
        query_timeout: 1010,
        statement_timeout: 10
      })
    })
  )

  it.effect('rejects notifier work beyond the bounded pending queue', () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>()

      const { runtime, clients } = yield* fanout({ maxPendingNotifies: 1 }, (client, index) => {
        if (index === 1) client.queryBlock = release
      })

      const first = yield* Effect.forkChild(runtime.notify(event))
      yield* Effect.yieldNow

      expect((yield* Effect.flip(runtime.notify({ ...event, id: 'event-2' }))).message).toContain(
        'notify queue is full'
      )
      expect(clients).toHaveLength(2)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(first)
    }).pipe(Effect.scoped)
  )

  it.effect('signals bounded presence dispatch loss as degraded availability', () =>
    Effect.gen(function* () {
      const { runtime, clients, lifecycle } = yield* fanout({ maxInFlightHandlers: 1 })

      yield* runtime.subscribePresence(() => Effect.void)
      yield* runtime.subscribePresence(() => Effect.void)
      clients[0]?.emitPresence(encodeUnknownJsonStringSync(presenceMessage('presence-drop')))
      yield* Effect.yieldNow

      expect(lifecycle).toContainEqual({ kind: 'dispatch_dropped', channel: 'presence' })
      expect(yield* runtime.status).toMatchObject({ presence: 'degraded' })
    }).pipe(Effect.scoped)
  )

  it.effect('publishes only a committed-row hint and disposes clients and listeners cleanly', () =>
    Effect.gen(function* () {
      const { runtime, clients } = yield* fanout()
      const handler = vi.fn<(notification: LiveEventFanoutNotification) => Effect.Effect<void>>(() => Effect.void)
      const subscription = yield* runtime.subscribe(handler)

      yield* runtime.notify(event)
      expect(clients[1]?.queries.at(-1)).toEqual({
        text: 'select pg_notify($1, $2)',
        values: [
          'kitman_live_event_fanout',
          encodeJsonStringSync({ eventId: 'event-1', workspaceId: 'ws-1', cursor: 'v1.MQ' })
        ]
      })

      yield* subscription.dispose()
      clients[0]?.emitNotification(encodeJsonStringSync({ eventId: 'event-1', workspaceId: 'ws-1', cursor: 'v1.MQ' }))
      yield* Effect.yieldNow
      yield* runtime.dispose()

      expect(handler).not.toHaveBeenCalled()
      expect(clients.every(client => client.endCount === 1)).toBe(true)
    }).pipe(Effect.scoped)
  )

  it.effect('delivers team-scoped work wake hints and removes disposed waiters', () =>
    Effect.gen(function* () {
      const { runtime, clients } = yield* fanout()
      const received: WorkSignalFanoutNotification[] = []
      const subscription = yield* runtime.subscribeWorkSignal(signal => Effect.sync(() => received.push(signal)))

      clients[0]?.emitWorkSignal(encodeJsonStringSync({ workspaceId: 'ws-1', teamId: 'team-1' }))
      yield* Effect.yieldNow
      clients[0]?.emitWorkSignal(encodeJsonStringSync({ workspaceId: 'ws-1', teamId: 'team-1', workUnitId: 'wu-1' }))
      yield* Effect.yieldNow
      expect(received).toEqual([
        { workspaceId: 'ws-1', teamId: 'team-1' },
        { workspaceId: 'ws-1', teamId: 'team-1', workUnitId: 'wu-1' }
      ])

      yield* subscription.dispose()
      clients[0]?.emitWorkSignal(encodeJsonStringSync({ workspaceId: 'ws-1', teamId: 'team-2' }))
      yield* Effect.yieldNow
      expect(received).toHaveLength(2)
    }).pipe(Effect.scoped)
  )

  it.effect('delivers to the other waiters, and the same hint later, after a waiter dies on one', () =>
    Effect.gen(function* () {
      const { runtime, clients } = yield* fanout()
      const received: WorkSignalFanoutNotification[] = []
      let calls = 0

      yield* runtime.subscribeWorkSignal(() => (++calls === 1 ? Effect.die(new Error('bug')) : Effect.void))
      yield* runtime.subscribeWorkSignal(signal =>
        Effect.andThen(
          Effect.yieldNow,
          Effect.sync(() => received.push(signal))
        )
      )

      const signal = () => clients[0]?.emitWorkSignal(encodeJsonStringSync({ workspaceId: 'ws-1', workUnitId: 'wu-1' }))

      const settle = Effect.repeat(Effect.yieldNow, { times: 10 })

      signal()
      yield* settle
      signal()
      yield* settle

      expect(received).toHaveLength(2)
      expect(calls).toBe(2)
    }).pipe(Effect.scoped)
  )

  it.effect('coalesces work wake hints of one kind only, so a claim keeps no later release from waking', () =>
    Effect.gen(function* () {
      const { runtime, clients } = yield* fanout()
      const received: WorkSignalFanoutNotification[] = []
      const gate = yield* Deferred.make<void>()

      yield* runtime.subscribeWorkSignal(signal =>
        Effect.andThen(
          Effect.sync(() => received.push(signal)),
          received.length === 0 ? Deferred.await(gate) : Effect.void
        )
      )

      const signal = (fields: { readonly claimable?: boolean; readonly sessionUpdated?: boolean }) =>
        clients[0]?.emitWorkSignal(encodeJsonStringSync({ workspaceId: 'ws-1', workUnitId: 'wu-1', ...fields }))

      signal({ claimable: false })
      yield* Effect.yieldNow
      signal({ claimable: false })
      signal({ sessionUpdated: true })
      signal({ claimable: true })
      signal({})

      yield* Deferred.succeed(gate, undefined)

      for (let turn = 0; turn < 10; turn += 1) yield* Effect.yieldNow

      expect(received).toEqual([
        { workspaceId: 'ws-1', workUnitId: 'wu-1', claimable: false },
        { workspaceId: 'ws-1', workUnitId: 'wu-1', sessionUpdated: true },
        { workspaceId: 'ws-1', workUnitId: 'wu-1' }
      ])
    }).pipe(Effect.scoped)
  )

  it.effect('delivers every change of network hosts, however many come at once', () =>
    Effect.gen(function* () {
      const { runtime, clients } = yield* fanout()
      const received: WorkSignalFanoutNotification[] = []
      const gate = yield* Deferred.make<void>()

      yield* runtime.subscribeWorkSignal(signal =>
        Effect.andThen(
          Effect.sync(() => received.push(signal)),
          received.length === 0 ? Deferred.await(gate) : Effect.void
        )
      )

      const changes = [
        { workspaceId: 'ws-1', teamId: 'team-1', networkHostsChange: 'change-1', claimable: false },
        { workspaceId: 'ws-1', teamId: 'team-2', networkHostsChange: 'change-2', claimable: false },
        { workspaceId: 'ws-1', runId: 'run-1', networkHostsChange: 'change-3', claimable: false }
      ]

      for (const change of changes) {
        clients[0]?.emitWorkSignal(encodeJsonStringSync(change))
        yield* Effect.yieldNow
      }

      yield* Deferred.succeed(gate, undefined)

      for (let turn = 0; turn < 10; turn += 1) yield* Effect.yieldNow

      expect(received).toEqual(changes)
    }).pipe(Effect.scoped)
  )

  it.effect('keeps a Runner-addressed wake hint apart from a Workspace wake hint in flight', () =>
    Effect.gen(function* () {
      const { runtime, clients } = yield* fanout()
      const received: WorkSignalFanoutNotification[] = []
      const gate = yield* Deferred.make<void>()

      yield* runtime.subscribeWorkSignal(signal =>
        Effect.andThen(
          Effect.sync(() => received.push(signal)),
          received.length === 1 ? Deferred.await(gate) : Effect.void
        )
      )

      clients[0]?.emitWorkSignal(encodeJsonStringSync({ workspaceId: 'ws-1' }))
      yield* Effect.yieldNow
      clients[0]?.emitWorkSignal(encodeJsonStringSync({ workspaceId: 'ws-1', runnerId: 'runner-1' }))
      clients[0]?.emitWorkSignal(encodeJsonStringSync({ workspaceId: 'ws-1', runnerId: 'runner-2' }))

      yield* Deferred.succeed(gate, undefined)

      for (let turn = 0; turn < 10; turn += 1) yield* Effect.yieldNow

      expect(received).toEqual([
        { workspaceId: 'ws-1' },
        { workspaceId: 'ws-1', runnerId: 'runner-1' },
        { workspaceId: 'ws-1', runnerId: 'runner-2' }
      ])
    }).pipe(Effect.scoped)
  )

  it.effect('publishes an API-sized event batch with one ordered PostgreSQL query', () =>
    Effect.gen(function* () {
      const { runtime, clients } = yield* fanout()

      const events = Array.from({ length: 500 }, (_, index) => ({
        ...event,
        id: `event-${index + 1}`,
        cursor: `v1.${index + 1}`
      }))

      yield* runtime.notifyMany(events)

      const notifyQueries = clients[1]?.queries.filter(query => query.text.includes('pg_notify')) ?? []
      expect(notifyQueries).toHaveLength(1)
      expect(decodeJsonStringSync(notifyQueries[0]?.values?.[1] ?? '[]')).toEqual(
        events.map(liveEventFanoutNotificationPayload)
      )
    }).pipe(Effect.scoped)
  )

  it.effect('reuses one bounded notifier connection across serialized notifications', () =>
    Effect.gen(function* () {
      const { runtime, clients } = yield* fanout()

      yield* runtime.notify(event)
      yield* runtime.notify({ ...event, id: 'event-2' })

      expect(clients).toHaveLength(2)
      expect(clients[1]?.queries.filter(query => query.text === 'select pg_notify($1, $2)')).toHaveLength(2)
      expect(clients[1]?.endCount).toBe(0)

      yield* runtime.dispose()
      expect(clients[1]?.endCount).toBe(1)
    }).pipe(Effect.scoped)
  )
})

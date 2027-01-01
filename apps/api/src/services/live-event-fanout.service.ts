import { guard } from '@kitman/core/schema'
import { decodeJsonStringOption, encodeUnknownJsonStringSync } from '@kitman/core/json'
import { InternalError, toApiError } from '../http-error'
import { wallClockMillis } from '@kitman/core/time'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  LivePresenceMessage as LivePresenceMessageSchema,
  type LiveCursor,
  type LiveEvent,
  type LivePresenceMessage
} from '@kitman/core'
import { liveEventFanoutChannel } from '@kitman/db'
import { Client, type ClientConfig, type Notification } from 'pg'
import * as Context from 'effect/Context'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FiberSet from 'effect/FiberSet'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Random from 'effect/Random'
import * as Scope from 'effect/Scope'
import * as Semaphore from 'effect/Semaphore'
import { AppConfig } from '../infra/config'

const LivePresenceFanoutChannel = 'kitman_live_presence_fanout'

const WorkSignalFanoutChannel = 'kitman_work_signal_fanout'

const MaxEventFanoutPayloadBytes = 7_900

const MaxEventFanoutNotificationsPerQuery = 500

export function liveEventFanoutNotificationPayload(event: LiveEvent): string {
  const payload = encodeUnknownJsonStringSync({
    eventId: event.id,
    workspaceId: event.workspaceid,
    ...(event.cursor === undefined ? undefined : { cursor: event.cursor })
  })

  if (new TextEncoder().encode(payload).byteLength > MaxEventFanoutPayloadBytes)
    throw new Error('Live event fanout notification payload is too large')

  return payload
}

const MaxPresencePayloadBytes = 16 * 1024

const LivePresenceValidator = guard(LivePresenceMessageSchema)

export type LiveEventFanoutNotification = {
  readonly eventId: string
  readonly workspaceId: string
  readonly cursor?: LiveCursor
}

export type LiveEventFanoutPresenceNotification = LivePresenceMessage

/** A wake hint only. Claiming remains authoritative in the database transaction. */
export type WorkSignalFanoutNotification = {
  readonly workspaceId: string
  readonly teamId?: string
  /** The StepAttempt whose status or lease changed. */
  readonly workUnitId?: string
  /** The Run a control command targets, or the Run that settled. */
  readonly runId?: string
  readonly runSettled?: boolean
  /** The agent of StepAttempt `workUnitId` recorded a SessionUpdate. */
  readonly sessionUpdated?: boolean
  /** False when the change to `workUnitId` wakes no idle slot: a claim, a completion or a steer. */
  readonly claimable?: boolean
  /**
   * Names one change of the network hosts of Run `runId`, else of Team `teamId`, else of the Workspace. Each change is
   * delivered: what holds the work it applies to reads the hosts again.
   */
  readonly networkHostsChange?: string
  /** The agent Question of StepAttempt `workUnitId` that is no longer open. */
  readonly questionId?: string
  /**
   * Runner `runnerId` should update to `updateVersion`; with `updateRequested` a person asked for it, so it drains at once,
   * and with `updateNow` it switches without waiting.
   */
  readonly runnerId?: string
  readonly updateVersion?: string
  readonly updateNow?: boolean
  readonly updateRequested?: boolean
}

export type LiveEventFanoutLifecycleEvent =
  | { readonly kind: 'listen_disconnected'; readonly attempt: number }
  | { readonly kind: 'listen_reconnecting'; readonly attempt: number; readonly delayMs: number }
  | { readonly kind: 'listen_reconnected'; readonly attempt: number }
  | { readonly kind: 'read_delayed'; readonly eventId: string; readonly delayMs: number }
  | { readonly kind: 'read_catchup' }
  | { readonly kind: 'notify_failed'; readonly channel: 'event' | 'presence'; readonly eventId?: string }
  | { readonly kind: 'dispatch_dropped'; readonly channel: 'event' | 'presence' | 'work'; readonly eventId?: string }

type LiveEventFanoutStatus = {
  readonly listen: 'connected' | 'disconnected' | 'reconnecting'
  readonly read: 'ready' | 'delayed'
  readonly reconnectAttempt: number
  readonly pendingDispatches: number
  readonly inFlightHandlers: number
  readonly droppedDispatches: number
  readonly presence: 'ready' | 'degraded'
  readonly lastNotifyFailure?: {
    readonly channel: 'event' | 'presence'
    readonly at: number
  }
}

type LiveEventFanoutSubscription = {
  readonly dispose: () => Effect.Effect<void, Error>
}

export type LiveEventFanoutClient = {
  readonly connect: () => Promise<void>
  readonly query: (text: string, values?: readonly string[]) => Promise<void>
  readonly end: () => Promise<void>
  readonly onNotification: (handler: (notification: Notification) => void) => void
  readonly offNotification: (handler: (notification: Notification) => void) => void
  readonly onError: (handler: (error: Error) => void) => void
  readonly offError: (handler: (error: Error) => void) => void
  readonly onEnd: (handler: () => void) => void
  readonly offEnd: (handler: () => void) => void
}

type LiveEventFanoutRuntimeOptions = {
  readonly createClient?: (config: ClientConfig) => LiveEventFanoutClient
  readonly reconnectBaseMs?: number
  readonly reconnectMaxMs?: number
  readonly reconnectJitterRatio?: number
  readonly readDelayThresholdMs?: number
  readonly maxPendingDispatches?: number
  readonly maxInFlightHandlers?: number
  readonly maxPendingNotifies?: number
  readonly disposeTimeoutMs?: number
  readonly notifyTimeoutMs?: number
  readonly catchupIntervalMs?: number
}

export interface LiveEventFanoutServiceValue {
  readonly notify: (event: LiveEvent) => Effect.Effect<void, Error>
  readonly notifyMany: (events: readonly LiveEvent[]) => Effect.Effect<void, Error>
  readonly notifyPresence: (message: LivePresenceMessage) => Effect.Effect<void, Error>
  readonly subscribe: (
    handler: (notification: LiveEventFanoutNotification) => Effect.Effect<void, Error>
  ) => Effect.Effect<LiveEventFanoutSubscription, Error>
  readonly subscribePresence: (
    handler: (message: LivePresenceMessage) => Effect.Effect<void, Error>
  ) => Effect.Effect<LiveEventFanoutSubscription, Error>
  readonly subscribeWorkSignal?: (
    handler: (notification: WorkSignalFanoutNotification) => Effect.Effect<void, Error>
  ) => Effect.Effect<LiveEventFanoutSubscription, Error>
  readonly subscribeLifecycle: (
    handler: (event: LiveEventFanoutLifecycleEvent) => Effect.Effect<void, Error>
  ) => Effect.Effect<LiveEventFanoutSubscription, Error>
  readonly status: Effect.Effect<LiveEventFanoutStatus>
}

export class LiveEventFanoutService extends Context.Service<LiveEventFanoutService, LiveEventFanoutServiceValue>()(
  'LiveEventFanoutService'
) {}

export const LiveEventFanoutNoop = Layer.succeed(
  LiveEventFanoutService,
  LiveEventFanoutService.of({
    notify: () => Effect.void,
    notifyMany: () => Effect.void,
    notifyPresence: () => Effect.void,
    subscribe: () => Effect.succeed({ dispose: () => Effect.void }),
    subscribePresence: () => Effect.succeed({ dispose: () => Effect.void }),
    subscribeWorkSignal: () => Effect.succeed({ dispose: () => Effect.void }),
    subscribeLifecycle: () => Effect.succeed({ dispose: () => Effect.void }),
    status: Effect.succeed({
      listen: 'disconnected',
      read: 'ready',
      reconnectAttempt: 0,
      pendingDispatches: 0,
      inFlightHandlers: 0,
      droppedDispatches: 0,
      presence: 'ready'
    })
  })
)

type LiveEventFanoutRuntime = Omit<LiveEventFanoutServiceValue, 'subscribeWorkSignal'> & {
  readonly subscribeWorkSignal: (
    handler: (notification: WorkSignalFanoutNotification) => Effect.Effect<void, Error>
  ) => Effect.Effect<LiveEventFanoutSubscription, Error>
  readonly dispose: () => Effect.Effect<void, never>
  /** Test-only control that closes the real LISTEN connection and lets recovery prove continuity. */
  readonly disconnectForTests: () => Effect.Effect<void, never>
}

type DispatchItem =
  | { readonly channel: 'event'; readonly key: string; readonly notification: LiveEventFanoutNotification }
  | { readonly channel: 'presence'; readonly key: string; readonly message: LivePresenceMessage }
  | { readonly channel: 'work'; readonly key: string; readonly notification: WorkSignalFanoutNotification }

export const createLiveEventFanoutRuntime = (
  clientConfig: ClientConfig,
  options: LiveEventFanoutRuntimeOptions = {}
): Effect.Effect<LiveEventFanoutRuntime, Error> =>
  Effect.gen(function* () {
    const createClient = options.createClient ?? createPostgresClient
    const reconnectBaseMs = Math.max(options.reconnectBaseMs ?? 100, 1)
    const reconnectMaxMs = Math.max(options.reconnectMaxMs ?? 1_000, reconnectBaseMs)
    const reconnectJitterRatio = Math.min(Math.max(options.reconnectJitterRatio ?? 0.2, 0), 1)
    const random = yield* Random.Random
    const readDelayThresholdMs = Math.max(options.readDelayThresholdMs ?? 100, 1)
    const maxPendingDispatches = Math.max(options.maxPendingDispatches ?? 1_024, 1)
    const maxInFlightHandlers = Math.max(options.maxInFlightHandlers ?? 256, 1)
    const maxPendingNotifies = Math.max(options.maxPendingNotifies ?? 1_024, 1)
    const disposeTimeoutMs = Math.max(options.disposeTimeoutMs ?? 1_000, 1)
    const notifyTimeoutMs = Math.max(options.notifyTimeoutMs ?? 5_000, 1)

    const catchupIntervalMs =
      options.catchupIntervalMs === undefined ? undefined : Math.max(options.catchupIntervalMs, 1)

    // Every background fiber lives in this scope: `work` holds handler and dispatch fibers that disposal waits for,
    // `timers` holds reconnect and catch-up loops that disposal interrupts.
    const scope = yield* Scope.make()
    const work = yield* FiberSet.make().pipe(Scope.provide(scope))
    const timers = yield* FiberSet.make().pipe(Scope.provide(scope))
    const runWork = yield* FiberSet.runtime(work)<never>()
    const runTimer = yield* FiberSet.runtime(timers)<never>()
    const notifyLock = Semaphore.makeUnsafe(1)

    let listenClient: LiveEventFanoutClient | undefined
    let disposed = false
    let reconnecting = false
    let reconnectAttempt = 0
    let disconnectedReported = false
    let listen: LiveEventFanoutStatus['listen'] = 'disconnected'
    let delayedReads = 0
    let droppedDispatches = 0
    let inFlightHandlers = 0
    let dispatching = false
    let pendingNotifies = 0
    let presence: LiveEventFanoutStatus['presence'] = 'ready'
    let lastNotifyFailure: LiveEventFanoutStatus['lastNotifyFailure']
    let notifierClient: LiveEventFanoutClient | undefined
    const notifierClients = new Set<LiveEventFanoutClient>()
    const endedClients = new WeakSet<LiveEventFanoutClient>()
    const pendingDispatches = new Map<string, DispatchItem>()
    const inFlightDispatchKeys = new Set<string>()
    const handlers = new Set<(notification: LiveEventFanoutNotification) => Effect.Effect<void, Error>>()
    const presenceHandlers = new Set<(message: LivePresenceMessage) => Effect.Effect<void, Error>>()
    const workSignalHandlers = new Set<(notification: WorkSignalFanoutNotification) => Effect.Effect<void, Error>>()
    const lifecycleHandlers = new Set<(event: LiveEventFanoutLifecycleEvent) => Effect.Effect<void, Error>>()

    const status = (): LiveEventFanoutStatus => ({
      listen,
      read: delayedReads === 0 ? 'ready' : 'delayed',
      reconnectAttempt,
      pendingDispatches: pendingDispatches.size,
      inFlightHandlers,
      droppedDispatches,
      presence,
      ...(lastNotifyFailure === undefined ? undefined : { lastNotifyFailure })
    })

    /** Counts a handler run as in flight until it settles; handler failures never escape. */
    const trackHandler = (effect: Effect.Effect<void, Error>) =>
      Effect.suspend(() => {
        inFlightHandlers += 1

        // A defect is caught too: escaping, it would interrupt the item's other handlers and leave its key in flight,
        // so that every later dispatch with the key was dropped.
        return effect.pipe(
          Effect.ignore,
          Effect.catchDefect(defect => Effect.logError('live_fanout_handler_died', Cause.pretty(Cause.die(defect)))),
          Effect.ensuring(Effect.sync(() => (inFlightHandlers -= 1)))
        )
      })

    const emitLifecycle = (event: LiveEventFanoutLifecycleEvent) => {
      for (const handler of lifecycleHandlers) runWork(trackHandler(handler(event)))
    }

    const endClient = (client: LiveEventFanoutClient) =>
      Effect.suspend(() => {
        if (endedClients.has(client)) return Effect.void
        endedClients.add(client)

        return Effect.ignore(Effect.tryPromise({ try: () => client.end(), catch: toApiError }))
      })

    const detachClient = (client: LiveEventFanoutClient) => {
      client.offNotification(notificationListener)
      client.offNotification(presenceListener)
      client.offNotification(workSignalListener)
      client.offError(errorListener)
      client.offEnd(endListener)
    }

    const reportDisconnected = () => {
      presence = 'degraded'
      listen = 'disconnected'

      if (!disconnectedReported) {
        disconnectedReported = true
        emitLifecycle({ kind: 'listen_disconnected', attempt: reconnectAttempt })
      }

      scheduleReconnect()
    }

    const scheduleReconnect = () => {
      if (disposed || reconnecting) return
      reconnecting = true
      reconnectAttempt += 1
      const exponentialDelayMs = Math.min(reconnectBaseMs * 2 ** (reconnectAttempt - 1), reconnectMaxMs)
      const randomSample = Math.min(Math.max(random.nextDoubleUnsafe(), 0), 1)
      const jitteredDelayMs = exponentialDelayMs * (1 + (randomSample - 0.5) * 2 * reconnectJitterRatio)
      const delayMs = Math.max(1, Math.min(reconnectMaxMs, Math.round(jitteredDelayMs)))
      listen = 'reconnecting'
      emitLifecycle({ kind: 'listen_reconnecting', attempt: reconnectAttempt, delayMs })
      runTimer(
        Effect.sleep(delayMs).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              reconnecting = false

              return connectListenClient(false)
            })
          ),
          Effect.ignore
        )
      )
    }

    const handleListenDisconnect = (client: LiveEventFanoutClient) => {
      if (disposed || listenClient !== client) return
      listenClient = undefined
      detachClient(client)
      reportDisconnected()
      runWork(endClient(client))
    }

    const invokeHandler = <Value>(
      handler: (value: Value) => Effect.Effect<void, Error>,
      value: Value,
      eventId?: string
    ) =>
      trackHandler(
        Effect.gen(function* () {
          if (eventId === undefined) return yield* handler(value)
          const startedAt = wallClockMillis()
          let delayed = false

          // A slow handler only raises a read-delay signal; event continuity stays with database recovery.
          const delayTimer = yield* Effect.forkChild(
            Effect.sleep(readDelayThresholdMs).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  delayed = true
                  delayedReads += 1
                  emitLifecycle({
                    kind: 'read_delayed',
                    eventId,
                    delayMs: Math.max(wallClockMillis() - startedAt, readDelayThresholdMs)
                  })
                })
              )
            )
          )

          yield* handler(value).pipe(
            Effect.ensuring(
              Effect.andThen(
                Fiber.interrupt(delayTimer),
                Effect.sync(() => {
                  if (delayed) delayedReads = Math.max(delayedReads - 1, 0)
                })
              )
            )
          )
        })
      )

    const recordDrop = (item: DispatchItem) => {
      droppedDispatches += 1

      if (item.channel === 'presence') presence = 'degraded'
      emitLifecycle({
        kind: 'dispatch_dropped',
        channel: item.channel,
        ...(item.channel === 'event' ? { eventId: item.notification.eventId } : undefined)
      })
    }

    const handlerRuns = (item: DispatchItem) => {
      switch (item.channel) {
        case 'event':
          return [...handlers].map(handler => invokeHandler(handler, item.notification, item.notification.eventId))
        case 'presence':
          return [...presenceHandlers].map(handler => invokeHandler(handler, item.message))
        case 'work':
          return [...workSignalHandlers].map(handler => invokeHandler(handler, item.notification))
      }
    }

    const dispatch = (item: DispatchItem): Effect.Effect<void> =>
      Effect.suspend(() => {
        const runs = handlerRuns(item)

        if (inFlightHandlers + runs.length > maxInFlightHandlers) {
          recordDrop(item)

          return Effect.void
        }

        return Effect.all(runs, { concurrency: 'unbounded', discard: true })
      })

    const drainDispatches = Effect.gen(function* () {
      for (
        let next = pendingDispatches.entries().next();
        !disposed && !next.done;
        next = pendingDispatches.entries().next()
      ) {
        const [key, item] = next.value
        pendingDispatches.delete(key)
        inFlightDispatchKeys.add(key)
        yield* dispatch(item)
        inFlightDispatchKeys.delete(key)
      }
    })

    const startDispatch = () => {
      if (disposed || dispatching) return
      dispatching = true
      runWork(
        drainDispatches.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              dispatching = false

              if (!disposed && pendingDispatches.size > 0) startDispatch()
            })
          )
        )
      )
    }

    const enqueue = (item: DispatchItem) => {
      if (disposed || pendingDispatches.has(item.key) || inFlightDispatchKeys.has(item.key)) return

      if (pendingDispatches.size >= maxPendingDispatches) {
        recordDrop(item)

        return
      }

      pendingDispatches.set(item.key, item)
      startDispatch()
    }

    const notificationListener = (message: Notification) => {
      if (disposed || message.channel !== liveEventFanoutChannel || message.payload === undefined) return
      const notification = parseNotification(message.payload)

      if (notification === undefined) return
      enqueue({ channel: 'event', key: `event:${notification.eventId}`, notification })
    }

    const presenceListener = (message: Notification) => {
      if (disposed || message.channel !== LivePresenceFanoutChannel || message.payload === undefined) return
      const value = parsePresenceNotification(message.payload)

      if (value === undefined) return
      enqueue({ channel: 'presence', key: presenceMessageKey(value), message: value })
    }

    const workSignalListener = (message: Notification) => {
      if (disposed || message.channel !== WorkSignalFanoutChannel || message.payload === undefined) return
      const value = parseWorkSignalNotification(message.payload)

      if (value === undefined) return
      enqueue({
        channel: 'work',
        key: `work:${value.workspaceId}:${value.teamId ?? ''}:${value.workUnitId ?? value.runId ?? ''}:${workSignalKind(value)}`,
        notification: value
      })
    }

    const errorListener = () => {
      if (listenClient !== undefined) handleListenDisconnect(listenClient)
    }

    const endListener = () => {
      if (listenClient !== undefined) handleListenDisconnect(listenClient)
    }

    const clientCall = (run: () => Promise<void>) => Effect.tryPromise({ try: run, catch: toApiError })

    const connectListenClient = (initial: boolean): Effect.Effect<void, Error> =>
      Effect.gen(function* () {
        const client = createClient({
          ...clientConfig,
          connectionTimeoutMillis: notifyTimeoutMs,
          options: '-c lock_timeout=5000 -c idle_in_transaction_session_timeout=30000'
        })

        client.onNotification(notificationListener)
        client.onNotification(presenceListener)
        client.onNotification(workSignalListener)
        client.onError(errorListener)
        client.onEnd(endListener)

        yield* Effect.gen(function* () {
          yield* clientCall(() => client.connect())

          for (const channel of [liveEventFanoutChannel, LivePresenceFanoutChannel, WorkSignalFanoutChannel])
            yield* clientCall(() => client.query(`LISTEN ${channel}`))
        }).pipe(
          Effect.tapError(() =>
            Effect.andThen(
              Effect.sync(() => detachClient(client)),
              Effect.andThen(
                endClient(client),
                Effect.sync(() => {
                  if (!initial) reportDisconnected()
                })
              )
            )
          )
        )

        if (disposed) {
          detachClient(client)

          return yield* endClient(client)
        }

        listenClient = client
        listen = 'connected'

        if (!initial) {
          presence = 'ready'
          emitLifecycle({ kind: 'listen_reconnected', attempt: reconnectAttempt })
          reconnectAttempt = 0
        }

        disconnectedReported = false
      })

    yield* connectListenClient(true).pipe(Effect.onError(() => Scope.close(scope, Exit.void)))

    if (catchupIntervalMs !== undefined)
      runTimer(
        Effect.sleep(catchupIntervalMs).pipe(
          Effect.andThen(Effect.sync(() => emitLifecycle({ kind: 'read_catchup' }))),
          Effect.forever
        )
      )

    const withTimeout = <A>(effect: Effect.Effect<A, Error>) =>
      effect.pipe(
        Effect.timeoutOrElse({
          duration: notifyTimeoutMs,
          orElse: () => Effect.fail(new InternalError({ message: 'Live fanout notify timed out' }))
        })
      )

    const dropNotifierClient = (client: LiveEventFanoutClient) =>
      Effect.suspend(() => {
        if (notifierClient === client) notifierClient = undefined
        notifierClients.delete(client)

        return endClient(client)
      })

    /** One notifier connection, opened on first use and replaced after any failure. */
    const connectedNotifier = Effect.suspend(() => {
      if (notifierClient !== undefined) return Effect.succeed(notifierClient)

      const client = createClient({
        ...clientConfig,
        connectionTimeoutMillis: notifyTimeoutMs,
        query_timeout: notifyTimeoutMs + 1_000,
        statement_timeout: notifyTimeoutMs
      })

      notifierClients.add(client)
      client.onError(() => {
        if (notifierClient === client) runWork(dropNotifierClient(client))
      })

      return withTimeout(clientCall(() => client.connect())).pipe(
        Effect.as(client),
        Effect.tap(connected => Effect.sync(() => (notifierClient = connected))),
        Effect.tapError(() => dropNotifierClient(client))
      )
    })

    /** Serializes notifications over the notifier connection, failing fast once the bounded queue is full. */
    const enqueueNotify = (
      channel: 'event' | 'presence',
      send: (client: LiveEventFanoutClient) => Effect.Effect<void, Error>,
      eventId?: string
    ) =>
      Effect.suspend(() => {
        if (pendingNotifies >= maxPendingNotifies)
          return Effect.fail(new InternalError({ message: 'Live fanout notify queue is full' }))
        pendingNotifies += 1

        return notifyLock
          .withPermit(
            Effect.gen(function* () {
              if (disposed) return yield* new InternalError({ message: 'Live fanout is disposed' })
              const client = yield* connectedNotifier

              yield* send(client).pipe(Effect.tapError(() => dropNotifierClient(client)))
            })
          )
          .pipe(Effect.ensuring(Effect.sync(() => (pendingNotifies -= 1))))
      }).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            lastNotifyFailure = { channel, at: wallClockMillis() }
            emitLifecycle({ kind: 'notify_failed', channel, ...(eventId === undefined ? undefined : { eventId }) })
          })
        )
      )

    const notifyOnChannel = (channel: string, payload: string, eventId?: string) =>
      enqueueNotify(
        channel === LivePresenceFanoutChannel ? 'presence' : 'event',
        client => withTimeout(clientCall(() => client.query('select pg_notify($1, $2)', [channel, payload]))),
        eventId
      )

    const notify = (event: LiveEvent) =>
      Effect.suspend(() => notifyOnChannel(liveEventFanoutChannel, liveEventFanoutNotificationPayload(event), event.id))

    const notifyMany = (events: readonly LiveEvent[]) => {
      if (events.length === 0) return Effect.void
      const payloads = events.map(liveEventFanoutNotificationPayload)

      return enqueueNotify(
        'event',
        client =>
          Effect.forEach(
            Array.from({ length: Math.ceil(payloads.length / MaxEventFanoutNotificationsPerQuery) }, (_, index) =>
              payloads.slice(
                index * MaxEventFanoutNotificationsPerQuery,
                (index + 1) * MaxEventFanoutNotificationsPerQuery
              )
            ),
            batch =>
              withTimeout(
                clientCall(() =>
                  client.query(
                    `select pg_notify($1, notification.payload)
                     from jsonb_array_elements_text($2::jsonb) with ordinality as notification(payload, ordinal)
                     order by notification.ordinal`,
                    [liveEventFanoutChannel, encodeUnknownJsonStringSync(batch)]
                  )
                )
              ),
            { discard: true }
          ),
        events[0]?.id
      )
    }

    const notifyPresence = (message: LivePresenceMessage) => {
      if (!LivePresenceValidator(message))
        return Effect.fail(new InternalError({ message: 'Invalid live presence fanout message' }))
      const payload = encodeUnknownJsonStringSync(message)

      if (new TextEncoder().encode(payload).byteLength > MaxPresencePayloadBytes)
        return Effect.fail(new InternalError({ message: 'Live presence fanout payload is too large' }))

      return notifyOnChannel(LivePresenceFanoutChannel, payload)
    }

    const subscribeTo =
      <Handler>(registry: Set<Handler>) =>
      (handler: Handler) =>
        Effect.suspend(() => {
          if (disposed) return Effect.fail(new InternalError({ message: 'Live fanout is disposed' }))
          registry.add(handler)

          return Effect.succeed({ dispose: () => Effect.sync(() => void registry.delete(handler)) })
        })

    const dispose = () =>
      Effect.gen(function* () {
        if (disposed) return
        disposed = true
        yield* FiberSet.clear(timers)
        pendingDispatches.clear()
        handlers.clear()
        presenceHandlers.clear()
        workSignalHandlers.clear()
        lifecycleHandlers.clear()

        for (const client of notifierClients) runWork(endClient(client))
        notifierClient = undefined

        // Running handlers and notifications get a bounded grace period before the scope interrupts them.
        yield* Effect.all([FiberSet.awaitEmpty(work), notifyLock.withPermit(Effect.void)], { discard: true }).pipe(
          Effect.timeoutOption(disposeTimeoutMs)
        )
        notifierClients.clear()

        const client = listenClient
        listenClient = undefined

        if (client !== undefined) {
          detachClient(client)
          yield* endClient(client)
        }

        yield* Scope.close(scope, Exit.void)
      })

    return {
      notify,
      notifyMany,
      notifyPresence,
      subscribe: subscribeTo(handlers),
      subscribePresence: subscribeTo(presenceHandlers),
      subscribeWorkSignal: subscribeTo(workSignalHandlers),
      subscribeLifecycle: subscribeTo(lifecycleHandlers),
      status: Effect.sync(status),
      dispose,
      disconnectForTests: () =>
        Effect.sync(() => {
          if (listenClient !== undefined) handleListenDisconnect(listenClient)
        })
    } satisfies LiveEventFanoutRuntime
  })

export const LiveEventFanoutPostgresLive = Layer.effect(
  LiveEventFanoutService,
  Effect.map(
    Effect.gen(function* () {
      const config = yield* AppConfig

      return yield* Effect.acquireRelease(
        createLiveEventFanoutRuntime({
          connectionString: Redacted.value(config.postgresUrl),
          application_name: 'kitman-api'
        }),
        runtime => runtime.dispose()
      )
    }),
    runtime => LiveEventFanoutService.of(runtime)
  )
)

function createPostgresClient(config: ClientConfig): LiveEventFanoutClient {
  const client = new Client(config)

  return {
    connect: () => client.connect().then(() => undefined),
    query: (text, values) => client.query(text, values === undefined ? undefined : [...values]).then(() => undefined),
    end: () => client.end().then(() => undefined),
    onNotification: handler => {
      client.on('notification', handler)
    },
    offNotification: handler => {
      client.off('notification', handler)
    },
    onError: handler => {
      client.on('error', handler)
    },
    offError: handler => {
      client.off('error', handler)
    },
    onEnd: handler => {
      client.on('end', handler)
    },
    offEnd: handler => {
      client.off('end', handler)
    }
  }
}

function parseJsonObject(payload: string) {
  const value = Option.getOrUndefined(decodeJsonStringOption(payload))

  return RuntimeType.isJsonObject(value) ? value : undefined
}

function parseNotification(payload: string): LiveEventFanoutNotification | undefined {
  const value = parseJsonObject(payload)

  if (value === undefined || !RuntimeType.isString(value.eventId) || !RuntimeType.isString(value.workspaceId))
    return undefined

  if (value.cursor !== undefined && !RuntimeType.isString(value.cursor)) return undefined

  return {
    eventId: value.eventId,
    workspaceId: value.workspaceId,
    ...(value.cursor === undefined ? undefined : { cursor: value.cursor })
  }
}

/** Coalesced by kind, so a held signal never absorbs a claimable one, nor a Workspace signal a Runner's. */
const workSignalKind = (signal: WorkSignalFanoutNotification) =>
  signal.updateVersion !== undefined
    ? `update:${signal.runnerId}:${signal.updateVersion}${signal.updateNow === true ? ':now' : ''}${signal.updateRequested === true ? ':requested' : ''}`
    : signal.runnerId !== undefined
      ? `runner:${signal.runnerId}`
      : signal.networkHostsChange !== undefined
        ? `network-hosts:${signal.networkHostsChange}`
        : signal.questionId !== undefined
          ? `question:${signal.questionId}`
          : signal.claimable === false
            ? 'held'
            : signal.sessionUpdated === true
              ? 'session'
              : 'state'

function parseWorkSignalNotification(payload: string): WorkSignalFanoutNotification | undefined {
  const value = parseJsonObject(payload)

  if (value === undefined || !RuntimeType.isString(value.workspaceId)) return undefined

  return {
    workspaceId: value.workspaceId,
    ...(RuntimeType.isString(value.teamId) ? { teamId: value.teamId } : undefined),
    ...(RuntimeType.isString(value.workUnitId) ? { workUnitId: value.workUnitId } : undefined),
    ...(RuntimeType.isString(value.runId) ? { runId: value.runId } : undefined),
    ...(value.runSettled === true ? { runSettled: true } : undefined),
    ...(value.sessionUpdated === true ? { sessionUpdated: true } : undefined),
    ...(value.claimable === false ? { claimable: false } : undefined),
    ...(RuntimeType.isString(value.networkHostsChange) ? { networkHostsChange: value.networkHostsChange } : undefined),
    ...(RuntimeType.isString(value.questionId) ? { questionId: value.questionId } : undefined),
    ...(RuntimeType.isString(value.runnerId) ? { runnerId: value.runnerId } : undefined),
    ...(RuntimeType.isString(value.updateVersion) ? { updateVersion: value.updateVersion } : undefined),
    ...(value.updateNow === true ? { updateNow: true } : undefined),
    ...(value.updateRequested === true ? { updateRequested: true } : undefined)
  }
}

function parsePresenceNotification(payload: string): LivePresenceMessage | undefined {
  if (new TextEncoder().encode(payload).byteLength > MaxPresencePayloadBytes) return undefined
  const value = Option.getOrUndefined(decodeJsonStringOption(payload))

  return LivePresenceValidator(value) ? value : undefined
}

function presenceMessageKey(message: LivePresenceMessage) {
  return `${message.type}:${message.entry.id}:${message.entry.updatedAt}`
}

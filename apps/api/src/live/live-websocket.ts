import type { LiveAuthenticateInput, LiveSubscriptionStatus, Telemetry, TraceContext } from '@kitman/core'
import { getProcessTelemetry } from '@kitman/core'
import {
  LiveAuthentication,
  LiveHeaders,
  LivePresenceSubscriptionOpened,
  LivePresenceSubscriptionUpdate,
  LiveRpcError,
  LiveRpcs,
  LiveSubscriptionEvent,
  LiveSubscriptionOpened,
  LiveWebSubscriptionFrame,
  LiveWebSubscriptionOpened
} from '@kitman/live/rpc/live'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Queue from 'effect/Queue'
import type * as Scope from 'effect/Scope'
import * as Stream from 'effect/Stream'
import type { Headers } from 'effect/http/Headers'
import { RpcServer } from 'effect/rpc'
import type { AgentBindings } from '../auth/agent-actor'
import type { BetterAuthService } from '../auth/auth'
import { errorStatus } from '../error-status'
import { CurrentWork } from '../main-thread-watch'
import type { RunEffect } from '../plugins/effect'
import type { LiveEventService } from '../services/live-event.service'
import type { SessionService } from '../services/session.service'
import type { WorkspaceAccessService } from '../services/workspace-access.service'
import { KitmanLiveRoot, LiveUnauthorizedError, type KitmanLiveSession } from './live-root'
import { createRpcWebSocketHandlers } from './rpc-websocket'

type LiveRootRun = RunEffect<
  AgentBindings | BetterAuthService | WorkspaceAccessService | LiveEventService | SessionService
>

type LiveWebSocketHandlerOptions = {
  readonly telemetry?: Telemetry
  readonly parentForRequest?: (request: Request) => TraceContext | undefined
  readonly scope?: Scope.Scope
}

type LiveConnection = {
  readonly session: KitmanLiveSession
  readonly webSubscriptions: Map<string, { readonly status: () => Promise<LiveSubscriptionStatus> }>
}

export function toLiveRpcError<Cause>(cause: Cause) {
  const message = cause instanceof Error ? cause.message : 'Live call failed'

  const code =
    cause instanceof Error && 'code' in cause && RuntimeType.isString(cause.code) ? cause.code : 'live_failed'

  return new LiveRpcError({
    code,
    message,
    status: errorStatus(cause),
    ...(cause instanceof LiveUnauthorizedError ? { reasonCode: cause.reasonCode, recovery: cause.recovery } : undefined)
  })
}

const attempt = <A>(call: () => Promise<A>) => Effect.tryPromise({ try: call, catch: toLiveRpcError })

const refuse = (code: string, message: string, status: number) =>
  Effect.fail(new LiveRpcError({ code, message, status }))

function authenticateInput(headers: Headers): LiveAuthenticateInput {
  const bearer = headers.authorization?.match(/^Bearer (.+)$/i)?.[1] ?? ''
  const workspaceId = headers[LiveHeaders.workspaceId]
  const clientInstanceId = headers[LiveHeaders.clientInstanceId]

  return {
    token: bearer,
    // SAFETY: the live root validates the whole input, client kind included.
    clientKind: headers[LiveHeaders.clientKind] as LiveAuthenticateInput['clientKind'],
    ...(workspaceId === undefined ? undefined : { workspaceId }),
    ...(clientInstanceId === undefined ? undefined : { clientInstanceId })
  }
}

/**
 * Turns a session's subscription into a stream: the first message opens it, deliveries follow, and ending the
 * stream (the client stops reading or disconnects) disposes the subscription.
 */
function subscriptionStream<Message, Handle extends { readonly dispose: () => Promise<void> }>(
  open: (offer: (message: Message) => Promise<void>) => Promise<Handle>,
  opened: (handle: Handle) => Message
) {
  return Stream.unwrap(
    Effect.gen(function* () {
      const queue = yield* Queue.bounded<Message>(256)
      const runPromise = Effect.runPromiseWith(yield* Effect.context<never>())

      const handle = yield* Effect.acquireRelease(
        attempt(() => open(message => runPromise(Queue.offer(queue, message)).then(() => undefined))),
        subscription => Effect.promise(() => subscription.dispose())
      )

      return Stream.concat(Stream.make(opened(handle)), Stream.fromQueue(queue))
    })
  )
}

/** The live group's handlers and authentication, over sessions from `root`. */
export function liveRpcLayer(root: KitmanLiveRoot) {
  const connections = new Map<number, Promise<LiveConnection>>()

  const connection = (clientId: number) =>
    Effect.suspend(() => {
      const pending = connections.get(clientId)

      return pending === undefined
        ? refuse('live_unauthenticated', 'Live authentication required', 401)
        : attempt(() => pending)
    })

  const kind = (clientId: number, web: boolean) =>
    Effect.filterOrElse(
      connection(clientId),
      live => (live.session.clientKind === 'web') === web,
      () => refuse('live_client_kind_mismatch', 'This live call is not available to this client kind', 400)
    )

  const authentication = Layer.succeed(LiveAuthentication)(
    LiveAuthentication.of((effect, { client, headers, rpc }) =>
      Effect.gen(function* () {
        if (!connections.has(client.id))
          connections.set(
            client.id,
            root.authenticateSession(authenticateInput(headers)).then(session => ({
              session,
              webSubscriptions: new Map()
            }))
          )

        yield* connection(client.id).pipe(Effect.tapError(() => Effect.sync(() => connections.delete(client.id))))

        return yield* effect
      }).pipe(Effect.provideService(CurrentWork, `live RPC ${rpc._tag}`))
    )
  )

  const handlers = LiveRpcs.toLayer({
    Session: (_, { client }) =>
      Effect.map(connection(client.id), ({ session }) => ({
        workspaceId: session.workspaceId,
        clientKind: session.clientKind
      })),
    Subscribe: (input, { client }) =>
      Stream.unwrap(
        Effect.map(kind(client.id, false), ({ session }) =>
          subscriptionStream(
            offer => session.subscribe(input, { deliver: event => offer(LiveSubscriptionEvent.make({ event })) }),
            handle => LiveSubscriptionOpened.make({ subscriptionId: handle.subscriptionId, events: handle.events })
          )
        )
      ),
    Replay: (input, { client }) =>
      Effect.flatMap(kind(client.id, false), ({ session }) => attempt(() => session.replay(input))),
    Ack: (input, { client }) =>
      Effect.flatMap(kind(client.id, false), ({ session }) => attempt(() => session.ack(input))),
    SubscribeWeb: (input, { client }) =>
      Stream.unwrap(
        Effect.map(kind(client.id, true), live =>
          subscriptionStream(
            offer =>
              live.session
                .webSubscribe(input, { deliverFrame: frame => offer(LiveWebSubscriptionFrame.make({ frame })) })
                .then(handle => {
                  live.webSubscriptions.set(handle.subscriptionId, handle)

                  return {
                    handle,
                    dispose: () => handle.dispose().finally(() => live.webSubscriptions.delete(handle.subscriptionId))
                  }
                }),
            ({ handle }) =>
              LiveWebSubscriptionOpened.make({
                subscriptionId: handle.subscriptionId,
                frames: handle.frames,
                ...(handle.scannedThrough === undefined ? undefined : { scannedThrough: handle.scannedThrough })
              })
          )
        )
      ),
    SubscriptionStatus: ({ subscriptionId }, { client }) =>
      Effect.flatMap(kind(client.id, true), live => {
        const subscription = live.webSubscriptions.get(subscriptionId)

        return subscription === undefined
          ? refuse('live_subscription_not_found', 'Live subscription not found', 404)
          : attempt(() => subscription.status())
      }),
    ReplayWeb: (input, { client }) =>
      Effect.flatMap(kind(client.id, true), ({ session }) => attempt(() => session.webReplay(input))),
    AckWeb: (input, { client }) =>
      Effect.flatMap(kind(client.id, true), ({ session }) => attempt(() => session.webAck(input))),
    PublishPresence: (input, { client }) =>
      Effect.flatMap(connection(client.id), ({ session }) => attempt(() => session.publishPresence(input))),
    SubscribePresence: (input, { client }) =>
      Stream.unwrap(
        Effect.map(connection(client.id), ({ session }) =>
          subscriptionStream(
            offer =>
              session.subscribePresence(input, {
                deliverPresence: message => offer(LivePresenceSubscriptionUpdate.make({ message }))
              }),
            handle =>
              LivePresenceSubscriptionOpened.make({ subscriptionId: handle.subscriptionId, entries: handle.entries })
          )
        )
      ),
    ClearPresence: ({ scope }, { client }) =>
      Effect.flatMap(connection(client.id), ({ session }) => attempt(() => session.clearPresence(scope))),
    RecordSessionUpdate: ({ sessionId, input }, { client }) =>
      Effect.flatMap(connection(client.id), ({ session }) =>
        attempt(() => session.recordSessionUpdate(sessionId, input))
      ),
    EndSession: ({ sessionId, input }, { client }) =>
      Effect.flatMap(connection(client.id), ({ session }) => attempt(() => session.endSession(sessionId, input)))
  })

  /** A dropped connection clears its presence; its subscriptions end with their streams. */
  const disconnect = (clientId: number) =>
    Effect.suspend(() => {
      const pending = connections.get(clientId)
      connections.delete(clientId)

      return pending === undefined
        ? Effect.void
        : Effect.promise(() => pending.then(({ session }) => session.dispose()).catch(() => undefined))
    })

  return { layer: Layer.merge(handlers, authentication), disconnect }
}

export function createLiveWebSocketHandlers(run: LiveRootRun, options: LiveWebSocketHandlerOptions = {}) {
  const live = liveRpcLayer(new KitmanLiveRoot(run, options.telemetry ?? getProcessTelemetry('kitman-api')))

  return createRpcWebSocketHandlers({
    server: protocol => RpcServer.make(LiveRpcs).pipe(Effect.provide(Layer.merge(live.layer, protocol))),
    // Its context has the scheduler that names work, which the default one lacks.
    run,
    onDisconnect: live.disconnect,
    ...(options.scope === undefined ? undefined : { scope: options.scope })
  })
}

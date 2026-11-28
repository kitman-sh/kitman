import * as Data from 'effect/Data'
import type { LiveAuthenticateInput } from '@kitman/core/browser'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Scope from 'effect/Scope'
import * as Stream from 'effect/Stream'
import { RpcClient, type RpcClientError, RpcSerialization } from 'effect/rpc'
import * as Socket from 'effect/socket/Socket'
import type {
  KitmanLiveSession,
  KitmanLiveWebSession,
  LiveEventSink,
  LiveFrameSink,
  LivePresenceSink
} from '../contracts'
import { LiveHeaders, LiveRpcs, type LiveRpcError } from './live-group'

type LiveClient = RpcClient.FromGroup<typeof LiveRpcs, RpcClientError.RpcClientError>

/** A failed live call, carrying the server's code so clients can tell reauthentication from other failures. */
export class LiveCallError extends Data.TaggedError('LiveCallError')<{
  readonly message: string
  readonly code: string
  readonly reasonCode: string | undefined
  readonly recovery: 'reauthenticate' | undefined
}> {
  constructor(error: LiveRpcError | { readonly message: string }) {
    super({
      message: error.message,
      code: 'code' in error ? error.code : 'live_transport_failed',
      reasonCode: 'reasonCode' in error ? error.reasonCode : undefined,
      recovery: 'recovery' in error ? error.recovery : undefined
    })
  }
}

const authHeaders = (input: LiveAuthenticateInput) => ({
  authorization: `Bearer ${input.token}`,
  [LiveHeaders.clientKind]: input.clientKind,
  ...(input.workspaceId === undefined ? undefined : { [LiveHeaders.workspaceId]: input.workspaceId }),
  ...(input.clientInstanceId === undefined ? undefined : { [LiveHeaders.clientInstanceId]: input.clientInstanceId })
})

/** The protocol for a live connection: a WebSocket to the URL, or a test transport. */
export type LiveProtocol = Layer.Layer<RpcClient.Protocol>

export const liveWebSocketProtocol = (url: string): LiveProtocol =>
  RpcClient.layerProtocolSocket({ retryTransientErrors: true }).pipe(
    Layer.provide(Socket.layerWebSocket(url)),
    Layer.provide(Socket.layerWebSocketConstructorGlobal),
    Layer.provide(RpcSerialization.layerJson)
  )

/** A live root whose sessions follow the client kind: framed for the web, event streams otherwise. */
export type KitmanLiveRpcRoot = Disposable & {
  authenticate(input: LiveAuthenticateInput & { readonly clientKind: 'web' }): Promise<KitmanLiveWebSession>
  authenticate(input: LiveAuthenticateInput): Promise<KitmanLiveSession>
}

type Connection = {
  readonly client: LiveClient
  readonly scope: Scope.Closeable
  readonly headers: Readonly<Record<string, string>>
  /** Fails the `authenticate` still waiting on this connection. */
  readonly abandon: (error: Error) => void
}

/**
 * A live root over Effect RPC. Each `authenticate` opens a fresh connection and closes the previous one; the
 * returned session notifies `onBroken` listeners when that connection drops, so the client can reconnect and
 * resume from its cursors.
 */
export function connectKitmanLiveRoot(protocol: string | (() => LiveProtocol)): KitmanLiveRpcRoot {
  let current: Connection | undefined

  const close = () => {
    const previous = current
    current = undefined

    if (previous === undefined) return

    // Interrupting the pending call waits up to 1 s for the server to acknowledge, which never comes while unreachable.
    previous.abandon(new Error('Live connection closed'))
    void Effect.runPromise(Scope.close(previous.scope, Exit.void))
  }

  const authenticate = async (input: LiveAuthenticateInput) => {
    close()

    const brokenListeners = new Set<(error: Error) => void>()
    const scope = Scope.makeUnsafe()
    let connected = false

    const hooks = Layer.succeed(RpcClient.ConnectionHooks)({
      onConnect: Effect.sync(() => {
        connected = true
      }),
      onDisconnect: Effect.sync(() => {
        if (!connected) return
        connected = false
        brokenListeners.forEach(listener => listener(new Error('Live connection dropped')))
      })
    })

    const layer = (RuntimeType.isString(protocol) ? liveWebSocketProtocol(protocol) : protocol()).pipe(
      Layer.provideMerge(hooks)
    )

    const client = await Effect.runPromise(
      Layer.buildWithScope(layer, scope).pipe(
        Effect.flatMap(context => RpcClient.make(LiveRpcs).pipe(Effect.provideContext(context))),
        Scope.provide(scope)
      )
    )

    let abandon: (error: Error) => void = () => {}

    const abandoned = new Promise<never>((_resolve, reject) => {
      abandon = reject
    })

    const connection: Connection = { client, scope, headers: authHeaders(input), abandon }
    current = connection

    try {
      const session = await Promise.race([call(connection, client.Session(undefined)), abandoned])

      return liveSession(connection, session.clientKind, listener => brokenListeners.add(listener))
    } catch (error) {
      if (current === connection) close()

      throw error
    }
  }

  return {
    // SAFETY: the session shape follows the clientKind the server confirmed.
    authenticate: authenticate as KitmanLiveRpcRoot['authenticate'],
    [Symbol.dispose]: close
  }
}

const withHeaders = <A, E, R>(connection: Connection, effect: Effect.Effect<A, E, R>) =>
  RpcClient.withHeaders(effect, connection.headers)

const toError = (error: LiveRpcError | { readonly message: string }) => new LiveCallError(error)

function call<A>(connection: Connection, effect: Effect.Effect<A, LiveRpcError | RpcClientErrorLike>) {
  return Effect.runPromise(withHeaders(connection, effect).pipe(Effect.mapError(toError)))
}

type RpcClientErrorLike = { readonly message: string }

/**
 * Runs a subscription stream: the first message opens it, the rest go to the sink in order. A sink that
 * throws ends the stream, which closes the subscription on the server.
 */
function openStream<Message extends { readonly _tag: string }, Opened extends Message>(
  connection: Connection,
  stream: Stream.Stream<Message, LiveRpcError | RpcClientErrorLike>,
  isOpened: (message: Message) => message is Opened,
  deliver: (message: Exclude<Message, Opened>) => Promise<void>
) {
  return new Promise<{ readonly opened: Opened; readonly dispose: () => Promise<void> }>((resolve, reject) => {
    const opened = Deferred.makeUnsafe<Opened, LiveCallError>()

    const fiber = Effect.runFork(
      withHeaders(
        connection,
        Stream.runForEach(stream, message =>
          isOpened(message)
            ? Deferred.succeed(opened, message)
            : // SAFETY: every message that is not the opening one is a delivery.
              Effect.promise(() => deliver(message as Exclude<Message, Opened>))
        )
      ).pipe(
        Effect.mapError(toError),
        Effect.tapError(error => Deferred.fail(opened, error)),
        // Ended any other way first (its connection closed, a defect), the subscribe would otherwise never settle.
        Effect.ensuring(Deferred.fail(opened, toError({ message: 'Live subscription ended before it opened' }))),
        Scope.provide(connection.scope)
      )
    )

    Effect.runPromise(Deferred.await(opened)).then(
      message =>
        resolve({
          opened: message,
          dispose: () => Effect.runPromise(Fiber.interrupt(fiber)).then(() => undefined)
        }),
      reject
    )
  })
}

function liveSession(
  connection: Connection,
  clientKind: string,
  onBroken: (listener: (error: Error) => void) => void
): KitmanLiveSession | KitmanLiveWebSession {
  const { client } = connection

  const presence = {
    publishPresence: input => call(connection, client.PublishPresence(input)),
    subscribePresence: async (input, sink: LivePresenceSink) => {
      const { opened, dispose } = await openStream(
        connection,
        client.SubscribePresence(input),
        message => message._tag === 'Opened',
        message => sink.deliverPresence(message.message)
      )

      return { subscriptionId: opened.subscriptionId, entries: opened.entries, dispose }
    },
    clearPresence: scope => call(connection, client.ClearPresence(scope === undefined ? {} : { scope })),
    recordSessionUpdate: (sessionId, input) => call(connection, client.RecordSessionUpdate({ sessionId, input })),
    endSession: (sessionId, input) => call(connection, client.EndSession({ sessionId, input })),
    onBroken
  } satisfies Partial<KitmanLiveSession>

  if (clientKind === 'web')
    return {
      ...presence,
      subscribeWeb: async (input, sink: LiveFrameSink) => {
        const { opened, dispose } = await openStream(
          connection,
          client.SubscribeWeb(input),
          message => message._tag === 'Opened',
          message => sink.deliverFrame(message.frame)
        )

        return {
          subscriptionId: opened.subscriptionId,
          frames: opened.frames,
          ...(opened.scannedThrough === undefined ? undefined : { scannedThrough: opened.scannedThrough }),
          status: () => call(connection, client.SubscriptionStatus({ subscriptionId: opened.subscriptionId })),
          dispose
        }
      },
      replayWeb: input => call(connection, client.ReplayWeb(input)),
      ackWeb: input => call(connection, client.AckWeb(input))
    } satisfies KitmanLiveWebSession

  return {
    ...presence,
    subscribe: async (input, sink: LiveEventSink) => {
      const { opened, dispose } = await openStream(
        connection,
        client.Subscribe(input),
        message => message._tag === 'Opened',
        message => sink.deliver(message.event)
      )

      return {
        subscriptionId: opened.subscriptionId,
        events: opened.events,
        ...(opened.scannedThrough === undefined ? undefined : { scannedThrough: opened.scannedThrough }),
        dispose
      }
    },
    replay: input => call(connection, client.Replay(input)),
    ack: input => call(connection, client.Ack(input)).then(() => undefined)
  } satisfies KitmanLiveSession
}

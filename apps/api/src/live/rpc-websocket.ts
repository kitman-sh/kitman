import * as RuntimeType from '@kitman/core/runtime-type'
import * as Cause from 'effect/Cause'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Queue from 'effect/Queue'
import type * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import { RpcSerialization, RpcServer } from 'effect/rpc'
import type { FromClientEncoded, FromServerEncoded, RequestEncoded } from 'effect/rpc/RpcMessage'

// Elysia 1.4.31 omits Bun 1.5.0's read controls from its raw socket declaration.
declare module 'elysia/ws/bun' {
  interface ServerWebSocket<T> {
    pause(): void
    resume(): void
  }
}

/** Periodic WebSocket control-frame ping interval, well below Cloudflare Tunnel's 100 s idle timeout. */
export const DefaultWebSocketPingIntervalMs = 25_000

const PauseAtPendingMessages = 64

const ResumeAtPendingMessages = 16

type RawWebSocket = {
  /** Bun's: 0 when the message was dropped, as it is once the client has stopped reading 16 MB ago. */
  readonly send: (message: string) => number
  readonly close: (code?: number, reason?: string) => void
  readonly pause: () => void
  readonly resume: () => void
  readonly ping?: (data?: string | Uint8Array) => number
}

type ElysiaWebSocket = {
  readonly raw: RawWebSocket
  readonly data?: { readonly request?: Request }
}

type Client = {
  readonly id: number
  pending: number
  paused: boolean
  readonly socket: RawWebSocket
  readonly parser: ReturnType<RpcSerialization.RpcSerialization['Service']['makeUnsafe']>
  readonly headers: ReadonlyArray<[string, string]>
}

const activeWebSockets = new Set<RawWebSocket>()

/** Sends a clean close frame (`1001 Going Away` by default) to every active RPC WebSocket before shutdown. */
export function closeActiveWebSockets(code = 1001, reason = 'Going Away') {
  const open = [...activeWebSockets]
  activeWebSockets.clear()

  for (const socket of open) {
    try {
      socket.close(code, reason)
    } catch {
      // Best-effort close during shutdown.
    }
  }
}

/**
 * Serves an RPC server over Elysia's WebSocket handlers. Each socket is one RPC client; its upgrade headers
 * travel with every request, and `onDisconnect` runs when it closes.
 */
export const makeWebSocketRpcProtocol = (options: {
  readonly onDisconnect?: (clientId: number) => Effect.Effect<void>
  /** The encoded response a request is refused with before the server looks it up or decodes it, if any. */
  readonly refuse?: (request: RequestEncoded) => Effect.Effect<Option.Option<Schema.Json>>
}) =>
  Effect.gen(function* () {
    const serialization = RpcSerialization.json
    const disconnects = yield* Queue.make<number>()
    const clients = new Map<number, Client>()
    const sockets = new WeakMap<RawWebSocket, Client>()
    let nextClientId = 0
    let writeRequest: (clientId: number, message: FromClientEncoded) => Effect.Effect<void> = () => Effect.void

    const send = (clientId: number, response: FromServerEncoded | Schema.Json) =>
      Effect.sync(() => {
        const client = clients.get(clientId)
        const encoded = client?.parser.encode(response)

        if (client === undefined || encoded === undefined) return

        // A dropped frame is never resent: close, so the client reconnects instead of waiting on it.
        if (client.socket.send(String(encoded)) === 0) client.socket.close(1013, 'backpressure')
      })

    const protocol = yield* RpcServer.Protocol.make(write => {
      writeRequest = write

      return Effect.succeed({
        disconnects,
        send,
        end: (clientId: number) => Effect.sync(() => clients.get(clientId)?.socket.close(1000, 'end')),
        clientIds: Effect.sync(() => new Set(clients.keys())),
        initialMessage: Effect.succeedNone,
        supportsAck: true,
        supportsTransferables: false,
        supportsSpanPropagation: true,
        supportsNotifications: true,
        codecFor: serialization.codecFor
      })
    })

    const open = (ws: ElysiaWebSocket) =>
      Effect.sync(() => {
        const client: Client = {
          id: nextClientId++,
          socket: ws.raw,
          pending: 0,
          paused: false,
          parser: serialization.makeUnsafe(),
          headers: [...(ws.data?.request?.headers.entries() ?? [])].map(([name, value]) => [name.toLowerCase(), value])
        }

        clients.set(client.id, client)
        sockets.set(ws.raw, client)
        activeWebSockets.add(ws.raw)
      })

    const handleMessage = <Data>(client: Client, data: Data) =>
      Effect.suspend(() => {
        // SAFETY: the JSON parser returns the protocol messages the RPC client encoded.
        const decoded = client.parser.decode(rawMessage(data)) as ReadonlyArray<FromClientEncoded>

        return Effect.forEach(
          decoded,
          request => {
            if (!Predicate.isTagged(request, 'Request')) return writeRequest(client.id, request)

            const merged = { ...request, headers: [...client.headers, ...request.headers] }

            return Effect.flatMap(options.refuse?.(merged) ?? Effect.succeedNone, refusal =>
              Option.match(refusal, {
                onNone: () => writeRequest(client.id, merged),
                onSome: response => send(client.id, response)
              })
            )
          },
          { discard: true }
        )
      })

    const message = <Data>(ws: ElysiaWebSocket, data: Data) =>
      Effect.suspend(() => {
        const client = sockets.get(ws.raw)

        if (client === undefined) return Effect.void

        client.pending += 1

        if (!client.paused && client.pending >= PauseAtPendingMessages) {
          client.paused = true
          client.socket.pause()
        }

        return Effect.ensuring(
          handleMessage(client, data),
          Effect.sync(() => {
            if (sockets.get(ws.raw) !== client) return
            client.pending -= 1

            if (client.paused && client.pending <= ResumeAtPendingMessages) {
              client.paused = false
              client.socket.resume()
            }
          })
        )
      })

    const close = (ws: ElysiaWebSocket) =>
      Effect.suspend(() => {
        activeWebSockets.delete(ws.raw)
        const client = sockets.get(ws.raw)

        if (client === undefined) return Effect.void
        sockets.delete(ws.raw)
        clients.delete(client.id)

        return Queue.offer(disconnects, client.id).pipe(
          Effect.andThen(options.onDisconnect?.(client.id) ?? Effect.void)
        )
      })

    const pingAll = Effect.sync(() => {
      for (const client of clients.values()) {
        try {
          client.socket.ping?.()
        } catch {
          // A socket that is already closing will emit its close event.
        }
      }
    })

    return { protocol, open, message, close, pingAll }
  })

function rawMessage<Data>(data: Data): string | Uint8Array {
  if (RuntimeType.isString(data)) return data

  if (data instanceof Uint8Array) return data

  if (data instanceof ArrayBuffer) return new Uint8Array(data)

  // Elysia parses JSON text frames; the RPC parser expects the text.
  return JSON.stringify(data)
}

/** Elysia WebSocket handlers for an RPC server, supervised within the caller's scope when provided. */
export function createRpcWebSocketHandlers<E, R>(input: {
  readonly server: (protocol: Layer.Layer<RpcServer.Protocol>) => Effect.Effect<never, E, R | Scope.Scope>
  readonly run: <A>(effect: Effect.Effect<A, E, R>) => Promise<A>
  readonly onDisconnect?: (clientId: number) => Effect.Effect<void>
  readonly refuse?: (request: RequestEncoded) => Effect.Effect<Option.Option<Schema.Json>>
  readonly scope?: Scope.Scope
  readonly pingIntervalMs?: number
}) {
  const bridge = Effect.runSync(makeWebSocketRpcProtocol(input))

  let started = false
  let stopServer: (() => Effect.Effect<void>) | undefined

  if (input.scope !== undefined) {
    Effect.runSync(
      Scope.addFinalizer(
        input.scope,
        Effect.suspend(() => stopServer?.() ?? Effect.void)
      )
    )
  }

  const start = () => {
    if (started) return
    started = true
    const pingIntervalMs = input.pingIntervalMs ?? DefaultWebSocketPingIntervalMs

    const supervised = Effect.gen(function* () {
      const stopSignal = yield* Deferred.make<void>()

      stopServer = () => Deferred.succeed(stopSignal, undefined).pipe(Effect.asVoid)

      if (pingIntervalMs > 0)
        yield* Effect.sleep(pingIntervalMs).pipe(Effect.andThen(bridge.pingAll), Effect.forever, Effect.forkScoped)

      const serverFiber = yield* input
        .server(Layer.succeed(RpcServer.Protocol)(bridge.protocol))
        .pipe(Effect.forkScoped)

      yield* Effect.raceFirst(
        Deferred.await(stopSignal).pipe(Effect.andThen(Fiber.interrupt(serverFiber))),
        Fiber.await(serverFiber).pipe(
          Effect.flatMap(exit =>
            Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
              ? Effect.logError('rpc_websocket.server_exited').pipe(
                  Effect.annotateLogs({ cause: Cause.pretty(exit.cause) })
                )
              : Effect.void
          )
        )
      )
    }).pipe(
      Effect.scoped,
      Effect.tapCause(cause =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logError('rpc_websocket.server_failed').pipe(Effect.annotateLogs({ cause: Cause.pretty(cause) }))
      ),
      Effect.ensuring(
        Effect.sync(() => {
          started = false
          stopServer = undefined
        })
      )
    )

    void input.run(supervised).catch(() => {
      started = false
      stopServer = undefined
    })
  }

  return {
    sendPings: true,
    idleTimeout: 120,
    open(ws: ElysiaWebSocket) {
      start()
      Effect.runSync(bridge.open(ws))
    },
    message<Data>(ws: ElysiaWebSocket, data: Data) {
      Effect.runFork(bridge.message(ws, data))
    },
    close(ws: ElysiaWebSocket) {
      Effect.runFork(bridge.close(ws))
    }
  }
}

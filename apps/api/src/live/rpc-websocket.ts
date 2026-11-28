import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Queue from 'effect/Queue'
import type * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'
import { RpcSerialization, RpcServer } from 'effect/rpc'
import type { FromClientEncoded, FromServerEncoded, RequestEncoded } from 'effect/rpc/RpcMessage'

type RawWebSocket = {
  /** Bun's: 0 when the message was dropped, as it is once the client has stopped reading 16 MB ago. */
  readonly send: (message: string) => number
  readonly close: (code?: number, reason?: string) => void
}

type ElysiaWebSocket = {
  readonly raw: RawWebSocket
  readonly data?: { readonly request?: Request }
}

type Client = {
  readonly id: number
  readonly socket: RawWebSocket
  readonly parser: ReturnType<RpcSerialization.RpcSerialization['Service']['makeUnsafe']>
  readonly headers: ReadonlyArray<[string, string]>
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
          parser: serialization.makeUnsafe(),
          headers: [...(ws.data?.request?.headers.entries() ?? [])].map(([name, value]) => [name.toLowerCase(), value])
        }

        clients.set(client.id, client)
        sockets.set(ws.raw, client)
      })

    const message = <Data>(ws: ElysiaWebSocket, data: Data) =>
      Effect.suspend(() => {
        const client = sockets.get(ws.raw)

        if (client === undefined) return Effect.void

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

    const close = (ws: ElysiaWebSocket) =>
      Effect.suspend(() => {
        const client = sockets.get(ws.raw)

        if (client === undefined) return Effect.void
        sockets.delete(ws.raw)
        clients.delete(client.id)

        return Queue.offer(disconnects, client.id).pipe(
          Effect.andThen(options.onDisconnect?.(client.id) ?? Effect.void)
        )
      })

    return { protocol, open, message, close }
  })

function rawMessage<Data>(data: Data): string | Uint8Array {
  if (RuntimeType.isString(data)) return data

  if (data instanceof Uint8Array) return data

  if (data instanceof ArrayBuffer) return new Uint8Array(data)

  // Elysia parses JSON text frames; the RPC parser expects the text.
  return JSON.stringify(data)
}

/** Elysia WebSocket handlers for an RPC server, which starts on the first connection and runs for the process's lifetime. */
export function createRpcWebSocketHandlers<E, R>(input: {
  readonly server: (protocol: Layer.Layer<RpcServer.Protocol>) => Effect.Effect<never, E, R | Scope.Scope>
  readonly run: <A>(effect: Effect.Effect<A, E, R>) => Promise<A>
  readonly onDisconnect?: (clientId: number) => Effect.Effect<void>
  readonly refuse?: (request: RequestEncoded) => Effect.Effect<Option.Option<Schema.Json>>
}) {
  const bridge = Effect.runSync(makeWebSocketRpcProtocol(input))

  let started = false

  const start = () => {
    if (started) return
    started = true
    void input.run(Effect.scoped(input.server(Layer.succeed(RpcServer.Protocol)(bridge.protocol))))
  }

  return {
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

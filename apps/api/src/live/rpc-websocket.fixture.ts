import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { RpcClient, RpcSerialization } from 'effect/rpc'
import * as Socket from 'effect/socket/Socket'

type Handlers = {
  readonly open: (ws: { readonly raw: ServerSocket; readonly data: { readonly request: Request } }) => void
  readonly message: (ws: { readonly raw: ServerSocket }, message: string) => void
  readonly close: (ws: { readonly raw: ServerSocket }, code: number, reason: string) => void
}

type ServerSocket = {
  readonly pause: () => void
  readonly resume: () => void
  readonly send: (message: string) => number
  readonly close: (code?: number) => void
}

type Listener = (event: { readonly data?: string; readonly code?: number; readonly reason?: string }) => void

/**
 * Connects RPC clients to Elysia WebSocket handlers in-process, one socket per (re)connect. `drop` closes the
 * current socket from the server side, as a lost connection would.
 */
export function inProcessRpcSockets(handlers: Handlers, request: () => Request) {
  let drop = () => {}

  const connect = () => {
    const listeners = new Map<string, Set<Listener>>()
    let open = true

    const emit = (type: string, event: Parameters<Listener>[0]) =>
      listeners.get(type)?.forEach(listener => listener(event))

    const server: ServerSocket = {
      pause: () => undefined,
      resume: () => undefined,
      send: message => {
        queueMicrotask(() => open && emit('message', { data: message }))

        return message.length
      },
      close: code => closeBoth(code ?? 1000)
    }

    const closeBoth = (code: number) => {
      if (!open) return
      open = false
      handlers.close({ raw: server }, code, 'closed')
      emit('close', { code, reason: 'closed' })
    }

    const client = {
      get readyState() {
        return open ? 1 : 3
      },
      addEventListener: (type: string, listener: Listener) => {
        listeners.set(type, (listeners.get(type) ?? new Set()).add(listener))
      },
      removeEventListener: (type: string, listener: Listener) => {
        listeners.get(type)?.delete(listener)
      },
      send: (message: string | Uint8Array) =>
        queueMicrotask(() => open && handlers.message({ raw: server }, String(message))),
      close: (code = 1000) => closeBoth(code)
    }

    handlers.open({ raw: server, data: { request: request() } })
    drop = () => closeBoth(1006)

    return client
  }

  return {
    protocol: (): Layer.Layer<RpcClient.Protocol> =>
      RpcClient.layerProtocolSocket({ retryTransientErrors: true }).pipe(
        Layer.provide(
          Layer.effect(Socket.Socket)(
            Socket.fromWebSocket(
              Effect.acquireRelease(Effect.sync(connect), socket => Effect.sync(() => socket.close()))
            )
          )
        ),
        Layer.provide(RpcSerialization.layerJson)
      ),
    drop: () => drop()
  }
}

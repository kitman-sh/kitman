import { describe, expect, it } from '@effect/vitest'
import { TestFailure } from '@kitman/core/test-failure'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Queue from 'effect/Queue'
import * as Scope from 'effect/Scope'
import * as RpcMessage from 'effect/rpc/RpcMessage'
import { closeActiveWebSockets, createRpcWebSocketHandlers, makeWebSocketRpcProtocol } from './rpc-websocket'

const blockedSocket = Effect.gen(function* () {
  const events: string[] = []

  const raw = {
    send: () => 1,
    close: () => undefined,
    pause: () => void events.push('pause'),
    resume: () => void events.push('resume')
  }

  const bridge = yield* makeWebSocketRpcProtocol({})
  const writes = yield* Queue.make<void>()
  yield* Effect.forkChild(
    bridge.protocol.run(() => Queue.take(writes)),
    { startImmediately: true }
  )
  yield* bridge.open({ raw })

  const send = Effect.forkChild(bridge.message({ raw }, RpcMessage.constPing), { startImmediately: true })

  return { bridge, raw, events, send, writes }
})

describe('makeWebSocketRpcProtocol', () => {
  it.effect('pauses at 64 pending messages and resumes only when 16 remain', () =>
    Effect.gen(function* () {
      const { bridge, raw, events, send, writes } = yield* blockedSocket
      const pending = yield* Effect.replicateEffect(send, 63)
      expect(events).toEqual([])
      const last = yield* send
      expect(events).toEqual(['pause'])

      yield* Effect.replicateEffect(Queue.offer(writes, undefined), 47)
      yield* Fiber.joinAll(pending.slice(0, 47))
      expect(events).toEqual(['pause'])
      yield* Queue.offer(writes, undefined)
      yield* Fiber.joinAll(pending.slice(47, 48))
      expect(events).toEqual(['pause', 'resume'])

      yield* Effect.replicateEffect(Queue.offer(writes, undefined), 16)
      yield* Fiber.join(last)
      expect(events).toEqual(['pause', 'resume'])
      yield* bridge.close({ raw })
    })
  )

  it.effect('drops pending messages on close and starts the next client at zero', () =>
    Effect.gen(function* () {
      const { bridge, raw, events, send } = yield* blockedSocket
      const old = yield* Effect.replicateEffect(send, 64)
      yield* bridge.close({ raw })
      yield* bridge.open({ raw })
      yield* Effect.replicateEffect(send, 63)
      expect(events).toEqual(['pause'])
      yield* send
      expect(events).toEqual(['pause', 'pause'])

      yield* Fiber.interruptAll(old)
      expect(events).toEqual(['pause', 'pause'])
      yield* bridge.close({ raw })
    })
  )

  it.effect('closes a socket whose frame was dropped, so its client reconnects instead of waiting on it', () =>
    Effect.gen(function* () {
      const closes: (number | undefined)[] = []
      let accepted = true

      const raw = {
        pause: () => undefined,
        resume: () => undefined,
        send: () => (accepted ? 1 : 0),
        close: (code?: number) => void closes.push(code)
      }

      const bridge = yield* makeWebSocketRpcProtocol({})

      yield* bridge.open({ raw })
      const [clientId] = yield* bridge.protocol.clientIds

      yield* bridge.protocol.send(clientId ?? -1, RpcMessage.constPong)
      expect(closes).toEqual([])

      accepted = false
      yield* bridge.protocol.send(clientId ?? -1, RpcMessage.constPong)
      expect(closes).toEqual([1013])
      yield* bridge.close({ raw })
    })
  )

  it.effect('pings all open sockets and closes active sockets cleanly with 1001 Going Away', () =>
    Effect.gen(function* () {
      let pings = 0
      const closes: { readonly code: number | undefined; readonly reason: string | undefined }[] = []

      const raw = {
        pause: () => undefined,
        resume: () => undefined,
        send: () => 1,
        ping: () => {
          pings += 1

          return 1
        },
        close: (code?: number, reason?: string) => void closes.push({ code, reason })
      }

      const bridge = yield* makeWebSocketRpcProtocol({})
      yield* bridge.open({ raw })
      yield* bridge.pingAll
      expect(pings).toBe(1)

      closeActiveWebSockets()
      expect(closes).toEqual([{ code: 1001, reason: 'Going Away' }])
      yield* bridge.close({ raw })
    })
  )

  it.live('supervises the RpcServer fiber, resets started on unexpected exit, and stops with its scope', () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      let starts = 0
      const restarted = yield* Deferred.make<void>()

      const handlers = createRpcWebSocketHandlers({
        scope,
        pingIntervalMs: 10,
        server: () =>
          Effect.gen(function* () {
            starts += 1

            if (starts === 1) return yield* new TestFailure({ message: 'transient server crash' })

            yield* Deferred.succeed(restarted, undefined)

            return yield* Effect.never
          }),
        run: Effect.runPromise
      })

      let pings = 0

      const raw = {
        pause: () => undefined,
        resume: () => undefined,
        send: () => 1,
        ping: () => ++pings,
        close: () => undefined
      }

      handlers.open({ raw })
      yield* Effect.sleep('25 millis')
      expect(starts).toBe(1)

      // After unexpected exit, started was reset so the next connection restarts the supervised server cleanly.
      handlers.open({ raw })
      yield* Deferred.await(restarted)
      yield* Effect.sleep('25 millis')
      expect(starts).toBe(2)
      expect(pings).toBeGreaterThanOrEqual(1)

      handlers.close({ raw })
      yield* Scope.close(scope, Exit.void)
    })
  )
})

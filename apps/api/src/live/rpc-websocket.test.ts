import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as RpcMessage from 'effect/rpc/RpcMessage'
import { makeWebSocketRpcProtocol } from './rpc-websocket'

describe('makeWebSocketRpcProtocol', () => {
  it.effect('closes a socket whose frame was dropped, so its client reconnects instead of waiting on it', () =>
    Effect.gen(function* () {
      const closes: (number | undefined)[] = []
      let accepted = true

      const raw = {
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
    })
  )
})

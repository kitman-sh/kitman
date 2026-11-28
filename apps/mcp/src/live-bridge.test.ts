import { McpPlatformLive } from './platform'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { describe, expect, test, it } from '@effect/vitest'
import { LiveEventTypes, type LiveEvent, type LiveSubscribeInput } from '@kitman/core'
import { liveWebSocketUrl, startMcpLiveBridge, type McpLiveClient } from './live-bridge'

describe('MCP live bridge', () => {
  it.effect('connects and disconnects an injected live client', () =>
    Effect.gen(function* () {
      const calls: string[] = []
      let state: McpLiveClient['state'] = 'disconnected'

      const bridge = yield* startMcpLiveBridge(testConfig(), {
        client: {
          get state() {
            return state
          },
          connect: Effect.sync(() => {
            calls.push('connect')
            state = 'caught_up'
          }),
          disconnect: Effect.sync(() => {
            calls.push('disconnect')
            state = 'disconnected'
          })
        }
      })

      expect(bridge.state()).toBe('caught_up')
      yield* bridge.close
      expect(calls).toEqual(['connect', 'disconnect'])
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.live(
    'ends a connect to an unreachable API at once when interrupted, so a startup timeout can fall back',
    () =>
      Effect.gen(function* () {
        const keyPair = yield* Effect.promise(() => crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']))

        if (!('privateKey' in keyPair)) return yield* Effect.die('Expected key pair')

        const config = testConfig()

        const credential = {
          ...config.credential,
          privateKeyJwk: yield* storedJwk(keyPair.privateKey),
          publicKeyJwk: yield* storedJwk(keyPair.publicKey)
        }

        const exit = yield* startMcpLiveBridge({ ...config, apiUrl: 'http://127.0.0.1:9', credential }).pipe(
          Effect.timeout('100 millis'),
          Effect.exit
        )

        expect(Exit.isFailure(exit)).toBe(true)
      }).pipe(Effect.provide(McpPlatformLive)),
    900
  )

  test('derives the internal live WebSocket endpoint from the API URL', () => {
    expect(liveWebSocketUrl('https://api.kitman.test')).toBe('wss://api.kitman.test/v1/live')
    expect(liveWebSocketUrl('http://localhost:3002')).toBe('ws://localhost:3002/v1/live')
  })

  it.effect('lazily subscribes to requested Teams and forwards LiveEvents', () =>
    Effect.gen(function* () {
      const delivered: LiveEvent[] = []
      const subscriptionCloses: string[] = []
      let sink: Parameters<NonNullable<McpLiveClient['subscribe']>>[1] | undefined
      const subscribeInputs: LiveSubscribeInput[] = []

      const bridge = yield* startMcpLiveBridge(testConfig(), {
        client: {
          state: 'disconnected',
          connect: Effect.void,
          disconnect: Effect.void,
          subscribe: (input, nextSink) =>
            Effect.sync(() => {
              subscribeInputs.push(input)
              sink = nextSink

              return {
                subscriptionId: 'subscription-1',
                intentId: 'intent-1',
                lastAcknowledgedCursor: undefined,
                scope: input.scope,
                close: () => {
                  subscriptionCloses.push('close')

                  return Promise.resolve()
                }
              }
            })
        },
        onEvent: event => Effect.sync(() => void delivered.push(event))
      })

      expect(subscribeInputs).toEqual([])
      yield* bridge.subscribeTeam('team-1')
      yield* bridge.subscribeTeam('team-1')
      expect(subscribeInputs).toEqual([{ scope: { kind: 'team', workspaceId: 'ws-2', teamId: 'team-1' } }])

      yield* Effect.promise(() => Promise.resolve(sink?.deliver(liveEvent({ id: 'live-event-1' }))))
      yield* Effect.promise(() =>
        Promise.resolve(sink?.deliverBatch([liveEvent({ id: 'live-event-2' }), liveEvent({ id: 'live-event-3' })]))
      )
      expect(delivered.map(event => event.id)).toEqual(['live-event-1', 'live-event-2', 'live-event-3'])

      yield* bridge.close
      expect(subscriptionCloses).toEqual(['close'])
    }).pipe(Effect.provide(McpPlatformLive))
  )
})

function liveEvent(overrides: Partial<LiveEvent>): LiveEvent {
  return {
    id: 'live-event-1',
    specversion: '1.0',
    type: LiveEventTypes.TaskThreadEntryCreated,
    source: '/test',
    time: '2026-05-17T00:00:00.000Z',
    datacontenttype: 'application/json',
    workspaceid: 'ws-2',
    teamid: 'team-1',
    taskid: 'task-1',
    data: {},
    ...overrides
  }
}

const storedJwk = (key: CryptoKey) =>
  Effect.promise(() => crypto.subtle.exportKey('jwk', key)).pipe(
    Effect.map(({ kty = '', crv = '', x = '', d }) => (d === undefined ? { kty, crv, x } : { kty, crv, x, d }))
  )

function testConfig() {
  return {
    apiUrl: 'https://api.kitman.test',
    credentialName: 'OpenCode',
    workspaceId: 'ws-2',
    teamId: 'team-1',
    credential: {
      agentId: 'agent-1',
      hostId: 'host-1',
      privateKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'public-key', d: 'private-key' },
      publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'public-key' },
      workspaceId: 'ws-2',
      teamId: 'team-1'
    }
  }
}

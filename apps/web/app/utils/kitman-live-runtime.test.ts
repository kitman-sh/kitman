import {
  LiveEventTypes,
  type LiveEvent,
  type LivePresenceEntry,
  type LivePresenceMessage,
  type LiveTokenCreateResult,
  type LiveWebSubscribeInput
} from '@kitman/core'
import type { KitmanLiveSession, KitmanLiveWebSession } from '@kitman/live'
import { createKitmanLiveClient } from '@kitman/live'
import { describe, expect, test, vi } from 'vitest'
import { watch } from 'vue'
import {
  createKitmanLiveRuntime,
  liveWebSocketUrl,
  type DisposableKitmanLiveRoot,
  type KitmanLiveTokenRequest
} from './kitman-live-runtime'

const disconnectDelays: Promise<void>[] = []

/** Live client whose disconnect waits on the next queued delay, to exercise reconnect ordering. */
const createClientWithDelayedDisconnect: typeof createKitmanLiveClient = options => {
  const client = createKitmanLiveClient(options)
  const disconnect = client.disconnect.bind(client)

  return Object.assign(client, {
    disconnect: async () => {
      const delay = disconnectDelays.shift()

      if (delay !== undefined) await delay

      return await disconnect()
    }
  })
}

function liveToken(overrides: Partial<LiveTokenCreateResult> = {}): LiveTokenCreateResult {
  return {
    token: 'kitman_live_token',
    workspaceId: 'ws_1',
    clientKind: 'web',
    clientInstanceId: 'web-client-1',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...overrides
  }
}

function rootFactory(
  input: {
    readonly sessions?: KitmanLiveSession[]
    readonly disposed?: string[]
    readonly urls?: string[]
    readonly authenticateInputs?: unknown[]
    readonly failAuthenticate?: boolean
  } = {}
) {
  return (url: string): DisposableKitmanLiveRoot => {
    input.urls?.push(url)

    return {
      authenticate: async authInput => {
        input.authenticateInputs?.push(authInput)

        if (input.failAuthenticate) throw new Error('cannot connect')

        const session = input.sessions?.shift()

        if (session === undefined) throw new Error('missing test live session')

        return session
      },
      [Symbol.dispose]: () => {
        input.disposed?.push(url)
      }
    }
  }
}

function createWebSession(
  input: Pick<KitmanLiveWebSession, 'subscribeWeb'> & Partial<Pick<KitmanLiveWebSession, 'ackWeb' | 'replayWeb'>>
): KitmanLiveWebSession {
  return {
    subscribeWeb: input.subscribeWeb,
    ackWeb:
      input.ackWeb ??
      (async acknowledgement => ({
        ...acknowledgement,
        acknowledged: true,
        acknowledgedAt: '2026-01-01T00:00:00.000Z'
      })),
    replayWeb: input.replayWeb ?? (async () => ({ events: [], scannedThrough: 'opaque-default', hasMore: false }))
  }
}

const presenceEntry = (overrides: Partial<LivePresenceEntry> = {}): LivePresenceEntry => ({
  id: 'presence-1',
  workspaceId: 'ws_1',
  scope: { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' },
  state: 'viewing_task',
  subjectId: 'task-1',
  metadata: {},
  actorId: 'user-1',
  actorType: 'human',
  clientKind: 'web',
  clientInstanceId: 'web-client-1',
  updatedAt: '2026-05-31T12:00:00.000Z',
  expiresAt: '2026-05-31T12:01:00.000Z',
  ...overrides
})

const session = (
  input: {
    readonly subscribeInputs?: unknown[]
    readonly ackInputs?: unknown[]
    readonly events?: LiveEvent[]
    readonly presenceInputs?: unknown[]
    readonly presenceMessages?: LivePresenceMessage[]
    readonly disposed?: string[]
  } = {}
): KitmanLiveSession => ({
  subscribe: async subscribeInput => {
    input.subscribeInputs?.push(subscribeInput)

    return {
      subscriptionId: 'sub-1',
      events: input.events ?? [],
      dispose: async () => {
        input.disposed?.push('sub-1')
      }
    }
  },
  replay: async () => [],
  ack: async ackInput => {
    input.ackInputs?.push(ackInput)
  },
  publishPresence: async presenceInput => {
    input.presenceInputs?.push(presenceInput)

    return presenceEntry({
      scope: presenceInput.scope,
      state: presenceInput.state,
      ...(presenceInput.subjectId === undefined ? undefined : { subjectId: presenceInput.subjectId }),
      metadata: presenceInput.metadata ?? {}
    })
  },
  subscribePresence: async (_presenceInput, sink) => {
    const entry = presenceEntry()
    void sink

    return {
      subscriptionId: 'presence-sub-1',
      entries: [entry],
      dispose: async () => {
        input.disposed?.push('presence-sub-1')
      }
    }
  },
  clearPresence: async () => {
    input.disposed?.push('presence-clear')
  }
})

describe('kitman live runtime', () => {
  test('derives the browser WebSocket endpoint from API base URL', () => {
    expect(liveWebSocketUrl('http://localhost:3000')).toBe('ws://localhost:3000/v1/live')
    expect(liveWebSocketUrl('https://api.kitman.test/base')).toBe('wss://api.kitman.test/v1/live')
  })

  test('does not create a root or token until connect is called', () => {
    const urls: string[] = []

    const runtime = createKitmanLiveRuntime({
      createClient: createClientWithDelayedDisconnect,
      apiBaseUrl: 'http://localhost:3000',
      fetchToken: async () => liveToken(),
      createRoot: rootFactory({ urls })
    })

    expect(runtime.state.value).toBe('disconnected')
    expect(urls).toEqual([])
  })

  test('fetches a scoped live token and authenticates the web live client', async () => {
    const tokenRequests: unknown[] = []
    const authenticateInputs: unknown[] = []

    const runtime = createKitmanLiveRuntime({
      createClient: createClientWithDelayedDisconnect,
      apiBaseUrl: 'http://localhost:3000',
      fetchToken: async input => {
        tokenRequests.push(input)

        return liveToken()
      },
      createRoot: rootFactory({ sessions: [session()], authenticateInputs })
    })

    await runtime.connect({ workspaceId: 'ws_1', clientInstanceId: 'web-client-1' })

    expect(tokenRequests).toEqual([{ workspaceId: 'ws_1', clientInstanceId: 'web-client-1' }])
    expect(authenticateInputs).toEqual([
      {
        token: 'kitman_live_token',
        workspaceId: 'ws_1',
        clientKind: 'web',
        clientInstanceId: 'web-client-1'
      }
    ])
    expect(runtime.state.value).toBe('caught_up')
    expect(runtime.isConnected.value).toBe(true)
  })

  test('keeps repeated and concurrent same-workspace connect calls on one connection', async () => {
    let tokenCalls = 0
    let authenticateCalls = 0
    let releaseToken!: () => void

    const tokenGate = new Promise<void>(resolve => {
      releaseToken = resolve
    })

    const runtime = createKitmanLiveRuntime({
      createClient: createClientWithDelayedDisconnect,
      apiBaseUrl: 'http://localhost:3000',
      fetchToken: async () => {
        tokenCalls += 1
        await tokenGate

        return liveToken()
      },
      createRoot: () => ({
        authenticate: async () => {
          authenticateCalls += 1

          return session()
        }
      })
    })

    const first = runtime.connect({ workspaceId: 'ws_1' })
    const concurrent = runtime.connect({ workspaceId: 'ws_1' })
    releaseToken()
    await Promise.all([first, concurrent])
    await runtime.connect({ workspaceId: 'ws_1' })

    expect(tokenCalls).toBe(1)
    expect(authenticateCalls).toBe(1)
    expect(runtime.isTransportReady.value).toBe(true)
  })

  test('allows framed subscription before truthful caught-up and forwards exact acknowledgements', async () => {
    const delivered: LiveEvent[] = []
    const acknowledgements: unknown[] = []

    const runtime = createKitmanLiveRuntime({
      createClient: createClientWithDelayedDisconnect,
      apiBaseUrl: 'http://localhost:3000',
      fetchToken: async () => liveToken(),
      createRoot: url => ({
        authenticate: async () =>
          createWebSession({
            subscribeWeb: async (_input, sink) => {
              await sink.deliverFrame({
                kind: 'replay_complete',
                subscriptionId: 'framed-sub',
                sequence: 1,
                scannedThrough: 'opaque-1'
              })
              await sink.deliverFrame({
                kind: 'live_watermark',
                subscriptionId: 'framed-sub',
                sequence: 2,
                scannedThrough: 'opaque-1'
              })

              return {
                subscriptionId: 'framed-sub',
                frames: [],
                status: async () => ({ state: 'active' as const }),
                dispose: async () => undefined
              }
            },
            ackWeb: async input => {
              acknowledgements.push(input)

              return { ...input, acknowledged: true, acknowledgedAt: '2026-01-01T00:00:00.000Z' }
            },
            replayWeb: async () => ({ events: [], scannedThrough: 'opaque-1', hasMore: false })
          }),
        [Symbol.dispose]: () => {
          void url
        }
      })
    })

    await runtime.connect({ workspaceId: 'ws_1' })
    expect(runtime.isTransportReady.value).toBe(true)
    expect(runtime.isConnected.value).toBe(false)
    await runtime.subscribe(
      { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
      {
        deliver: async event => {
          delivered.push(event)
        },
        deliverBatch: async events => {
          delivered.push(...events)
        },
        ping: async () => undefined
      }
    )
    expect(delivered).toEqual([])
    expect(acknowledgements).toEqual([
      {
        scope: { kind: 'workspace', workspaceId: 'ws_1' },
        subscriptionId: 'framed-sub',
        cursor: 'opaque-1',
        frameSequence: 1
      },
      {
        scope: { kind: 'workspace', workspaceId: 'ws_1' },
        subscriptionId: 'framed-sub',
        cursor: 'opaque-1',
        frameSequence: 2
      }
    ])
    expect(runtime.isConnected.value).toBe(true)
  })

  test('withdraws a failed framed subscription intent so the surface can attach it once after reconnect', async () => {
    vi.useFakeTimers()
    let rootCalls = 0

    const runtime = createKitmanLiveRuntime({
      createClient: createClientWithDelayedDisconnect,
      apiBaseUrl: 'http://localhost:3000',
      fetchToken: async () => {
        return liveToken({ clientInstanceId: 'web-client-1' })
      },
      createRoot: () => ({
        authenticate: async () =>
          createWebSession({
            subscribeWeb: async (_input, sink) => {
              rootCalls += 1

              if (rootCalls === 1) throw new Error('protocol failure')
              await sink.deliverFrame({
                kind: 'replay_complete',
                subscriptionId: 'retry-sub',
                sequence: 1,
                scannedThrough: 'opaque-retry'
              })
              await sink.deliverFrame({
                kind: 'live_watermark',
                subscriptionId: 'retry-sub',
                sequence: 2,
                scannedThrough: 'opaque-retry'
              })

              return {
                subscriptionId: 'retry-sub',
                frames: [],
                status: async () => ({ state: 'active' as const }),
                dispose: async () => undefined
              }
            },
            ackWeb: async input => ({
              ...input,
              acknowledged: true,
              acknowledgedAt: '2026-01-01T00:00:00.000Z'
            }),
            replayWeb: async () => ({ events: [], scannedThrough: 'opaque-retry', hasMore: false })
          })
      })
    })

    await runtime.connect({ workspaceId: 'ws_1' })
    await expect(
      runtime.subscribe(
        { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
        { deliver: async () => undefined, deliverBatch: async () => undefined, ping: async () => undefined }
      )
    ).rejects.toThrow('protocol failure')
    await vi.advanceTimersByTimeAsync(1_000)
    await Promise.resolve()
    expect(rootCalls).toBe(1)
    expect(runtime.isTransportReady.value).toBe(true)
    await runtime.subscribe(
      { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
      { deliver: async () => undefined, deliverBatch: async () => undefined, ping: async () => undefined }
    )
    expect(rootCalls).toBe(2)
    expect(runtime.isConnected.value).toBe(true)
    vi.useRealTimers()
  })

  test('does not expose transport readiness while reconnect is restoring subscription intents', async () => {
    vi.useFakeTimers()
    let releaseRestoredSubscription: (() => void) | undefined

    const restoredSubscriptionStarted = new Promise<void>(resolve => {
      releaseRestoredSubscription = resolve
    })

    let subscribeCalls = 0

    const webSession = () =>
      createWebSession({
        subscribeWeb: async (_input, sink) => {
          subscribeCalls += 1

          if (subscribeCalls === 2)
            await new Promise<void>(resolve => {
              const releaseStarted = releaseRestoredSubscription
              releaseRestoredSubscription = () => {
                releaseStarted?.()
                resolve()
              }

              releaseStarted?.()
            })
          await sink.deliverFrame({
            kind: 'replay_complete',
            subscriptionId: `sub-${subscribeCalls}`,
            sequence: 1,
            scannedThrough: `opaque-${subscribeCalls}`
          })
          await sink.deliverFrame({
            kind: 'live_watermark',
            subscriptionId: `sub-${subscribeCalls}`,
            sequence: 2,
            scannedThrough: `opaque-${subscribeCalls}`
          })

          return {
            subscriptionId: `sub-${subscribeCalls}`,
            frames: [],
            status: async () => ({ state: 'active' as const }),
            dispose: async () => undefined
          }
        },
        ackWeb: async input => ({
          ...input,
          acknowledged: true,
          acknowledgedAt: '2026-01-01T00:00:00.000Z'
        })
      })

    const sessions = [webSession(), webSession()]

    const runtime = createKitmanLiveRuntime({
      createClient: createClientWithDelayedDisconnect,
      apiBaseUrl: 'http://localhost:3000',
      fetchToken: async () => liveToken({ expiresAt: new Date(Date.now() + 6_000).toISOString() }),
      createRoot: () => ({
        authenticate: async () => {
          const nextSession = sessions.shift()

          if (nextSession === undefined) throw new Error('Expected a reconnect web session')

          return nextSession
        }
      })
    })

    await runtime.connect({ workspaceId: 'ws_1' })
    await runtime.subscribe(
      { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
      { deliver: async () => undefined, deliverBatch: async () => undefined, ping: async () => undefined }
    )

    await vi.advanceTimersByTimeAsync(1_000)
    await restoredSubscriptionStarted
    expect(runtime.isTransportReady.value).toBe(false)
    releaseRestoredSubscription?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(runtime.isTransportReady.value).toBe(true)
    expect(subscribeCalls).toBe(2)
    vi.useRealTimers()
  })

  test('resumes a surface replacement from its acknowledged cursor after reconnect cleanup', async () => {
    const subscribeInputs: LiveWebSubscribeInput[] = []
    let subscribeCalls = 0

    const webSession = () =>
      createWebSession({
        subscribeWeb: async (input, sink) => {
          subscribeCalls += 1
          subscribeInputs.push(input)
          const subscriptionId = `sub-${subscribeCalls}`
          await sink.deliverFrame({
            kind: 'replay_complete',
            subscriptionId,
            sequence: 1,
            scannedThrough: 'opaque-resume'
          })
          await sink.deliverFrame({
            kind: 'live_watermark',
            subscriptionId,
            sequence: 2,
            scannedThrough: 'opaque-resume'
          })

          return {
            subscriptionId,
            frames: [],
            status: async () => ({ state: 'active' as const }),
            dispose: async () => undefined
          }
        },
        ackWeb: async input => ({
          ...input,
          acknowledged: true,
          acknowledgedAt: '2026-01-01T00:00:00.000Z'
        })
      })

    const sessions = [webSession(), webSession()]

    const runtime = createKitmanLiveRuntime({
      createClient: createClientWithDelayedDisconnect,
      apiBaseUrl: 'http://localhost:3000',
      fetchToken: async () => liveToken(),
      createRoot: () => ({
        authenticate: async () => {
          const nextSession = sessions.shift()

          if (nextSession === undefined) throw new Error('Expected a reconnect web session')

          return nextSession
        }
      })
    })

    await runtime.connect({ workspaceId: 'ws_1' })

    const managed = await runtime.subscribe(
      { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
      { deliver: async () => undefined, deliverBatch: async () => undefined, ping: async () => undefined }
    )

    const reconnect = runtime.connect({ workspaceId: 'ws_1' })
    await managed.close()
    await reconnect
    const resets: string[] = []
    await runtime.subscribe(
      { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
      {
        deliver: async () => undefined,
        deliverBatch: async () => undefined,
        ping: async () => undefined,
        reset: async () => void resets.push('reset')
      }
    )

    expect(subscribeInputs).toHaveLength(2)
    expect(subscribeInputs[1]).toMatchObject({ afterCursor: 'opaque-resume' })
    expect(resets).toEqual([])
  })

  test('withdraws a cached resume cursor after the server reports it expired', async () => {
    vi.useFakeTimers()
    const subscribeInputs: LiveWebSubscribeInput[] = []
    let subscribeCalls = 0

    const webSession = () =>
      createWebSession({
        subscribeWeb: async (input, sink) => {
          subscribeCalls += 1
          subscribeInputs.push(input)

          if (subscribeCalls === 2) throw new Error('CURSOR_EXPIRED')
          const subscriptionId = `sub-${subscribeCalls}`
          await sink.deliverFrame({
            kind: 'replay_complete',
            subscriptionId,
            sequence: 1,
            scannedThrough: 'opaque-old'
          })
          await sink.deliverFrame({
            kind: 'live_watermark',
            subscriptionId,
            sequence: 2,
            scannedThrough: 'opaque-old'
          })

          return {
            subscriptionId,
            frames: [],
            status: async () => ({ state: 'active' as const }),
            dispose: async () => undefined
          }
        },
        ackWeb: async input => ({
          ...input,
          acknowledged: true,
          acknowledgedAt: '2026-01-01T00:00:00.000Z'
        })
      })

    const sessions = [webSession(), webSession(), webSession()]

    const runtime = createKitmanLiveRuntime({
      createClient: createClientWithDelayedDisconnect,
      apiBaseUrl: 'http://localhost:3000',
      fetchToken: async () => liveToken(),
      createRoot: () => ({
        authenticate: async () => {
          const nextSession = sessions.shift()

          if (nextSession === undefined) throw new Error('Expected a reconnect web session')

          return nextSession
        }
      })
    })

    await runtime.connect({ workspaceId: 'ws_1' })

    const first = await runtime.subscribe(
      { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
      { deliver: async () => undefined, deliverBatch: async () => undefined, ping: async () => undefined }
    )

    const reconnect = runtime.connect({ workspaceId: 'ws_1' })
    await first.close()
    await reconnect
    await expect(
      runtime.subscribe(
        { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
        { deliver: async () => undefined, deliverBatch: async () => undefined, ping: async () => undefined }
      )
    ).rejects.toThrow('CURSOR_EXPIRED')
    await vi.advanceTimersByTimeAsync(1_000)
    const resets: string[] = []
    await runtime.subscribe(
      { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
      {
        deliver: async () => undefined,
        deliverBatch: async () => undefined,
        ping: async () => undefined,
        reset: async () => void resets.push('reset')
      }
    )

    expect(subscribeInputs[1]).toMatchObject({ afterCursor: 'opaque-old' })
    expect(subscribeInputs[2]).toEqual({ scope: { kind: 'workspace', workspaceId: 'ws_1' } })
    expect(resets).toEqual(['reset'])
    vi.useRealTimers()
  })

  test('requires a completed snapshot boundary before recovering an expired cursor', async () => {
    vi.useFakeTimers()
    const subscribeInputs: LiveWebSubscribeInput[] = []
    let attempt = 0

    const runtime = createKitmanLiveRuntime({
      createClient: createClientWithDelayedDisconnect,
      apiBaseUrl: 'http://localhost:3000',
      fetchToken: async () => liveToken(),
      onSnapshotRequired: async (scope, intentId) => ({ scope, intentId, cursor: 'snapshot-cursor', installed: true }),
      createRoot: () => ({
        authenticate: async () =>
          createWebSession({
            subscribeWeb: async (input, sink) => {
              subscribeInputs.push(input)
              attempt += 1

              if (attempt === 1) throw new Error('CURSOR_EXPIRED')
              await sink.deliverFrame({
                kind: 'replay_complete',
                subscriptionId: 'snapshot-sub',
                sequence: 1,
                scannedThrough: 'snapshot-cursor'
              })
              await sink.deliverFrame({
                kind: 'live_watermark',
                subscriptionId: 'snapshot-sub',
                sequence: 2,
                scannedThrough: 'snapshot-cursor'
              })

              return {
                subscriptionId: 'snapshot-sub',
                frames: [],
                status: async () => ({ state: 'active' as const }),
                dispose: async () => undefined
              }
            },
            ackWeb: async input => ({
              ...input,
              acknowledged: true,
              acknowledgedAt: '2026-01-01T00:00:00.000Z'
            }),
            replayWeb: async () => ({ events: [], scannedThrough: 'snapshot-cursor', hasMore: false })
          })
      })
    })

    await runtime.connect({ workspaceId: 'ws_1' })
    await expect(
      runtime.subscribe(
        { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
        { deliver: async () => undefined, deliverBatch: async () => undefined, ping: async () => undefined }
      )
    ).rejects.toThrow('CURSOR_EXPIRED')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(subscribeInputs).toHaveLength(1)
    await runtime.subscribe(
      { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
      { deliver: async () => undefined, deliverBatch: async () => undefined, ping: async () => undefined }
    )
    expect(subscribeInputs[1]).toMatchObject({ afterCursor: 'snapshot-cursor' })
    expect(runtime.isConnected.value).toBe(true)
    vi.useRealTimers()
  })

  test('applies an expired-cursor snapshot only to its matching team intent', async () => {
    vi.useFakeTimers()
    const inputs: LiveWebSubscribeInput[] = []
    let calls = 0
    const workspaceScope = { kind: 'workspace', workspaceId: 'ws_1' } as const
    const teamScope = { kind: 'team', workspaceId: 'ws_1', teamId: 'team-1' } as const

    const runtime = createKitmanLiveRuntime({
      createClient: createClientWithDelayedDisconnect,
      apiBaseUrl: 'http://localhost:3000',
      fetchToken: async () => liveToken(),
      onSnapshotRequired: async (scope, intentId) => ({
        scope,
        intentId,
        cursor: 'snapshot-team',
        installed: true
      }),
      createRoot: () => ({
        authenticate: async () =>
          createWebSession({
            subscribeWeb: async (input, sink) => {
              inputs.push(input)
              calls += 1

              if (calls === 2) throw new Error('CURSOR_EXPIRED')
              const subscriptionId = calls === 1 ? 'workspace-1' : calls === 3 ? 'workspace-2' : 'team-2'
              const cursor = subscriptionId.startsWith('workspace') ? 'workspace-cursor' : 'snapshot-team'
              await sink.deliverFrame({ kind: 'replay_complete', subscriptionId, sequence: 1, scannedThrough: cursor })
              await sink.deliverFrame({ kind: 'live_watermark', subscriptionId, sequence: 2, scannedThrough: cursor })

              return {
                subscriptionId,
                frames: [],
                status: async () => ({ state: 'active' as const }),
                dispose: async () => undefined
              }
            },
            ackWeb: async input => ({ ...input, acknowledged: true, acknowledgedAt: '2026-01-01T00:00:00.000Z' })
          })
      })
    })

    await runtime.connect({ workspaceId: 'ws_1' })
    await runtime.subscribe(
      { scope: workspaceScope },
      { deliver: async () => undefined, deliverBatch: async () => undefined, ping: async () => undefined }
    )
    await expect(
      runtime.subscribe(
        { scope: teamScope },
        { deliver: async () => undefined, deliverBatch: async () => undefined, ping: async () => undefined }
      )
    ).rejects.toThrow('CURSOR_EXPIRED')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(inputs[2]).toMatchObject({ scope: workspaceScope, afterCursor: 'workspace-cursor' })
    await runtime.subscribe(
      { scope: teamScope },
      { deliver: async () => undefined, deliverBatch: async () => undefined, ping: async () => undefined }
    )
    expect(inputs[3]).toMatchObject({ scope: teamScope, afterCursor: 'snapshot-team' })
    vi.useRealTimers()
  })

  test('rejects a token whose workspace does not match the requested scope', async () => {
    const runtime = createKitmanLiveRuntime({
      createClient: createClientWithDelayedDisconnect,
      apiBaseUrl: 'http://localhost:3000',
      fetchToken: async () => liveToken({ workspaceId: 'other-workspace' }),
      createRoot: rootFactory({ sessions: [session()] })
    })

    await expect(runtime.connect({ workspaceId: 'ws_1' })).rejects.toThrow('workspace mismatch')
    expect(runtime.state.value).toBe('degraded')
  })

  test('disconnect disposes the active RPC root', async () => {
    const disposed: string[] = []

    const runtime = createKitmanLiveRuntime({
      createClient: createClientWithDelayedDisconnect,
      apiBaseUrl: 'http://localhost:3000',
      fetchToken: async () => liveToken(),
      createRoot: rootFactory({ sessions: [session()], disposed })
    })

    await runtime.connect({ workspaceId: 'ws_1' })
    await runtime.disconnect()

    expect(disposed).toEqual(['ws://localhost:3000/v1/live'])
    expect(runtime.state.value).toBe('disconnected')
  })

  test('publishes and subscribes to browser presence through the active client', async () => {
    const presenceInputs: unknown[] = []
    const presenceMessages: LivePresenceMessage[] = []
    const disposed: string[] = []

    const runtime = createKitmanLiveRuntime({
      createClient: createClientWithDelayedDisconnect,
      apiBaseUrl: 'http://localhost:3000',
      fetchToken: async () => liveToken(),
      createRoot: rootFactory({ sessions: [session({ presenceInputs, presenceMessages, disposed })] })
    })

    await runtime.connect({ workspaceId: 'ws_1' })

    const subscription = await runtime.subscribePresence(
      {
        scope: { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' }
      },
      {
        deliverPresence: async message => {
          presenceMessages.push(message)
        }
      }
    )

    const entry = await runtime.publishPresence({
      scope: { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' },
      state: 'editing',
      subjectId: 'task-1',
      metadata: { field: 'status' }
    })

    await subscription.close()

    expect(subscription.subscriptionId).toBe('presence-sub-1')
    expect(subscription.entries.map(item => item.id)).toEqual(['presence-1'])
    expect(entry).toMatchObject({ state: 'editing', metadata: { field: 'status' } })
    expect(presenceInputs).toHaveLength(1)
    expect(presenceMessages.map(message => message.type)).toEqual(['upsert'])
    expect(disposed).toEqual(['presence-sub-1'])
  })

  test('subscribes to live events and acknowledges delivered events through the active client', async () => {
    const subscribeInputs: unknown[] = []
    const ackInputs: unknown[] = []
    const delivered: LiveEvent[] = []
    const disposed: string[] = []

    const event: LiveEvent = {
      id: 'event-1',
      specversion: '1.0',
      type: LiveEventTypes.TaskStatusChanged,
      source: '/tasks/task-1',
      time: '2026-05-31T12:00:00.000Z',
      datacontenttype: 'application/json',
      workspaceid: 'ws_1',
      teamid: 'team-1',
      taskid: 'task-1',
      data: { taskId: 'task-1', to: 'blocked' }
    }

    const runtime = createKitmanLiveRuntime({
      createClient: createClientWithDelayedDisconnect,
      apiBaseUrl: 'http://localhost:3000',
      fetchToken: async () => liveToken(),
      createRoot: rootFactory({ sessions: [session({ subscribeInputs, ackInputs, events: [event], disposed })] })
    })

    const scope = { kind: 'team' as const, workspaceId: 'ws_1', teamId: 'team-1' }

    await runtime.connect({ workspaceId: 'ws_1' })

    const subscription = await runtime.subscribe(
      { scope },
      {
        deliver: async message => {
          delivered.push(message)
        },
        deliverBatch: async messages => {
          delivered.push(...messages)
        },
        ping: async () => undefined
      }
    )

    await runtime.ack({ scope, subscriptionId: subscription.subscriptionId, eventId: event.id })
    await subscription.close()

    expect(subscribeInputs).toEqual([{ scope }])
    expect(delivered).toEqual([event])
    expect(ackInputs).toEqual([{ scope, subscriptionId: 'sub-1', eventId: 'event-1' }])
    expect(disposed).toEqual(['sub-1'])
  })

  test('records degraded state when authentication fails', async () => {
    const disposed: string[] = []

    const runtime = createKitmanLiveRuntime({
      createClient: createClientWithDelayedDisconnect,
      apiBaseUrl: 'http://localhost:3000',
      fetchToken: async () => liveToken(),
      createRoot: rootFactory({ failAuthenticate: true, disposed })
    })

    await expect(runtime.connect({ workspaceId: 'ws_1' })).rejects.toThrow('cannot connect')

    expect(disposed).toEqual(['ws://localhost:3000/v1/live'])
    expect(runtime.state.value).toBe('degraded')
    expect(runtime.errorMessage.value).toBe('cannot connect')
  })

  test('ignores stale token responses after disconnect', async () => {
    const urls: string[] = []
    let resolveToken: ((token: LiveTokenCreateResult) => void) | undefined

    const runtime = createKitmanLiveRuntime({
      createClient: createClientWithDelayedDisconnect,
      apiBaseUrl: 'http://localhost:3000',
      fetchToken: async () =>
        await new Promise<LiveTokenCreateResult>(resolve => {
          resolveToken = resolve
        }),
      createRoot: rootFactory({ sessions: [session()], urls })
    })

    const connection = runtime.connect({ workspaceId: 'ws_1' })
    await runtime.disconnect()
    resolveToken?.(liveToken())
    await connection

    expect(urls).toEqual([])
    expect(runtime.state.value).toBe('disconnected')
    expect(runtime.isConnected.value).toBe(false)
  })

  test('ignores reconnects superseded while closing the previous connection', async () => {
    const tokenRequests: KitmanLiveTokenRequest[] = []
    let finishClose: (() => void) | undefined

    const runtime = createKitmanLiveRuntime({
      createClient: createClientWithDelayedDisconnect,
      apiBaseUrl: 'http://localhost:3000',
      fetchToken: async input => {
        tokenRequests.push(input)

        return liveToken({ workspaceId: input.workspaceId })
      },
      createRoot: rootFactory({ sessions: [session(), session()] })
    })

    await runtime.connect({ workspaceId: 'ws_1' })
    disconnectDelays.push(
      new Promise<void>(resolve => {
        finishClose = resolve
      })
    )

    const reconnect = runtime.connect({ workspaceId: 'ws_2' })
    await runtime.disconnect()
    finishClose?.()
    await reconnect

    expect(tokenRequests).toEqual([{ workspaceId: 'ws_1' }])
    expect(runtime.state.value).toBe('disconnected')
    expect(runtime.isConnected.value).toBe(false)
  })

  test('multiplexes concurrent and repeated same-scope subscriptions onto one server subscription', async () => {
    const subscribeInputs: unknown[] = []
    const disposed: string[] = []
    const deliveredA: LiveEvent[] = []
    const deliveredB: LiveEvent[] = []
    let activeSink: { deliver: (event: LiveEvent) => Promise<void> } | undefined

    const event: LiveEvent = {
      id: 'event-shared-1',
      specversion: '1.0',
      type: LiveEventTypes.RunnerStatusChanged,
      source: '/runners/runner-1',
      time: '2026-05-31T12:00:00.000Z',
      datacontenttype: 'application/json',
      workspaceid: 'ws_1',
      data: { runnerId: 'runner-1' }
    }

    const sharedSession: KitmanLiveSession = {
      ...session({ disposed }),
      subscribe: async (subscribeInput, sink) => {
        subscribeInputs.push(subscribeInput)
        activeSink = sink

        return {
          subscriptionId: 'sub-shared',
          events: [],
          dispose: async () => {
            disposed.push('sub-shared')
          }
        }
      }
    }

    const runtime = createKitmanLiveRuntime({
      createClient: createClientWithDelayedDisconnect,
      apiBaseUrl: 'http://localhost:3000',
      fetchToken: async () => liveToken(),
      createRoot: rootFactory({ sessions: [sharedSession] })
    })

    const scope = { kind: 'workspace' as const, workspaceId: 'ws_1' }
    await runtime.connect({ workspaceId: 'ws_1' })

    const [first, second] = await Promise.all([
      runtime.subscribe(
        { scope },
        {
          deliver: async item => void deliveredA.push(item),
          deliverBatch: async items => void deliveredA.push(...items),
          ping: async () => undefined
        }
      ),
      runtime.subscribe(
        { scope },
        {
          deliver: async item => void deliveredB.push(item),
          deliverBatch: async items => void deliveredB.push(...items),
          ping: async () => undefined
        }
      )
    ])

    expect(subscribeInputs).toHaveLength(1)

    await activeSink?.deliver(event)
    expect(deliveredA).toEqual([event])
    expect(deliveredB).toEqual([event])

    await first.close()
    expect(disposed).toEqual([])

    const secondEvent: LiveEvent = { ...event, id: 'event-shared-2' }
    await activeSink?.deliver(secondEvent)
    expect(deliveredA).toEqual([event])
    expect(deliveredB).toEqual([event, secondEvent])

    await second.close()
    expect(disposed).toEqual(['sub-shared'])
  })

  test('stops retrying on terminal 401 and 403 authentication errors', async () => {
    vi.useFakeTimers()

    for (const statusCode of [401, 403] as const) {
      let tokenCalls = 0

      const runtime = createKitmanLiveRuntime({
        createClient: createClientWithDelayedDisconnect,
        apiBaseUrl: 'http://localhost:3000',
        fetchToken: async () => {
          tokenCalls += 1
          throw Object.assign(new Error(`HTTP ${statusCode}`), { statusCode })
        },
        createRoot: rootFactory({ sessions: [session()] })
      })

      await expect(runtime.connect({ workspaceId: 'ws_1' })).rejects.toThrow(`HTTP ${statusCode}`)
      expect(runtime.state.value).toBe('degraded')

      await vi.advanceTimersByTimeAsync(60_000)
      expect(tokenCalls).toBe(1)
      await runtime.disconnect()
    }

    vi.useRealTimers()
  })

  test('applies jitter to retry backoff delays', async () => {
    vi.useFakeTimers()

    const createFailingRuntime = (randomValue: number) => {
      let attempts = 0

      const runtime = createKitmanLiveRuntime({
        createClient: createClientWithDelayedDisconnect,
        apiBaseUrl: 'http://localhost:3000',
        random: () => randomValue,
        fetchToken: async () => {
          attempts += 1
          throw new Error('temporary outage')
        },
        createRoot: rootFactory({ sessions: [session()] })
      })

      return { runtime, attempts: () => attempts }
    }

    const low = createFailingRuntime(0)
    const high = createFailingRuntime(1)

    await expect(low.runtime.connect({ workspaceId: 'ws_1' })).rejects.toThrow('temporary outage')
    await expect(high.runtime.connect({ workspaceId: 'ws_1' })).rejects.toThrow('temporary outage')

    // At 150ms, random=0 (125ms) has retried while random=1 (250ms) has not yet retried.
    await vi.advanceTimersByTimeAsync(150)
    expect(low.attempts()).toBe(2)
    expect(high.attempts()).toBe(1)

    await vi.advanceTimersByTimeAsync(150)
    expect(high.attempts()).toBe(2)

    await low.runtime.disconnect()
    await high.runtime.disconnect()
    vi.useRealTimers()
  })

  test('waits longer each time a subscription fails right after the connection opens, until one has held', async () => {
    vi.useFakeTimers()
    const openedAt: number[] = []
    let refused = true
    let drop = () => {}

    const runtime = createKitmanLiveRuntime({
      apiBaseUrl: 'http://localhost:3000',
      random: () => 1,
      fetchToken: async ({ workspaceId }) =>
        liveToken({ workspaceId, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }),
      createRoot: () => ({
        authenticate: async () => {
          openedAt.push(Date.now())

          return {
            ...createWebSession({
              subscribeWeb: async () => {
                if (refused) throw new Error('refused')

                return {
                  subscriptionId: 'sub',
                  frames: [{ kind: 'replay_complete', subscriptionId: 'sub', sequence: 1, scannedThrough: 'opaque' }],
                  status: async () => ({ state: 'active' }),
                  dispose: async () => undefined
                }
              }
            }),
            onBroken: listener => (drop = () => listener(new Error('Live connection dropped')))
          }
        }
      })
    })

    const waits = () => openedAt.slice(1).map((at, index) => at - (openedAt[index] ?? 0))

    // A page subscribes each time the connection is ready.
    const stop = watch(
      runtime.isTransportReady,
      ready => {
        if (ready)
          void runtime
            .subscribe(
              { scope: { kind: 'workspace', workspaceId: runtime.workspaceId.value } },
              { deliver: async () => undefined, deliverBatch: async () => undefined, ping: async () => undefined }
            )
            .catch(() => undefined)
      },
      { flush: 'sync' }
    )

    await runtime.connect({ workspaceId: 'ws_1' })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(waits()).toEqual([250, 500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000])

    refused = false
    await vi.advanceTimersByTimeAsync(60_000)
    expect(runtime.isTransportReady.value).toBe(true)

    openedAt.length = 0
    refused = true
    drop()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(waits()).toEqual([250, 500])

    // Another Workspace starts over: what failed was the one it left.
    openedAt.length = 0
    await runtime.connect({ workspaceId: 'ws_2' })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(waits()).toEqual([250, 500])

    stop()
    await runtime.disconnect()
    vi.useRealTimers()
  })

  test('defers retries while document is hidden and resumes on visibilitychange', async () => {
    vi.useFakeTimers()
    let hidden = true
    const listeners = new Set<() => void>()

    vi.stubGlobal('document', {
      get hidden() {
        return hidden
      },
      addEventListener: (event: string, listener: () => void) => {
        if (event === 'visibilitychange') listeners.add(listener)
      },
      removeEventListener: (event: string, listener: () => void) => {
        if (event === 'visibilitychange') listeners.delete(listener)
      }
    })

    try {
      let tokenCalls = 0

      const runtime = createKitmanLiveRuntime({
        createClient: createClientWithDelayedDisconnect,
        apiBaseUrl: 'http://localhost:3000',
        random: () => 0,
        fetchToken: async () => {
          tokenCalls += 1

          if (tokenCalls === 1) throw new Error('offline')

          return liveToken()
        },
        createRoot: rootFactory({ sessions: [session()] })
      })

      await expect(runtime.connect({ workspaceId: 'ws_1' })).rejects.toThrow('offline')
      expect(listeners.size).toBe(1)

      await vi.advanceTimersByTimeAsync(60_000)
      expect(tokenCalls).toBe(1)

      hidden = false

      for (const listener of Array.from(listeners)) listener()
      expect(listeners.size).toBe(0)

      await vi.advanceTimersByTimeAsync(200)
      expect(tokenCalls).toBe(2)
      expect(runtime.isTransportReady.value).toBe(true)

      await runtime.disconnect()
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })
})

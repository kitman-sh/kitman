import * as Effect from 'effect/Effect'
import {
  LiveEventTypes,
  type LiveAuthenticateInput,
  type LiveEvent,
  type LivePing,
  type LivePresenceMessage,
  type LivePresencePublishInput,
  type LiveSubscribeInput,
  type LiveFrame,
  type LiveWebAckInput
} from '@kitman/core'
import { describe, expect, vi, it } from '@effect/vitest'
import {
  createKitmanLiveClient,
  type KitmanLiveRoot,
  type KitmanLiveSession,
  type KitmanLiveWebSession,
  type KitmanLiveWebRoot,
  type LiveEventSink
} from './index'

const event = (id: string, time = '2026-05-31T12:00:00.000Z'): LiveEvent => ({
  id,
  specversion: '1.0',
  type: LiveEventTypes.TaskStatusChanged,
  source: '/workspaces/ws_1/tasks/task-1',
  subject: 'task-1',
  time,
  datacontenttype: 'application/json',
  workspaceid: 'ws_1',
  teamid: 'team-1',
  taskid: 'task-1',
  data: { from: 'ready', to: 'in_progress' }
})

const auth: LiveAuthenticateInput = { token: 'token-1', workspaceId: 'ws_1', clientKind: 'tui' }

const taskSubscription: LiveSubscribeInput = {
  scope: { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' }
}

function createSink(delivered: LiveEvent[]): LiveEventSink {
  return {
    deliver: async item => {
      delivered.push(item)
    },
    deliverBatch: async items => {
      delivered.push(...items)
    },
    ping: async (_input: LivePing) => undefined
  }
}

const after = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

function createWebSession(
  input: Pick<KitmanLiveWebSession, 'subscribeWeb'> & Partial<Omit<KitmanLiveWebSession, 'subscribeWeb'>>
): KitmanLiveWebSession {
  return {
    ...input,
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

type WebSessionFixture = Pick<KitmanLiveWebSession, 'subscribeWeb'> &
  Partial<Pick<KitmanLiveWebSession, 'ackWeb' | 'replayWeb' | 'clearPresence'>>

interface WebRootFixtureInput<SessionType extends WebSessionFixture> {
  readonly authenticate: () => Promise<SessionType>
}

function adaptWebSession(source: WebSessionFixture): KitmanLiveWebSession {
  const session: KitmanLiveWebSession = {
    subscribeWeb: source.subscribeWeb.bind(source),
    ackWeb:
      source.ackWeb?.bind(source) ??
      (request => Promise.resolve({ ...request, acknowledged: true, acknowledgedAt: '2026-01-01T00:00:00.000Z' })),
    replayWeb:
      source.replayWeb?.bind(source) ??
      (() => Promise.resolve({ events: [], scannedThrough: 'opaque-default', hasMore: false }))
  }

  return source.clearPresence === undefined ? session : { ...session, clearPresence: source.clearPresence.bind(source) }
}

function createWebRoot<SessionType extends WebSessionFixture>(
  input: WebRootFixtureInput<SessionType>
): KitmanLiveWebRoot {
  return {
    authenticate: async () => adaptWebSession(await input.authenticate())
  }
}

function session(input: {
  readonly subscribeInputs: LiveSubscribeInput[]
  readonly disposed: string[]
  readonly ackInputs?: unknown[]
  readonly presenceInputs?: LivePresencePublishInput[]
  readonly presenceMessages?: LivePresenceMessage[]
  readonly clearPresenceCalls?: string[]
  readonly sinks?: LiveEventSink[]
  readonly events: readonly LiveEvent[]
}): KitmanLiveSession {
  return {
    subscribe: async (subscribeInput, sink) => {
      input.subscribeInputs.push(subscribeInput)
      input.sinks?.push(sink)
      const subscriptionId = `sub-${input.subscribeInputs.length}`

      const dispose = async () => {
        input.disposed.push(subscriptionId)
      }

      return {
        subscriptionId,
        events: input.events,
        dispose
      }
    },
    replay: async () => input.events,
    ack: async ackInput => {
      input.ackInputs?.push(ackInput)
    },
    publishPresence: async presenceInput => {
      input.presenceInputs?.push(presenceInput)

      return {
        id: 'presence-1',
        workspaceId: 'ws_1',
        scope: presenceInput.scope,
        state: presenceInput.state,
        ...(presenceInput.subjectId === undefined ? undefined : { subjectId: presenceInput.subjectId }),
        metadata: presenceInput.metadata ?? {},
        actorId: 'user-1',
        actorType: 'human',
        clientKind: auth.clientKind,
        ...(auth.clientInstanceId === undefined ? undefined : { clientInstanceId: auth.clientInstanceId }),
        updatedAt: '2026-05-31T12:00:00.000Z',
        expiresAt: '2026-05-31T12:01:00.000Z'
      }
    },
    subscribePresence: async (_presenceInput, sink) => {
      const entry = {
        id: 'presence-1',
        workspaceId: 'ws_1',
        scope: taskSubscription.scope,
        state: 'viewing_task' as const,
        subjectId: 'task-1',
        metadata: {},
        actorId: 'user-1',
        actorType: 'human' as const,
        clientKind: auth.clientKind,
        updatedAt: '2026-05-31T12:00:00.000Z',
        expiresAt: '2026-05-31T12:01:00.000Z'
      }

      void sink

      return {
        subscriptionId: 'presence-sub-1',
        entries: [entry],
        dispose: async () => {
          input.disposed.push('presence-sub-1')
        }
      }
    },
    clearPresence: async () => {
      input.clearPresenceCalls?.push('clearPresence')
    }
  }
}

describe('createKitmanLiveClient', () => {
  it.effect('authenticates, subscribes, delivers replayed events, acks, and disposes', () =>
    Effect.gen(function* () {
      const authenticateInputs: LiveAuthenticateInput[] = []
      const subscribeInputs: LiveSubscribeInput[] = []
      const disposed: string[] = []
      const delivered: LiveEvent[] = []

      const root: KitmanLiveRoot = {
        authenticate: async input => {
          authenticateInputs.push(input)

          return session({ subscribeInputs, disposed, events: [event('evt-1')] })
        }
      }

      const client = createKitmanLiveClient({ root, auth })

      yield* Effect.promise(() => client.connect())
      const subscription = yield* Effect.promise(() => client.subscribe(taskSubscription, createSink(delivered)))
      yield* Effect.promise(() =>
        client.ack({ scope: taskSubscription.scope, subscriptionId: subscription.subscriptionId, eventId: 'evt-1' })
      )
      yield* Effect.promise(() => subscription.close())

      expect(client.state).toBe('caught_up')
      expect(authenticateInputs).toEqual([auth])
      expect(subscribeInputs).toEqual([taskSubscription])
      expect(delivered.map(item => item.id)).toEqual(['evt-1'])
      expect(disposed).toEqual(['sub-1'])
    })
  )

  it.effect('single-flights concurrent first-use authentication', () =>
    Effect.gen(function* () {
      const subscribeInputs: LiveSubscribeInput[] = []
      const disposed: string[] = []
      const presenceInputs: LivePresencePublishInput[] = []
      let authenticateCount = 0
      let releaseAuthentication: (() => void) | undefined

      const authenticationGate = new Promise<void>(resolve => {
        releaseAuthentication = resolve
      })

      const root: KitmanLiveRoot = {
        authenticate: async () => {
          authenticateCount += 1
          await authenticationGate

          return session({ subscribeInputs, disposed, presenceInputs, events: [] })
        }
      }

      const client = createKitmanLiveClient({ root, auth })

      const subscriptionPromise = client.subscribe(taskSubscription, createSink([]))

      const presencePromise = client.publishPresence({
        scope: taskSubscription.scope,
        state: 'viewing_task'
      })

      yield* Effect.promise(() => Promise.resolve())

      expect(authenticateCount).toBe(1)
      releaseAuthentication?.()
      const [subscription, presence] = yield* Effect.promise(() => Promise.all([subscriptionPromise, presencePromise]))

      expect(subscription.subscriptionId).toBe('sub-1')
      expect(presence.state).toBe('viewing_task')
      expect(authenticateCount).toBe(1)
    })
  )

  it.effect('ends a connect still under way when disconnected, rather than wait for an unreachable API', () =>
    Effect.gen(function* () {
      let failAuthentication: ((error: Error) => void) | undefined

      const root: KitmanLiveRoot = {
        authenticate: () =>
          new Promise<KitmanLiveSession>((_resolve, reject) => {
            failAuthentication = reject
          }),
        [Symbol.dispose]: () => failAuthentication?.(new Error('Live root closed'))
      }

      const client = createKitmanLiveClient({ root, auth })
      const connecting = client.connect().catch(error => error)

      yield* Effect.promise(() => Promise.resolve())
      yield* Effect.promise(() => client.disconnect())

      expect(client.state).toBe('disconnected')
      expect(yield* Effect.promise(() => connecting)).toMatchObject({ message: 'Live root closed' })
    })
  )

  it.effect('reconnects active subscriptions from the last delivered event and disconnects cleanly', () =>
    Effect.gen(function* () {
      const subscribeInputs: LiveSubscribeInput[] = []
      const disposed: string[] = []
      const ackInputs: unknown[] = []
      const delivered: LiveEvent[] = []

      const sessions = [
        session({ subscribeInputs, disposed, ackInputs, events: [event('evt-1')] }),
        session({ subscribeInputs, disposed, ackInputs, events: [event('evt-2', '2026-05-31T12:01:00.000Z')] })
      ]

      const root: KitmanLiveRoot = {
        authenticate: async () => {
          const next = sessions.shift()

          if (next === undefined) throw new Error('unexpected reconnect')

          return next
        }
      }

      const client = createKitmanLiveClient({ root, auth })

      yield* Effect.promise(() => client.connect())
      const subscription = yield* Effect.promise(() => client.subscribe(taskSubscription, createSink(delivered)))
      yield* Effect.promise(() => client.reconnect())
      yield* Effect.promise(() =>
        client.ack({ scope: taskSubscription.scope, subscriptionId: subscription.subscriptionId, eventId: 'evt-2' })
      )
      yield* Effect.promise(() => client.disconnect())

      expect(client.state).toBe('disconnected')
      expect(subscribeInputs).toEqual([taskSubscription, { ...taskSubscription, fromEventId: 'evt-1' }])
      expect(delivered.map(item => item.id)).toEqual(['evt-1', 'evt-2'])
      expect(ackInputs).toEqual([{ scope: taskSubscription.scope, subscriptionId: 'sub-2', eventId: 'evt-2' }])
      expect(disposed).toEqual(['sub-1', 'sub-2'])
    })
  )

  it.effect('refreshes authentication before initial connect and reconnect', () =>
    Effect.gen(function* () {
      const subscribeInputs: LiveSubscribeInput[] = []
      const disposed: string[] = []
      const authenticateInputs: LiveAuthenticateInput[] = []

      const sessions = [
        session({ subscribeInputs, disposed, events: [] }),
        session({ subscribeInputs, disposed, events: [] })
      ]

      const root: KitmanLiveRoot = {
        authenticate: async input => {
          authenticateInputs.push(input)
          const next = sessions.shift()

          if (next === undefined) throw new Error('unexpected reconnect')

          return next
        }
      }

      let refreshCount = 0

      const client = createKitmanLiveClient({
        root,
        auth,
        refreshAuth: () => ({ ...auth, token: `refreshed-${++refreshCount}` })
      })

      yield* Effect.promise(() => client.connect())
      yield* Effect.promise(() => client.subscribe(taskSubscription, createSink([])))
      yield* Effect.promise(() => client.reconnect())

      expect(authenticateInputs.map(input => input.token)).toEqual(['refreshed-1', 'refreshed-2'])
    })
  )

  it.effect('publishes and subscribes to ephemeral presence through the live session', () =>
    Effect.gen(function* () {
      const subscribeInputs: LiveSubscribeInput[] = []
      const disposed: string[] = []
      const presenceInputs: LivePresencePublishInput[] = []
      const presenceMessages: LivePresenceMessage[] = []

      const root: KitmanLiveRoot = {
        authenticate: async () => session({ subscribeInputs, disposed, presenceInputs, presenceMessages, events: [] })
      }

      const client = createKitmanLiveClient({ root, auth })

      const published = yield* Effect.promise(() =>
        client.publishPresence({
          scope: taskSubscription.scope,
          state: 'viewing_task',
          subjectId: 'task-1',
          metadata: { mode: 'detail' }
        })
      )

      const subscription = yield* Effect.promise(() =>
        client.subscribePresence(
          { scope: taskSubscription.scope },
          {
            deliverPresence: async message => {
              presenceMessages.push(message)
            }
          }
        )
      )

      yield* Effect.promise(() => subscription.close())

      expect(published).toMatchObject({ id: 'presence-1', state: 'viewing_task', subjectId: 'task-1' })
      expect(presenceInputs).toEqual([
        { scope: taskSubscription.scope, state: 'viewing_task', subjectId: 'task-1', metadata: { mode: 'detail' } }
      ])
      expect(subscription.subscriptionId).toBe('presence-sub-1')
      expect(subscription.entries.map(entry => entry.id)).toEqual(['presence-1'])
      expect(presenceMessages.map(message => message.entry.id)).toEqual(['presence-1'])
      expect(disposed).toContain('presence-sub-1')
    })
  )

  it.effect('clears ephemeral presence on disconnect', () =>
    Effect.gen(function* () {
      const subscribeInputs: LiveSubscribeInput[] = []
      const disposed: string[] = []
      const clearPresenceCalls: string[] = []

      const root: KitmanLiveRoot = {
        authenticate: async () => session({ subscribeInputs, disposed, clearPresenceCalls, events: [] })
      }

      const client = createKitmanLiveClient({ root, auth })

      yield* Effect.promise(() => client.connect())
      yield* Effect.promise(() => client.disconnect())

      expect(clearPresenceCalls).toEqual(['clearPresence'])
      expect(client.state).toBe('disconnected')
    })
  )

  it.effect('disposes active presence subscriptions on disconnect', () =>
    Effect.gen(function* () {
      const subscribeInputs: LiveSubscribeInput[] = []
      const disposed: string[] = []
      const clearPresenceCalls: string[] = []

      const root: KitmanLiveRoot = {
        authenticate: async () => session({ subscribeInputs, disposed, clearPresenceCalls, events: [] })
      }

      const client = createKitmanLiveClient({ root, auth })

      yield* Effect.promise(() =>
        client.subscribePresence(
          { scope: taskSubscription.scope },
          {
            deliverPresence: async () => undefined
          }
        )
      )
      yield* Effect.promise(() => client.disconnect())

      expect(disposed).toEqual(['presence-sub-1'])
      expect(clearPresenceCalls).toEqual(['clearPresence'])
    })
  )

  it.effect('disconnects cleanly when a dead peer rejects remote cleanup', () =>
    Effect.gen(function* () {
      const root: KitmanLiveWebRoot = {
        authenticate: async () =>
          createWebSession({
            subscribeWeb: async () => ({
              subscriptionId: 'sub',
              frames: [],
              status: async () => ({ state: 'active' as const }),
              dispose: async () => {
                throw new Error('Peer closed WebSocket')
              }
            }),
            ackWeb: async () => ({
              subscriptionId: 'sub',
              cursor: 'opaque',
              frameSequence: 1,
              acknowledged: true,
              acknowledgedAt: '2026-01-01T00:00:00.000Z'
            }),
            clearPresence: async () => {
              throw new Error('Peer closed WebSocket')
            }
          })
      }

      const client = createKitmanLiveClient({ root, auth: { ...auth, clientKind: 'web' } })
      yield* Effect.promise(() => client.subscribe(taskSubscription, createSink([])))

      yield* Effect.promise(() => expect(client.disconnect()).resolves.toBeUndefined())
      expect(client.state).toBe('disconnected')
    })
  )

  it.effect('reattaches active presence subscriptions on reconnect', () =>
    Effect.gen(function* () {
      const subscribeInputs: LiveSubscribeInput[] = []
      const disposed: string[] = []
      const delivered: LivePresenceMessage[] = []

      const sessions = [
        session({ subscribeInputs, disposed, events: [] }),
        session({ subscribeInputs, disposed, events: [] })
      ]

      const root: KitmanLiveRoot = {
        authenticate: async () => {
          const next = sessions.shift()

          if (next === undefined) throw new Error('unexpected reconnect')

          return next
        }
      }

      const client = createKitmanLiveClient({ root, auth })

      yield* Effect.promise(() =>
        client.subscribePresence(
          { scope: taskSubscription.scope },
          {
            deliverPresence: async message => {
              delivered.push(message)
            }
          }
        )
      )
      yield* Effect.promise(() => client.reconnect())

      expect(disposed).toEqual(['presence-sub-1'])
      expect(delivered.map(message => message.entry.id)).toEqual(['presence-1', 'presence-1'])
    })
  )

  it.effect('reconnect uses the latest delivered event instead of a stale original cursor', () =>
    Effect.gen(function* () {
      const subscribeInputs: LiveSubscribeInput[] = []
      const disposed: string[] = []
      const delivered: LiveEvent[] = []
      const subscriptionWithCursor = { ...taskSubscription, fromEventId: 'evt-old' }

      const sessions = [
        session({ subscribeInputs, disposed, events: [event('evt-1')] }),
        session({ subscribeInputs, disposed, events: [] })
      ]

      const root: KitmanLiveRoot = {
        authenticate: async () => {
          const next = sessions.shift()

          if (next === undefined) throw new Error('unexpected reconnect')

          return next
        }
      }

      const client = createKitmanLiveClient({ root, auth })

      yield* Effect.promise(() => client.subscribe(subscriptionWithCursor, createSink(delivered)))
      yield* Effect.promise(() => client.reconnect())

      expect(subscribeInputs).toEqual([subscriptionWithCursor, { ...taskSubscription, fromEventId: 'evt-1' }])
    })
  )

  it.effect('reconnect uses the latest live-delivered event', () =>
    Effect.gen(function* () {
      const subscribeInputs: LiveSubscribeInput[] = []
      const disposed: string[] = []
      const delivered: LiveEvent[] = []
      const sinks: LiveEventSink[] = []

      const sessions = [
        session({ subscribeInputs, disposed, sinks, events: [] }),
        session({ subscribeInputs, disposed, events: [] })
      ]

      const root: KitmanLiveRoot = {
        authenticate: async () => {
          const next = sessions.shift()

          if (next === undefined) throw new Error('unexpected reconnect')

          return next
        }
      }

      const client = createKitmanLiveClient({ root, auth })

      yield* Effect.promise(() => client.subscribe(taskSubscription, createSink(delivered)))
      const sink = sinks[0]

      if (sink === undefined) throw new Error('expected live sink')
      yield* Effect.promise(() => sink.deliver(event('evt-live')))
      yield* Effect.promise(() => client.reconnect())

      expect(subscribeInputs).toEqual([taskSubscription, { ...taskSubscription, fromEventId: 'evt-live' }])
      expect(delivered.map(item => item.id)).toEqual(['evt-live'])
    })
  )

  it.effect('adapts a framed session to the legacy event sink and gates live state', () =>
    Effect.gen(function* () {
      const frames: LiveFrame[] = []
      const acks: LiveWebAckInput[] = []
      const delivered: LiveEvent[] = []

      const webRoot: KitmanLiveWebRoot = {
        authenticate: async () =>
          createWebSession({
            subscribeWeb: async (_input, sink) => {
              const subscription = {
                subscriptionId: 'web-sub-1',
                frames: [],
                status: async () => ({ state: 'active' as const }),
                dispose: async () => undefined
              }

              queueMicrotask(async () => {
                const replayEvent: LiveFrame = {
                  kind: 'replay_event',
                  subscriptionId: 'web-sub-1',
                  sequence: 1,
                  event: {
                    ...event('evt-1'),
                    cursor: 'cursor-1',
                    data: {
                      kind: 'task',
                      operation: 'status_changed',
                      workspaceId: 'ws_1',
                      teamId: 'team-1',
                      taskId: 'task-1',
                      fromStatus: 'ready',
                      toStatus: 'in_progress'
                    }
                  }
                }

                const complete: LiveFrame = {
                  kind: 'replay_complete',
                  subscriptionId: 'web-sub-1',
                  sequence: 2,
                  scannedThrough: 'cursor-1'
                }

                const watermark: LiveFrame = {
                  kind: 'live_watermark',
                  subscriptionId: 'web-sub-1',
                  sequence: 3,
                  scannedThrough: 'cursor-1'
                }

                for (const frame of [replayEvent, complete, watermark]) {
                  frames.push(frame)
                  await sink.deliverFrame(frame)
                }
              })

              return subscription
            },
            ackWeb: async (input: LiveWebAckInput) => {
              acks.push(input)

              return {
                subscriptionId: input.subscriptionId,
                cursor: input.cursor,
                frameSequence: input.frameSequence,
                acknowledged: true,
                acknowledgedAt: '2026-01-01T00:00:00.000Z'
              }
            }
          })
      }

      const client = createKitmanLiveClient({ root: webRoot, auth: { ...auth, clientKind: 'web' } })

      expect(client.state).toBe('disconnected')
      const subscription = yield* Effect.promise(() => client.subscribe(taskSubscription, createSink(delivered)))
      yield* Effect.promise(() => new Promise(resolve => setTimeout(resolve, 0)))

      expect(frames.map(frame => frame.kind)).toEqual(['replay_event', 'replay_complete', 'live_watermark'])
      expect(delivered.map(item => item.id)).toEqual(['evt-1'])
      expect(acks).toEqual([
        { subscriptionId: 'web-sub-1', scope: taskSubscription.scope, cursor: 'cursor-1', frameSequence: 2 },
        { subscriptionId: 'web-sub-1', scope: taskSubscription.scope, cursor: 'cursor-1', frameSequence: 3 }
      ])
      expect(client.state).toBe('caught_up')
      yield* Effect.promise(() => subscription.close())
    })
  )

  it.effect('does not acknowledge the replay boundary until the canonical batch snapshot is installed', () =>
    Effect.gen(function* () {
      const acks: LiveWebAckInput[] = []
      const delivered: string[] = []
      let installSnapshot!: () => void
      let snapshotInstalled = false

      const snapshotGate = new Promise<void>(resolve => {
        installSnapshot = resolve
      })

      const replayEvent: LiveFrame = {
        kind: 'replay_event',
        subscriptionId: 'web-sub-boundary',
        sequence: 1,
        event: {
          ...event('evt-boundary'),
          cursor: 'opaque-event-cursor',
          data: {
            kind: 'task',
            operation: 'status_changed',
            workspaceId: 'ws_1',
            teamId: 'team-1',
            taskId: 'task-1',
            fromStatus: 'ready',
            toStatus: 'in_progress'
          }
        }
      }

      const replayComplete: LiveFrame = {
        kind: 'replay_complete',
        subscriptionId: 'web-sub-boundary',
        sequence: 2,
        scannedThrough: 'opaque-full-observation-boundary'
      }

      const webRoot = createWebRoot({
        authenticate: async () => ({
          subscribeWeb: async () => ({
            subscriptionId: 'web-sub-boundary',
            frames: [replayEvent, replayComplete],
            status: async () => ({ state: 'active' as const }),
            dispose: async () => undefined
          }),
          ackWeb: async (input: LiveWebAckInput) => {
            expect(snapshotInstalled).toBe(true)
            acks.push(input)

            return {
              ...input,
              acknowledged: true,
              acknowledgedAt: '2026-01-01T00:00:00.000Z'
            }
          }
        })
      })

      const client = createKitmanLiveClient({ root: webRoot, auth: { ...auth, clientKind: 'web' } })

      const subscriptionPromise = client.subscribe(taskSubscription, {
        deliver: async item => {
          delivered.push(item.id)
        },
        deliverBatch: async items => {
          expect(items.map(item => item.id)).toEqual(['evt-boundary'])
          expect(acks).toEqual([])
          delivered.push(...items.map(item => item.id))
          await snapshotGate
          snapshotInstalled = true
        },
        ping: async () => undefined
      })

      yield* Effect.promise(() => Promise.resolve())
      yield* Effect.promise(() => Promise.resolve())
      expect(snapshotInstalled).toBe(false)
      expect(acks).toEqual([])

      installSnapshot()
      const subscription = yield* Effect.promise(() => subscriptionPromise)
      expect(delivered).toEqual(['evt-boundary'])
      expect(acks).toEqual([
        {
          subscriptionId: 'web-sub-boundary',
          scope: taskSubscription.scope,
          cursor: 'opaque-full-observation-boundary',
          frameSequence: 2
        }
      ])
      yield* Effect.promise(() => subscription.close())
    })
  )

  it.effect('does not withdraw caught-up state while applying steady-state live frames', () =>
    Effect.gen(function* () {
      const acks: number[] = []
      let exportedFrameSink: { deliverFrame: (frame: LiveFrame) => Promise<void> } | undefined
      const states: string[] = []
      const delivered: LiveEvent[] = []

      const webRoot = createWebRoot({
        authenticate: async () => ({
          subscribeWeb: async <InputType>(_input: InputType, sink: typeof exportedFrameSink) => {
            exportedFrameSink = sink

            return {
              subscriptionId: 'web-sub-steady-state',
              frames: [
                {
                  kind: 'replay_complete',
                  subscriptionId: 'web-sub-steady-state',
                  sequence: 1,
                  scannedThrough: 'cursor-1'
                },
                {
                  kind: 'live_watermark',
                  subscriptionId: 'web-sub-steady-state',
                  sequence: 2,
                  scannedThrough: 'cursor-1'
                }
              ],
              status: async () => ({ state: 'active' as const }),
              dispose: async () => undefined
            }
          },
          ackWeb: async (input: LiveWebAckInput) => {
            acks.push(input.frameSequence)

            return { ...input, acknowledged: true, acknowledgedAt: '2026-01-01T00:00:00.000Z' }
          }
        })
      })

      const client = createKitmanLiveClient({
        root: webRoot,
        auth: { ...auth, clientKind: 'web' },
        onStateChange: state => states.push(state)
      })

      const subscription = yield* Effect.promise(() => client.subscribe(taskSubscription, createSink(delivered)))
      expect(client.state).toBe('caught_up')
      states.length = 0

      const frameSink = exportedFrameSink

      if (frameSink === undefined) throw new Error('Web subscription did not export a frame sink')
      yield* Effect.promise(() =>
        frameSink.deliverFrame({
          kind: 'live_event',
          subscriptionId: 'web-sub-steady-state',
          sequence: 3,
          event: {
            ...event('evt-live'),
            cursor: 'cursor-2',
            data: {
              kind: 'task',
              operation: 'status_changed',
              workspaceId: 'ws_1',
              teamId: 'team-1',
              taskId: 'task-1',
              fromStatus: 'ready',
              toStatus: 'in_progress'
            }
          }
        })
      )

      expect(delivered.map(item => item.id)).toEqual(['evt-live'])
      // The event frame is acknowledged by the watermark after it, not on its own.
      expect(acks).toEqual([1, 2])
      expect(states).not.toContain('replaying')
      expect(client.state).toBe('caught_up')
      yield* Effect.promise(() => subscription.close())
    })
  )

  it.effect('retains the exported frame callback for the full framed subscription lifetime', () =>
    Effect.gen(function* () {
      let exportedFrameSink: { deliverFrame: (frame: LiveFrame) => Promise<void> } | undefined

      const webRoot = createWebRoot({
        authenticate: async () => ({
          subscribeWeb: async <InputType>(_input: InputType, sink: typeof exportedFrameSink) => {
            exportedFrameSink = sink

            return {
              subscriptionId: 'web-sub-retained-sink',
              frames: [
                {
                  kind: 'replay_complete',
                  subscriptionId: 'web-sub-retained-sink',
                  sequence: 1,
                  scannedThrough: 'cursor-retained'
                },
                {
                  kind: 'live_watermark',
                  subscriptionId: 'web-sub-retained-sink',
                  sequence: 2,
                  scannedThrough: 'cursor-retained'
                }
              ],
              status: async () => ({ state: 'active' as const }),
              dispose: async () => undefined
            }
          },
          ackWeb: async (input: LiveWebAckInput) => ({
            ...input,
            acknowledged: true,
            acknowledgedAt: '2026-01-01T00:00:00.000Z'
          })
        })
      })

      const client = createKitmanLiveClient({ root: webRoot, auth: { ...auth, clientKind: 'web' } })

      const delivered: LiveEvent[] = []
      const subscription = yield* Effect.promise(() => client.subscribe(taskSubscription, createSink(delivered)))
      const frameSink = exportedFrameSink

      if (frameSink === undefined) throw new Error('Web subscription did not export a frame sink')
      yield* Effect.promise(() =>
        frameSink.deliverFrame({
          kind: 'live_event',
          subscriptionId: 'web-sub-retained-sink',
          sequence: 3,
          event: {
            ...event('evt-retained'),
            cursor: 'cursor-retained-2',
            data: {
              kind: 'task',
              operation: 'status_changed',
              workspaceId: 'ws_1',
              teamId: 'team-1',
              taskId: 'task-1',
              fromStatus: 'ready',
              toStatus: 'in_progress'
            }
          }
        })
      )

      expect(delivered.map(item => item.id)).toEqual(['evt-retained'])
      yield* Effect.promise(() => subscription.close())
    })
  )

  it.effect('rejects live frames before replay completion and reports visible recovery', () =>
    Effect.gen(function* () {
      const recovery: string[] = []

      const root: KitmanLiveWebRoot = {
        authenticate: async () =>
          createWebSession({
            subscribeWeb: async (_input, sink) => {
              await sink.deliverFrame({
                kind: 'live_watermark',
                subscriptionId: 'sub',
                sequence: 1,
                scannedThrough: 'opaque'
              })

              return {
                subscriptionId: 'sub',
                frames: [],
                status: async () => ({ state: 'active' as const }),
                dispose: async () => undefined
              }
            },
            ackWeb: async () => ({
              acknowledged: true,
              subscriptionId: 'sub',
              cursor: 'opaque',
              frameSequence: 1,
              acknowledgedAt: '2026-01-01T00:00:00.000Z'
            })
          })
      }

      const client = createKitmanLiveClient({
        root,
        auth: { ...auth, clientKind: 'web' },
        onRecoveryRequired: async (_scope, reason) => {
          recovery.push(reason)
        }
      })

      yield* Effect.promise(() =>
        expect(client.subscribe(taskSubscription, createSink([]))).rejects.toThrow(
          'live frame arrived before replay completion'
        )
      )
      expect(recovery).toEqual(['protocol'])
      expect(client.state).toBe('degraded')
    })
  )

  it.effect('reconnects a framed subscription from its last acknowledged opaque cursor', () =>
    Effect.gen(function* () {
      const inputs: unknown[] = []

      const makeSession = (frames: LiveFrame[]): KitmanLiveWebSession =>
        createWebSession({
          subscribeWeb: async (input, sink) => {
            inputs.push(input)

            for (const frame of frames) await sink.deliverFrame(frame)

            return {
              subscriptionId: frames[0]?.subscriptionId ?? 'sub',
              frames: [],
              status: async () => ({ state: 'active' as const }),
              dispose: async () => undefined
            }
          }
        })

      const first: LiveFrame[] = [
        { kind: 'replay_complete', subscriptionId: 'sub-1', sequence: 1, scannedThrough: 'opaque-a' },
        { kind: 'live_watermark', subscriptionId: 'sub-1', sequence: 2, scannedThrough: 'opaque-a' }
      ]

      const second: LiveFrame[] = [
        { kind: 'replay_complete', subscriptionId: 'sub-2', sequence: 1, scannedThrough: 'opaque-b' },
        { kind: 'live_watermark', subscriptionId: 'sub-2', sequence: 2, scannedThrough: 'opaque-b' }
      ]

      const sessions = [first, second]

      const root: KitmanLiveWebRoot = {
        authenticate: async () => {
          const frames = sessions.shift()

          if (frames === undefined) throw new Error('No framed session remains for reconnect test')

          return makeSession(frames)
        }
      }

      const client = createKitmanLiveClient({ root, auth: { ...auth, clientKind: 'web' } })
      const managed = yield* Effect.promise(() => client.subscribe(taskSubscription, createSink([])))
      yield* Effect.promise(() => client.reconnect())
      expect(inputs).toEqual([taskSubscription, { ...taskSubscription, afterCursor: 'opaque-a' }])
      expect(managed.subscriptionId).toBe('sub-2')
      yield* Effect.promise(() => managed.close())
    })
  )

  it.effect('stages dedupe until sink success and retains it when acknowledgement fails', () =>
    Effect.gen(function* () {
      const makeEvent = (id: string, cursor: string): Extract<LiveFrame, { readonly kind: 'live_event' }>['event'] => ({
        ...event(id),
        cursor,
        data: {
          kind: 'task',
          operation: 'status_changed',
          workspaceId: 'ws_1',
          teamId: 'team-1',
          taskId: 'task-1',
          fromStatus: 'ready',
          toStatus: 'in_progress'
        }
      })

      const run = async (mode: 'sink' | 'ack') => {
        const sinks: Array<Parameters<KitmanLiveWebSession['subscribeWeb']>[1]> = []
        const applied: string[] = []
        let failedOnce = false
        let sessionNumber = 0

        const root: KitmanLiveWebRoot = {
          authenticate: async () =>
            createWebSession({
              subscribeWeb: async (_input, sink) => {
                sinks.push(sink)
                sessionNumber += 1
                await sink.deliverFrame({
                  kind: 'replay_complete',
                  subscriptionId: `sub-${sessionNumber}`,
                  sequence: 1,
                  scannedThrough: 'cursor-0'
                })
                await sink.deliverFrame({
                  kind: 'live_watermark',
                  subscriptionId: `sub-${sessionNumber}`,
                  sequence: 2,
                  scannedThrough: 'cursor-0'
                })

                if (sessionNumber === 2)
                  await sink.deliverFrame({
                    kind: 'live_event',
                    subscriptionId: `sub-${sessionNumber}`,
                    sequence: 3,
                    event: makeEvent('evt-retry', 'cursor-1')
                  })

                return {
                  subscriptionId: `sub-${sessionNumber}`,
                  frames: [],
                  status: async () => ({ state: 'active' as const }),
                  dispose: async () => undefined
                }
              },
              ackWeb: async (input: LiveWebAckInput) => {
                if (mode === 'ack' && sessionNumber === 1 && input.frameSequence === 4) throw new Error('ack failure')

                return { ...input, acknowledged: true, acknowledgedAt: '2026-01-01T00:00:00.000Z' }
              }
            })
        }

        const client = createKitmanLiveClient({ root, auth: { ...auth, clientKind: 'web' } })

        const managed = await client.subscribe(taskSubscription, {
          deliver: async item => {
            if (item.id === 'evt-retry') {
              if (mode === 'sink' && !failedOnce) {
                failedOnce = true
                throw new Error('sink failure')
              }

              applied.push(item.id)
            }
          },
          deliverBatch: async () => undefined,
          ping: async () => undefined
        })

        const liveFrame: Extract<LiveFrame, { readonly kind: 'live_event' }> = {
          kind: 'live_event',
          subscriptionId: 'sub-1',
          sequence: 3,
          event: makeEvent('evt-retry', 'cursor-1')
        }

        const firstSink = sinks[0]

        if (firstSink === undefined) throw new Error('Initial framed subscription did not receive a sink')

        // The event is acknowledged by the watermark after it.
        if (mode === 'sink') await expect(firstSink.deliverFrame(liveFrame)).rejects.toThrow('sink failure')
        else {
          await firstSink.deliverFrame(liveFrame)
          await expect(
            firstSink.deliverFrame({
              kind: 'live_watermark',
              subscriptionId: 'sub-1',
              sequence: 4,
              scannedThrough: 'cursor-1'
            })
          ).rejects.toThrow('ack failure')
        }

        await client.reconnect()
        expect(applied).toEqual(['evt-retry'])
        await managed.close()
      }

      yield* Effect.promise(() => run('sink'))
      yield* Effect.promise(() => run('ack'))
    })
  )

  it.effect('ignores a late timed-out heartbeat result during the next health cycle', () =>
    Effect.gen(function* () {
      vi.useFakeTimers()
      let resolveLate: ((status: { state: 'active' }) => void) | undefined
      let checks = 0

      const root: KitmanLiveWebRoot = {
        authenticate: async () =>
          createWebSession({
            subscribeWeb: async (_input, sink) => {
              await sink.deliverFrame({
                kind: 'replay_complete',
                subscriptionId: 'sub',
                sequence: 1,
                scannedThrough: 'cursor'
              })
              await sink.deliverFrame({
                kind: 'live_watermark',
                subscriptionId: 'sub',
                sequence: 2,
                scannedThrough: 'cursor'
              })

              return {
                subscriptionId: 'sub',
                frames: [],
                status: async () => {
                  checks += 1

                  if (checks === 1)
                    return await new Promise<{ state: 'active' }>(resolve => {
                      resolveLate = resolve
                    })

                  return { state: 'active' as const }
                },
                dispose: async () => undefined
              }
            }
          })
      }

      const client = createKitmanLiveClient({ root, auth: { ...auth, clientKind: 'web' } })
      yield* Effect.promise(() => client.subscribe(taskSubscription, createSink([])))
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(16_000))
      resolveLate?.({ state: 'active' })
      yield* Effect.promise(() => Promise.resolve())
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(14_000))
      expect(checks).toBe(6)
      expect(client.state).toBe('caught_up')
      vi.useRealTimers()
    })
  )

  it.effect('accepts a healthy status probe that completes within the heartbeat interval', () =>
    Effect.gen(function* () {
      vi.useFakeTimers()
      let checks = 0

      const root: KitmanLiveWebRoot = createWebRoot({
        authenticate: async () =>
          createWebSession({
            subscribeWeb: async (_input, sink) => {
              await sink.deliverFrame({
                kind: 'replay_complete',
                subscriptionId: 'sub',
                sequence: 1,
                scannedThrough: 'opaque'
              })
              await sink.deliverFrame({
                kind: 'live_watermark',
                subscriptionId: 'sub',
                sequence: 2,
                scannedThrough: 'opaque'
              })

              return {
                subscriptionId: 'sub',
                frames: [],
                status: async () => {
                  checks += 1

                  return await new Promise<{ state: 'active' }>(resolve => {
                    setTimeout(() => resolve({ state: 'active' }), 3_000)
                  })
                },
                dispose: async () => undefined
              }
            }
          })
      })

      const client = createKitmanLiveClient({ root, auth: { ...auth, clientKind: 'web' } })
      yield* Effect.promise(() => client.subscribe(taskSubscription, createSink([])))

      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(14_000))

      expect(checks).toBe(2)
      expect(client.state).toBe('caught_up')
      vi.useRealTimers()
    })
  )

  it.effect('claims framed streams degraded after two missed five-second health checks', () =>
    Effect.gen(function* () {
      vi.useFakeTimers()
      let checks = 0

      const root: KitmanLiveWebRoot = createWebRoot({
        authenticate: async () => ({
          subscribeWeb: async () => ({
            subscriptionId: 'sub',
            frames: [],
            status: async () => {
              checks += 1
              throw new Error('offline')
            },
            dispose: async () => undefined
          }),
          ackWeb: async () => ({
            subscriptionId: 'sub',
            cursor: 'opaque',
            frameSequence: 1,
            acknowledged: true,
            acknowledgedAt: '2026-01-01T00:00:00.000Z'
          })
        })
      })

      const client = createKitmanLiveClient({ root, auth: { ...auth, clientKind: 'web' } })
      yield* Effect.promise(() => client.subscribe(taskSubscription, createSink([])))
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000))
      expect(checks).toBe(2)
      expect(client.state).toBe('degraded')
      vi.useRealTimers()
    })
  )

  it.effect('times out two hung health checks within two heartbeat windows', () =>
    Effect.gen(function* () {
      vi.useFakeTimers()
      let checks = 0

      const root: KitmanLiveWebRoot = createWebRoot({
        authenticate: async () => ({
          subscribeWeb: async () => ({
            subscriptionId: 'sub',
            frames: [],
            status: async () => {
              checks += 1

              return await new Promise<never>(() => undefined)
            },
            dispose: async () => undefined
          }),
          ackWeb: async () => ({
            subscriptionId: 'sub',
            cursor: 'opaque',
            frameSequence: 1,
            acknowledged: true,
            acknowledgedAt: '2026-01-01T00:00:00.000Z'
          })
        })
      })

      const client = createKitmanLiveClient({ root, auth: { ...auth, clientKind: 'web' } })
      yield* Effect.promise(() => client.subscribe(taskSubscription, createSink([])))

      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(15_000))

      expect(checks).toBe(2)
      expect(client.state).toBe('degraded')
      vi.useRealTimers()
    })
  )

  it.effect('recovers after a dead peer rejects remote subscription disposal', () =>
    Effect.gen(function* () {
      vi.useFakeTimers()
      const recovery: string[] = []

      const root: KitmanLiveWebRoot = createWebRoot({
        authenticate: async () => ({
          subscribeWeb: async () => ({
            subscriptionId: 'sub',
            frames: [],
            status: async () => {
              throw new Error('Peer closed WebSocket')
            },
            dispose: async () => {
              throw new Error('Peer closed WebSocket')
            }
          }),
          ackWeb: async () => ({
            subscriptionId: 'sub',
            cursor: 'opaque',
            frameSequence: 1,
            acknowledged: true,
            acknowledgedAt: '2026-01-01T00:00:00.000Z'
          })
        })
      })

      const client = createKitmanLiveClient({
        root,
        auth: { ...auth, clientKind: 'web' },
        onRecoveryRequired: async (_scope, reason) => {
          recovery.push(reason)
        }
      })

      yield* Effect.promise(() => client.subscribe(taskSubscription, createSink([])))

      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000))

      expect(client.state).toBe('degraded')
      expect(recovery).toEqual(['heartbeat'])
      vi.useRealTimers()
    })
  )

  it.effect('reads the scope again before it acknowledges past an event the API or this client does not know', () =>
    Effect.gen(function* () {
      const happened: string[] = []

      const root = createWebRoot({
        authenticate: async () => ({
          subscribeWeb: async () => ({
            subscriptionId: 'sub',
            frames: [
              { kind: 'replay_complete', subscriptionId: 'sub', sequence: 1, scannedThrough: 'cursor-1' },
              {
                kind: 'live_watermark',
                subscriptionId: 'sub',
                sequence: 2,
                scannedThrough: 'cursor-2',
                readAgain: true
              },
              { kind: 'live_watermark', subscriptionId: 'sub', sequence: 3, scannedThrough: 'cursor-3' },
              { kind: 'live_event', subscriptionId: 'sub', sequence: 4 },
              { kind: 'live_watermark', subscriptionId: 'sub', sequence: 5, scannedThrough: 'cursor-4' }
            ],
            status: async () => ({ state: 'active' }),
            dispose: async () => undefined
          }),
          ackWeb: async acknowledgement => {
            happened.push(acknowledgement.cursor)

            return { ...acknowledgement, acknowledged: true, acknowledgedAt: '2026-01-01T00:00:00.000Z' }
          }
        })
      })

      const client = createKitmanLiveClient({ root, auth: { ...auth, clientKind: 'web' } })

      const subscription = yield* Effect.promise(() =>
        client.subscribe(taskSubscription, {
          ...createSink([]),
          reset: async () => void happened.push('read again')
        })
      )

      expect(happened).toEqual(['cursor-1', 'read again', 'cursor-2', 'cursor-3', 'read again', 'cursor-4'])
      yield* Effect.promise(() => subscription.close())
    })
  )

  it.effect.each([
    { during: 'lets go of the old one', opened: 1 },
    { during: 'connects again', opened: 2 },
    { during: 'subscribes again', opened: 2 }
  ])('opens no connection after it was disconnected while it $during', ({ during, opened }) =>
    Effect.gen(function* () {
      vi.useFakeTimers()
      let connections = 0
      let drop = () => {}

      const disconnectDuring = (step: string) => {
        if (during === step) void client.disconnect()
      }

      const root: KitmanLiveWebRoot = {
        authenticate: async () => {
          connections += 1
          const dropped = connections > 1

          if (dropped) disconnectDuring('connects again')

          return {
            ...createWebSession({
              subscribeWeb: async () => {
                if (dropped) disconnectDuring('subscribes again')

                if (dropped) throw new Error('Live connection closed')

                return {
                  subscriptionId: 'sub',
                  frames: [{ kind: 'replay_complete', subscriptionId: 'sub', sequence: 1, scannedThrough: 'cursor-1' }],
                  status: async () => ({ state: 'active' }),
                  dispose: () => {
                    disconnectDuring('lets go of the old one')

                    return after(1_000)
                  }
                }
              },
              clearPresence: () => after(5_000)
            }),
            onBroken: listener => (drop = () => listener(new Error('Live connection dropped')))
          }
        }
      }

      const client = createKitmanLiveClient({ root, auth: { ...auth, clientKind: 'web' } })

      yield* Effect.promise(() => client.subscribe(taskSubscription, createSink([])))
      drop()
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(60_000))
      vi.useRealTimers()

      expect(client.state).toBe('disconnected')
      expect(connections).toBe(opened)
    })
  )

  it.effect('opens no connection when the one it has drops while it is disconnected', () =>
    Effect.gen(function* () {
      vi.useFakeTimers()
      let connections = 0
      let drop = () => {}

      const root: KitmanLiveWebRoot = {
        authenticate: async () => {
          connections += 1

          return {
            ...createWebSession({
              subscribeWeb: () => Promise.reject(new Error('Not used here')),
              clearPresence: () => after(5_000)
            }),
            onBroken: listener => (drop = () => listener(new Error('Live connection dropped')))
          }
        }
      }

      const client = createKitmanLiveClient({ root, auth: { ...auth, clientKind: 'web' } })

      yield* Effect.promise(() => client.connect())
      void client.disconnect()
      drop()
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(60_000))
      vi.useRealTimers()

      expect(client.state).toBe('disconnected')
      expect(connections).toBe(1)
    })
  )

  it.effect('leaves no subscription behind when one is closed while it subscribes again', () =>
    Effect.gen(function* () {
      vi.useFakeTimers()
      const disposed: string[] = []
      let subscriptions = 0
      let asked = 0

      const root = createWebRoot({
        authenticate: async () => ({
          subscribeWeb: async () => {
            const subscriptionId = `sub-${++subscriptions}`

            if (subscriptions > 1) await after(1_000)

            return {
              subscriptionId,
              frames: [{ kind: 'replay_complete', subscriptionId, sequence: 1, scannedThrough: 'cursor-1' }],
              status: async () => {
                asked += 1

                return { state: 'active' }
              },
              dispose: async () => void disposed.push(subscriptionId)
            }
          }
        })
      })

      const client = createKitmanLiveClient({ root, auth: { ...auth, clientKind: 'web' } })
      const subscription = yield* Effect.promise(() => client.subscribe(taskSubscription, createSink([])))
      const reconnected = client.reconnect()

      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(500))
      yield* Effect.promise(() => subscription.close())
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(60_000))
      yield* Effect.promise(() => reconnected)
      vi.useRealTimers()

      expect(disposed).toEqual(['sub-1', 'sub-2'])
      expect(asked).toBe(0)
    })
  )
})

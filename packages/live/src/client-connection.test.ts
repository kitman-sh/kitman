import * as Effect from 'effect/Effect'
import { LiveEventTypes, type LiveFrame, type LivePresenceEntry, type LiveScope } from '@kitman/core'
import { afterAll, beforeAll, describe, expect, it, vi } from '@effect/vitest'
import {
  createKitmanLiveClient,
  type KitmanLiveSession,
  type KitmanLiveWebSession,
  type LiveConnectionState,
  type LiveEventSink,
  type LiveFrameSink,
  type LivePresenceSink
} from './index'

type TaskId = 'a' | 'b'

type ClientKind = 'web' | 'legacy' | 'presence'

/** A time, or some steps of the event loop after a call came back, while the client works through what it brought. */
type Moment = { readonly at: number } | { readonly call: number; readonly steps: number }

/** What a client with two subscriptions goes through. */
type Course = {
  readonly kind: ClientKind
  /** When its connection drops. */
  readonly drops?: readonly Moment[]
  /** Whether the API is gone after the first connection. */
  readonly goesAway?: boolean
  /** When its owner asks for a new connection. */
  readonly reconnects?: Moment
  readonly letGo?: { readonly of: 'client' | TaskId; readonly when: Moment }
}

/** What there is once everything has settled. */
type Settled = {
  readonly state: LiveConnectionState
  readonly open: Readonly<Record<TaskId, number>>
  /** How often each was told of an event that came then. */
  readonly told: Readonly<Record<TaskId, number>>
  /** Those still wanted that never heard of an event. */
  readonly missed: readonly TaskId[]
  readonly timers: number
  /** Connections beyond one for each drop, or opened after the client was let go of. */
  readonly needlessConnections: number
}

const taskIds: readonly TaskId[] = ['a', 'b']

const clientKinds: readonly ClientKind[] = ['web', 'legacy', 'presence']

const after = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

const event = (position: number) => ({
  id: `evt-${position}`,
  cursor: `cursor-${position}`,
  specversion: '1.0' as const,
  type: LiveEventTypes.TaskStatusChanged,
  source: '/workspaces/ws_1/tasks/task-1',
  subject: 'task-1',
  time: '2026-05-31T12:00:00.000Z',
  datacontenttype: 'application/json' as const,
  workspaceid: 'ws_1',
  teamid: 'team-1',
  taskid: 'task-1',
  data: {
    kind: 'task' as const,
    operation: 'status_changed' as const,
    workspaceId: 'ws_1',
    teamId: 'team-1',
    taskId: 'task-1',
    fromStatus: 'ready',
    toStatus: 'in_progress'
  }
})

type LoggedEvent = ReturnType<typeof event>

const positionOf = (idOrCursor: string | undefined) => Number(idOrCursor?.split('-').at(-1) ?? 0)

const presenceEntry = ({ id }: LoggedEvent): LivePresenceEntry => ({
  id,
  workspaceId: 'ws_1',
  scope: { kind: 'workspace', workspaceId: 'ws_1' },
  state: 'viewing_task',
  metadata: {},
  actorId: 'user-1',
  actorType: 'human',
  clientKind: 'tui',
  updatedAt: '2026-05-31T12:00:00.000Z',
  expiresAt: '2026-05-31T12:01:00.000Z'
})

/**
 * An API with a log of events. Every call takes a second and, as over the real transport, fails with the connection it
 * runs over. Connecting closes the connection before, and a delivery that fails ends its subscription.
 */
function createApi(input: { readonly goesAway: boolean }) {
  const log = [event(1)]
  const open = new Map<string, { readonly taskId: string; readonly tell: (event: LoggedEvent) => void }>()
  const acts: { readonly call: number; readonly steps: number; readonly act: () => void }[] = []
  let calls = 0
  let connections = 0
  let subscriptions = 0
  let drops = 0
  let close: (() => void) | undefined

  const cameBack = async () => {
    calls += 1

    for (const { call, steps, act } of acts) {
      if (call !== calls) continue

      for (let step = 0; step < steps; step += 1) await Promise.resolve()
      act()
    }
  }

  const authenticate = async () => {
    connections += 1
    const refused = input.goesAway && connections > 1
    close?.()
    await after(1_000)

    if (refused) throw new Error('Kitman is unreachable')
    const mine = new Set<string>()
    let fail = (_error: Error) => {}

    const closed = new Promise<never>((_resolve, reject) => (fail = reject))
    closed.catch(() => undefined)
    const call = () => Promise.race([closed, after(1_000).then(() => void cameBack())])

    /** Nothing drops before the client listens: until then the transport connects again by itself. */
    const onBroken = (listener: (error: Error) => void) => {
      close = () => {
        const error = new Error('Live connection dropped')
        close = undefined

        for (const subscriptionId of mine) open.delete(subscriptionId)
        listener(error)
        fail(error)
      }
    }

    const subscribe = async (
      scope: LiveScope,
      deliver: (event: LoggedEvent, subscriptionId: string) => Promise<void>
    ) => {
      const subscriptionId = `sub-${++subscriptions}`
      await call()

      const end = () => {
        mine.delete(subscriptionId)
        open.delete(subscriptionId)
      }

      let deliveries = Promise.resolve()

      mine.add(subscriptionId)
      open.set(subscriptionId, {
        taskId: 'taskId' in scope ? scope.taskId : '',
        tell: told => (deliveries = deliveries.then(() => deliver(told, subscriptionId)).catch(end))
      })

      return {
        subscriptionId,
        dispose: () =>
          call()
            .catch(() => undefined)
            .finally(end)
      }
    }

    const assertOpen = (subscriptionId: string) => {
      if (!open.has(subscriptionId)) throw new Error('Unknown live subscription')
    }

    /** Lets a subscription's live events go, which the API holds back until its replay is acknowledged. */
    const release = new Map<string, () => void>()

    const web: KitmanLiveWebSession = {
      onBroken,
      clearPresence: call,
      replayWeb: () => Promise.reject(new Error('Not used here')),
      subscribeWeb: async ({ scope, afterCursor }, sink) => {
        let sequence = 0

        const deliver = async (told: LoggedEvent, subscriptionId: string) => {
          await sink.deliverFrame({ kind: 'live_event', subscriptionId, sequence: ++sequence, event: told })
          await sink.deliverFrame({
            kind: 'live_watermark',
            subscriptionId,
            sequence: ++sequence,
            scannedThrough: told.cursor
          })
        }

        let acknowledged = () => {}

        const replayAcknowledged = new Promise<void>(resolve => (acknowledged = resolve))

        const { subscriptionId, dispose } = await subscribe(scope, async (told, id) => {
          await replayAcknowledged
          await deliver(told, id)
        })

        release.set(subscriptionId, acknowledged)

        const frames: LiveFrame[] = log
          .slice(afterCursor === undefined ? log.length : positionOf(afterCursor))
          .map(told => ({ kind: 'replay_event', subscriptionId, sequence: ++sequence, event: told }))

        const scannedThrough = `cursor-${log.length}`
        frames.push({ kind: 'replay_complete', subscriptionId, sequence: ++sequence, scannedThrough })
        frames.push({ kind: 'live_watermark', subscriptionId, sequence: ++sequence, scannedThrough })

        return {
          subscriptionId,
          frames,
          dispose,
          status: async () => {
            assertOpen(subscriptionId)

            return { state: 'active' }
          }
        }
      },
      ackWeb: async acknowledgement => {
        await call()
        assertOpen(acknowledgement.subscriptionId)
        release.get(acknowledgement.subscriptionId)?.()

        return { ...acknowledgement, acknowledged: true, acknowledgedAt: '2026-01-01T00:00:00.000Z' }
      }
    }

    const legacy: KitmanLiveSession = {
      onBroken,
      clearPresence: call,
      replay: () => Promise.reject(new Error('Not used here')),
      ack: async ({ subscriptionId }) => {
        await call()

        if (subscriptionId !== undefined) assertOpen(subscriptionId)
      },
      subscribe: async ({ scope, fromEventId }, sink) => ({
        ...(await subscribe(scope, told => sink.deliver(told))),
        events: log.slice(positionOf(fromEventId))
      }),
      subscribePresence: async ({ scope }, sink) => ({
        ...(await subscribe(scope, told => sink.deliverPresence({ type: 'upsert', entry: presenceEntry(told) }))),
        entries: log.map(presenceEntry)
      })
    }

    void cameBack()

    return { web, legacy }
  }

  return {
    authenticate,
    drop: () => {
      if (close !== undefined) drops += 1
      close?.()
    },
    on: (moment: Moment, act: () => void) => {
      if ('at' in moment) setTimeout(act, moment.at)
      else acts.push({ ...moment, act })
    },
    publish: () => {
      const next = event(log.length + 1)
      log.push(next)

      for (const { tell } of open.values()) tell(next)
    },
    connections: () => connections,
    drops: () => drops,
    openFor: (taskId: TaskId) => [...open.values()].filter(item => item.taskId === taskId).length
  }
}

const clientOf = (kind: ClientKind, api: ReturnType<typeof createApi>) => {
  // The longest replay fits just so, for what one connection leaves behind to be in the way of the next.
  const maxBufferedEvents = 6

  return createKitmanLiveClient(
    kind === 'web'
      ? {
          auth: { token: 'token', clientKind: 'web' },
          root: { authenticate: async () => (await api.authenticate()).web },
          maxBufferedEvents
        }
      : {
          auth: { token: 'token', clientKind: 'tui' },
          root: { authenticate: async () => (await api.authenticate()).legacy },
          maxBufferedEvents
        }
  )
}

const scopeOf = (taskId: TaskId): LiveScope => ({ kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId })

/** Takes a client through a course, and tells what is wrong with what there is in the end. */
const wrongAfter = (course: Course) =>
  Effect.promise(async () => {
    vi.clearAllTimers()
    const { kind } = course
    const api = createApi({ goesAway: course.goesAway ?? false })
    const received: Record<TaskId, string[]> = { a: [], b: [] }
    let connectionsWanted = 1
    let letGo: 'client' | TaskId | undefined
    let settled = false

    const client = clientOf(kind, api)

    const attach = async (taskId: TaskId) => {
      const scope = scopeOf(taskId)
      let attached: { readonly subscriptionId: string } | undefined

      const see = async (ids: readonly string[]) => {
        await after(1_000)

        // As the terminal client does, whose delivery so fails with the connection. MCP does not.
        if (kind === 'legacy' && taskId === 'a')
          await client.ack({
            scope,
            eventId: ids.at(-1) ?? '',
            ...(attached === undefined ? undefined : { subscriptionId: attached.subscriptionId })
          })
        received[taskId].push(...ids)
      }

      const sink: LiveEventSink = {
        deliver: told => see([told.id]),
        deliverBatch: events => see(events.map(told => told.id)),
        ping: async () => undefined
      }

      const presenceSink: LivePresenceSink = {
        deliverPresence: message => see(message.type === 'upsert' ? [message.entry.id] : [])
      }

      const subscription = await (kind === 'presence'
        ? client.subscribePresence({ scope }, presenceSink)
        : client.subscribe(kind === 'web' ? { scope, afterCursor: 'cursor-0' } : { scope }, sink))

      attached = subscription

      return subscription
    }

    /** Tries again after a pause when it is refused, as every owner of a client does. */
    const subscribe = async (taskId: TaskId) => {
      while (letGo !== 'client') {
        try {
          return await attach(taskId)
        } catch {
          await after(5_000)
        }
      }

      return undefined
    }

    const a = subscribe('a')
    const handles = { a, b: a.then(() => subscribe('b')) }

    const on = (moment: Moment | undefined, act: () => void) => {
      if (moment !== undefined) api.on(moment, () => settled || act())
    }

    for (const drop of course.drops ?? []) on(drop, api.drop)
    on(course.reconnects, () => {
      connectionsWanted += 1
      void client.reconnect()
    })
    on(course.letGo?.when, () => {
      letGo = course.letGo?.of

      if (letGo === 'client') {
        connectionsWanted = api.connections()
        void client.disconnect()
      } else if (letGo !== undefined) void handles[letGo].then(handle => handle?.close())
    })

    setTimeout(api.publish, 12_500)
    await vi.advanceTimersByTimeAsync(60_000)
    settled = true
    api.publish()
    await vi.advanceTimersByTimeAsync(10_000)

    const each = (count: (taskId: TaskId) => number) => ({ a: count('a'), b: count('b') })
    const wanted = (taskId: TaskId) => (letGo === 'client' || letGo === taskId ? 0 : 1)

    const seen: Settled = {
      state: client.state,
      open: each(api.openFor),
      told: each(taskId => received[taskId].filter(id => id === 'evt-3').length),
      missed: taskIds.filter(id => wanted(id) === 1 && [...new Set(received[id])].join() !== 'evt-1,evt-2,evt-3'),
      timers: vi.getTimerCount(),
      needlessConnections: Math.max(0, api.connections() - connectionsWanted - (letGo === 'client' ? 0 : api.drops()))
    }

    const right: Settled = {
      state: letGo === 'client' ? 'disconnected' : 'caught_up',
      open: each(wanted),
      told: each(wanted),
      missed: [],
      // A heartbeat for each.
      timers: kind === 'web' ? wanted('a') + wanted('b') : 0,
      needlessConnections: 0
    }

    return JSON.stringify(seen) === JSON.stringify(right) ? [] : [{ ...course, seen, received }]
  })

const wrongAfterAny = (courses: readonly Course[]) =>
  Effect.forEach(courses, wrongAfter).pipe(Effect.map(wrong => wrong.flat()))

/** The middle of every step a client with two subscriptions takes, and of those after a drop. */
const steps = Array.from({ length: 25 }, (_, second) => ({ at: second * 1_000 + 500 }))

/** Between any two things it does with what a call brought. */
const gaps = Array.from({ length: 24 * 16 }, (_, index) => ({ call: 1 + Math.floor(index / 16), steps: index % 16 }))

const silent: LiveEventSink = {
  deliver: async () => undefined,
  deliverBatch: async () => undefined,
  ping: async () => undefined
}

/** A web client with one subscription, whose stream the test feeds. Acknowledging takes a second. */
function follow(deliver: LiveEventSink['deliver']) {
  vi.clearAllTimers()
  const recoveries: string[] = []
  let subscriptions = 0
  let stream: LiveFrameSink | undefined
  let drop = () => {}

  const authenticate = async (): Promise<KitmanLiveWebSession> => ({
    onBroken: listener => (drop = () => listener(new Error('Live connection dropped'))),
    replayWeb: () => Promise.reject(new Error('Not used here')),
    subscribeWeb: async (_input, sink) => {
      const subscriptionId = `sub-${++subscriptions}`
      stream = sink

      return {
        subscriptionId,
        frames: [{ kind: 'replay_complete', subscriptionId, sequence: 1, scannedThrough: 'cursor-0' }],
        status: async () => ({ state: 'active' }),
        dispose: async () => undefined
      }
    },
    ackWeb: async acknowledgement => {
      await after(1_000)

      return { ...acknowledgement, acknowledged: true, acknowledgedAt: '2026-01-01T00:00:00.000Z' }
    }
  })

  const client = createKitmanLiveClient({
    auth: { token: 'token', clientKind: 'web' },
    root: { authenticate },
    onRecoveryRequired: (_scope, reason) => void recoveries.push(reason)
  })

  void client.subscribe({ scope: { kind: 'workspace', workspaceId: 'ws_1' } }, { ...silent, deliver })

  return {
    client,
    recoveries,
    drop: () => drop(),
    push: (sequence: number, position: number) =>
      void stream
        ?.deliverFrame({
          kind: 'live_event',
          subscriptionId: `sub-${subscriptions}`,
          sequence,
          event: event(position)
        })
        .catch(() => undefined)
  }
}

describe('a live client and its connection', () => {
  beforeAll(() => {
    vi.useFakeTimers()
  })
  afterAll(() => {
    vi.useRealTimers()
  })

  it.effect.each(clientKinds)(
    'keeps each subscription of a %s client attached once, whenever its connection drops, once or twice',
    kind =>
      Effect.gen(function* () {
        const wrong = yield* wrongAfterAny([
          { kind },
          ...steps.flatMap((step, index) => [
            { kind, drops: [step] },
            { kind, reconnects: step },
            ...steps.slice(index + 1).map(next => ({ kind, drops: [step, next] }))
          ]),
          ...gaps.flatMap(gap => [
            { kind, drops: [gap] },
            { kind, drops: [{ at: 10_500 }, gap] }
          ])
        ])

        expect(wrong).toEqual([])
      })
  )

  it.effect.each(clientKinds)(
    'leaves nothing of a %s client open, whenever it or a subscription is let go of, also around a drop',
    kind =>
      Effect.gen(function* () {
        const drop = { at: 10_500 }

        const wrong = yield* wrongAfterAny([
          ...steps.map(when => ({ kind, drops: [drop], goesAway: true, letGo: { of: 'client' as const, when } })),
          ...(['client', 'a', 'b'] as const).flatMap(of => [
            ...steps.flatMap(when => {
              const before = { at: when.at - 200 }
              const next = { at: when.at + 200 }

              return [[], [before], [next], [drop], [drop, next]].map(drops => ({ kind, drops, letGo: { of, when } }))
            }),
            ...gaps.flatMap(when => [[], [drop]].map(drops => ({ kind, drops, letGo: { of, when } })))
          ])
        ])

        expect(wrong).toEqual([])
      })
  )

  it.effect.each(clientKinds)(
    'closes the subscription of a %s client that is let go of during its first attach, though a delivery never ends',
    kind =>
      Effect.gen(function* () {
        const scope = scopeOf('a')
        const never = () => new Promise<void>(() => {})

        // While the API is asked, and while its answer is delivered.
        for (const at of [1_500, 3_000]) {
          vi.clearAllTimers()
          const api = createApi({ goesAway: false })
          const client = clientOf(kind, api)

          const attached =
            kind === 'presence'
              ? client.subscribePresence({ scope }, { deliverPresence: never })
              : client.subscribe({ scope }, { ...silent, deliverBatch: never })

          attached.catch(() => undefined)
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(at))
          void client.disconnect()
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(5_000))

          expect(api.openFor('a')).toBe(0)
        }
      })
  )

  it.effect('opens no connection when it is let go of while its token is refreshed', () =>
    Effect.gen(function* () {
      vi.clearAllTimers()
      const api = createApi({ goesAway: false })
      const auth = { token: 'token', clientKind: 'tui' } as const

      const client = createKitmanLiveClient({
        auth,
        refreshAuth: () => after(1_000).then(() => auth),
        root: { authenticate: async () => (await api.authenticate()).legacy }
      })

      void client.connect().catch(() => undefined)
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(500))
      void client.disconnect()
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(5_000))

      expect(api.connections()).toBe(0)
    })
  )

  it.effect('delivers an event after those before it, though they are still being delivered when it comes', () =>
    Effect.gen(function* () {
      const received: string[] = []

      const { push, recoveries } = follow(async ({ id }) => {
        await after(1_000)
        received.push(id)
      })

      // Two come while the replay is acknowledged, the others while the first is delivered.
      for (const [index, at] of [300, 600, 1_200, 1_400].entries()) setTimeout(() => push(index + 2, index + 1), at)
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(10_000))

      expect(recoveries).toEqual([])
      expect(received).toEqual(['evt-1', 'evt-2', 'evt-3', 'evt-4'])
    })
  )

  it.effect('keeps its new stream when a delivery of the one before fails late', () =>
    Effect.gen(function* () {
      const received: string[] = []

      const { push, drop, recoveries } = follow(async ({ id }) => {
        if (id === 'evt-1') {
          await after(5_000)

          throw new Error('Not delivered')
        }

        received.push(id)
      })

      setTimeout(() => push(2, 1), 1_500)
      setTimeout(drop, 2_000)
      setTimeout(() => push(2, 2), 4_000)
      setTimeout(() => push(3, 3), 8_000)
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(10_000))

      expect(recoveries).toEqual([])
      expect(received).toEqual(['evt-2', 'evt-3'])
    })
  )

  it.effect('takes no call once it was let go of', () =>
    Effect.gen(function* () {
      const { client } = follow(async () => undefined)
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_000))
      yield* Effect.promise(() => client.disconnect())

      expect(yield* Effect.promise(() => client.connect().catch(error => error.message))).toBe(
        'Live session is unavailable'
      )
    })
  )

  it.effect('is degraded until the API takes a subscription back that it refused', () =>
    Effect.gen(function* () {
      vi.clearAllTimers()
      let refuses = false

      const client = createKitmanLiveClient({
        auth: { token: 'token', clientKind: 'tui' },
        root: {
          authenticate: async () => ({
            replay: () => Promise.reject(new Error('Not used here')),
            ack: async () => undefined,
            subscribe: async () => {
              if (refuses) throw new Error('Not now')

              return { subscriptionId: 'sub', events: [], dispose: async () => undefined }
            }
          })
        }
      })

      yield* Effect.promise(() => client.subscribe({ scope: { kind: 'workspace', workspaceId: 'ws_1' } }, silent))
      refuses = true
      void client.reconnect()
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(10_000))
      expect(client.state).toBe('degraded')

      refuses = false
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000))
      expect(client.state).toBe('caught_up')
    })
  )
})

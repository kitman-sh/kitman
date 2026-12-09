import { describe, expect, it } from '@effect/vitest'
import { journalSuccess } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { defineLoop, nextEvents, testLoop, UnsupportedEventType, waitFor, type RecordedEvent } from './index'
import type { NextEvents } from './next-events'

const stateChanged = (sequence: number, missionId = 'mission-1'): RecordedEvent => ({
  sequence,
  id: `event-${sequence}`,
  type: 'task.state_changed',
  occurredAt: '2026-12-08T00:00:00.000Z',
  correlation: { taskId: 'task-1', missionId },
  data: { taskId: 'task-1', toStateId: `state-${sequence}` }
})

const reader = (types: readonly string[] = ['task.state_changed'], after = 0) =>
  defineLoop({
    id: 'reader',
    title: 'Reader',
    agents: {},
    checkout: 'none',
    capabilities: [],
    input: Schema.Struct({}),
    output: Schema.Unknown,
    run: () =>
      Effect.gen(function* () {
        const first = yield* nextEvents('events', { types, correlate: { missionId: 'mission-1' }, after })
        const next = yield* nextEvents('more', { types, after: first.cursor, until: '2026-12-09T00:00:00.000Z' })

        return { first, next }
      })
  })

describe('nextEvents', () => {
  it.effect(
    'reads the scripted Events of its correlation after the cursor in order, and the next read after its cursor',
    () =>
      Effect.gen(function* () {
        const recorded = [stateChanged(4), stateChanged(2), stateChanged(3, 'mission-2'), stateChanged(1)]
        const ran = yield* testLoop(reader(['task.state_changed'], 1), { input: {}, recordedEvents: recorded })

        expect(ran.result).toEqual(
          Exit.succeed({
            first: { events: [stateChanged(2), stateChanged(4)], cursor: 4 },
            next: { events: [], cursor: 4 }
          })
        )
      })
  )

  it.effect('replays a journaled read as the same batch and cursor, reading nothing again', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(reader(), { input: {}, recordedEvents: [stateChanged(1), stateChanged(2)] })

      const replayed = yield* testLoop(reader(), {
        input: {},
        recordedEvents: [stateChanged(1), stateChanged(2), stateChanged(3)],
        journal: ran.journal
      })

      expect(replayed.result).toEqual(ran.result)
      expect(replayed.activities).toEqual([])
    })
  )

  it.effect('reads again once a wait is woken, and returns an empty batch when its until passes', () =>
    Effect.gen(function* () {
      const waiting = journalSuccess({ events: [], cursor: 0, waiting: true })

      const timedOut = (yield* testLoop(
        defineLoop({
          id: 'waiter',
          title: 'Waiter',
          agents: {},
          checkout: 'none',
          capabilities: [],
          input: Schema.Struct({}),
          output: Schema.Unknown,
          run: () => waitFor('events', { event: 'task.state_changed', timeout: '1 hour' })
        }),
        { input: {} }
      )).journal.deferreds['wait_for/events']

      const readOnce = defineLoop({
        id: 'reader',
        title: 'Reader',
        agents: {},
        checkout: 'none',
        capabilities: [],
        input: Schema.Struct({}),
        output: Schema.Unknown,
        run: () => nextEvents('events', { types: ['task.state_changed'], after: 0, until: '2026-12-09T00:00:00.000Z' })
      })

      const woken = yield* testLoop(readOnce, {
        input: {},
        recordedEvents: [stateChanged(1)],
        journal: {
          activities: { 'next_events/events/1': waiting },
          deferreds: { 'next_events/events': journalSuccess({ type: 'task.state_changed', payload: {} }) }
        }
      })

      expect(woken.result).toEqual(Exit.succeed({ events: [stateChanged(1)], cursor: 1 }))

      const passed = yield* testLoop(readOnce, {
        input: {},
        recordedEvents: [stateChanged(1)],
        journal: {
          activities: { 'next_events/events/1': waiting },
          deferreds: timedOut === undefined ? {} : { 'next_events/events': timedOut }
        }
      })

      expect(timedOut).toBeDefined()
      expect(passed.result).toEqual(Exit.succeed({ events: [], cursor: 0 }))
    })
  )

  it.effect("keeps a read's further parts apart from a Step named like them", () =>
    Effect.gen(function* () {
      const cut = journalSuccess({ events: [stateChanged(1)], cursor: 1, more: true, through: 2 })
      const woken = journalSuccess({ type: 'task.state_changed', payload: {} })

      const twoReads = defineLoop({
        id: 'reader',
        title: 'Reader',
        agents: {},
        checkout: 'none',
        capabilities: [],
        input: Schema.Struct({}),
        output: Schema.Unknown,
        run: () =>
          Effect.gen(function* () {
            const read = { types: ['task.state_changed'], after: 0, until: '2026-12-09T00:00:00.000Z' }
            const events = yield* nextEvents('events', read)
            const more = yield* nextEvents('events:more:1', { ...read, after: 2 })
            const again = yield* nextEvents('events:again', { ...read, after: 2 })

            return { events, more, again }
          })
      })

      const ran = yield* testLoop(twoReads, {
        input: {},
        recordedEvents: [stateChanged(1), stateChanged(2), stateChanged(3)],
        journal: {
          activities: {
            'next_events/events/1': journalSuccess({ events: [], cursor: 0, waiting: true }),
            'next_events_again/events/1': cut
          },
          deferreds: { 'next_events/events': woken }
        }
      })

      expect(ran.result).toEqual(
        Exit.succeed({
          events: { events: [stateChanged(1), stateChanged(2)], cursor: 2 },
          more: { events: [stateChanged(3)], cursor: 3 },
          again: { events: [stateChanged(3)], cursor: 3 }
        })
      )
      expect(Object.keys(ran.journal.activities)).toEqual(
        expect.arrayContaining(['next_events_again_more/events/1/1', 'next_events/events:more:1/1'])
      )
    })
  )

  it.effect('reads on past a batch cut at its byte budget, each part its own journal entry, up to max', () =>
    Effect.gen(function* () {
      const readUpTo = (read: NextEvents) =>
        defineLoop({
          id: 'reader',
          title: 'Reader',
          agents: {},
          checkout: 'none',
          capabilities: [],
          input: Schema.Struct({}),
          output: Schema.Unknown,
          run: () => nextEvents('events', read)
        })

      const every = { types: ['task.state_changed'], after: 0 }

      const cut = {
        activities: { 'next_events/events/1': journalSuccess({ events: [stateChanged(1)], cursor: 1, more: true }) },
        deferreds: {}
      }

      const recordedEvents = [stateChanged(1), stateChanged(2), stateChanged(3)]
      const all = yield* testLoop(readUpTo(every), { input: {}, recordedEvents, journal: cut })

      expect(all.result).toEqual(
        Exit.succeed({ events: [stateChanged(1), stateChanged(2), stateChanged(3)], cursor: 3 })
      )
      expect(Object.keys(all.journal.activities)).toContain('next_events_more/events/1/1')

      const replayed = yield* testLoop(readUpTo(every), { input: {}, recordedEvents: [], journal: all.journal })

      expect(replayed.result).toEqual(all.result)

      const two = yield* testLoop(readUpTo({ ...every, max: 2 }), { input: {}, recordedEvents, journal: cut })

      expect(two.result).toEqual(Exit.succeed({ events: [stateChanged(1), stateChanged(2)], cursor: 2 }))
    })
  )

  it.effect('refuses a type no reader is registered for with UnsupportedEventType, before reading anything', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(reader(['task.state_changed', 'change_request.closed']), {
        input: {},
        recordedEvents: [stateChanged(1)]
      })

      expect(Exit.findErrorOption(ran.result)).toEqual(
        Option.some(new UnsupportedEventType({ eventType: 'change_request.closed' }))
      )
      expect(ran.activities).toEqual([])
    })
  )
})

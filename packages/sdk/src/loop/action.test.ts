import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { action, actionsOfJournal, defineLoop, testLoop } from './index'

const journaling = defineLoop({
  id: 'journaling',
  title: 'Journaling',
  agents: {},
  checkout: 'none',
  capabilities: [],
  input: Schema.Struct({}),
  output: Schema.Unknown,
  run: () =>
    action('started:mission-1', {
      v: 1,
      kind: 'child_started',
      subject: { type: 'mission', id: 'mission-1' },
      reason: 'Mission 1 became active'
    })
})

describe('action', () => {
  it.effect('journals a v1 entry of kind action that reads back, and replays it with its first time', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(journaling, { input: {} })

      expect(Exit.isSuccess(ran.result)).toBe(true)
      expect(ran.steps).toEqual([expect.objectContaining({ name: 'started:mission-1', kind: 'action' })])

      const [read] = actionsOfJournal(ran.journal.activities)

      expect(read).toEqual({
        step: 'started:mission-1',
        entry: {
          v: 1,
          at: expect.any(String),
          kind: 'child_started',
          subject: { type: 'mission', id: 'mission-1' },
          reason: 'Mission 1 became active'
        }
      })

      const replayed = yield* testLoop(journaling, { input: {}, journal: ran.journal })

      expect(replayed.activities).toEqual([])
      expect(actionsOfJournal(replayed.journal.activities)).toEqual([read])
    })
  )
})

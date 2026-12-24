import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { defineLoop, file, runFileRoom, testLoop } from './index'

const sizing = defineLoop({
  id: 'sizing',
  title: 'Sizing',
  input: Schema.Struct({}),
  output: Schema.Json,
  agents: {},
  checkout: 'none',
  capabilities: [],
  run: () => runFileRoom('room')
})

describe('runFileRoom', () => {
  it.effect('reads how many more Run Files the Run may keep, as a Step of its kind', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(sizing, { input: {}, hostSteps: { room: { files: 3 } } })

      expect(run.result).toEqual(Exit.succeed({ files: 3 }))
      expect(run.steps.map(step => `${step.kind} ${step.name}`)).toEqual(['run_file_room room'])
    })
  )

  it.effect('returns the journaled number on replay, though the Run now has other room', () =>
    Effect.gen(function* () {
      const first = yield* testLoop(sizing, { input: {}, hostSteps: { room: { files: 3 } } })
      const replayed = yield* testLoop(sizing, { input: {}, journal: first.journal, hostSteps: { room: { files: 0 } } })

      expect(replayed.activities).toEqual([])
      expect(replayed.result).toEqual(Exit.succeed({ files: 3 }))
    })
  )

  it.effect('answers the default limit of 200, less the files the test Run kept, when nothing is scripted', () =>
    Effect.gen(function* () {
      const keeping = defineLoop({
        id: 'keeping',
        title: 'Keeping',
        input: Schema.Struct({}),
        output: Schema.Json,
        agents: {},
        checkout: 'none',
        capabilities: [],
        run: () =>
          Effect.gen(function* () {
            const before = yield* runFileRoom('before')

            yield* file('one', { path: 'one.png' })
            yield* file('two', { path: 'two.png' })

            return { before, after: yield* runFileRoom('after') }
          })
      })

      expect((yield* testLoop(keeping, { input: {} })).result).toEqual(
        Exit.succeed({ before: { files: 200 }, after: { files: 198 } })
      )
    })
  )
})

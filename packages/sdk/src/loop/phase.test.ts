import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import {
  agent,
  defineLoop,
  phase,
  scriptedFailure,
  step,
  testLoop,
  type LoopJournal,
  type LoopServices,
  type TestLoopScript
} from '.'

const work = agent('worker')

const noted = (name: string) => work(name, { prompt: name, output: Schema.String })

const checked = step('checked', {
  payload: { round: Schema.Int },
  success: Schema.String,
  run: ({ round }) => phase('Check', noted('check'), { round, maxRounds: 3 })
})

const loopOf = <E>(run: () => Effect.Effect<string, E, LoopServices>) =>
  defineLoop({
    id: 'phased',
    version: '1.0.0',
    title: 'Phased',
    input: Schema.Struct({}),
    output: Schema.String,
    agents: { worker: 'worker' },
    capabilities: ['agent_work'],
    checkout: 'none',
    run
  })

const ran = <E>(run: () => Effect.Effect<string, E, LoopServices>, outputs: TestLoopScript['outputs']) =>
  testLoop(loopOf(run), { input: {}, outputs: outputs ?? {} })

const phases = (journal: LoopJournal) =>
  Object.entries(journal.activities).flatMap(([name, exit]) =>
    name.startsWith('phase') ? [[name, exit] as const] : []
  )

describe('phase', () => {
  it('journals its title on entry and how it ended on exit, once for each time it is entered', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* ran(
          () =>
            Effect.gen(function* () {
              yield* phase('Prepare', noted('prepare'))
              yield* checked({ round: 1 })

              return yield* checked({ round: 2 })
            }),
          { prepare: 'a', 'checked/check': 'b', 'checked#2/check': 'c' }
        )

        expect(run.result).toEqual(Exit.succeed('c'))
        expect(phases(run.journal)).toMatchObject([
          ['phase/Prepare/1', { value: { title: 'Prepare' } }],
          ['phase_end/Prepare/1', { value: { ok: true } }],
          ['phase/Check/1', { value: { title: 'Check', rounds: { round: 1, maxRounds: 3 } } }],
          ['phase_end/Check/1', { value: { ok: true } }],
          ['phase/Check#2/1', { value: { title: 'Check', rounds: { round: 2, maxRounds: 3 } } }],
          ['phase_end/Check#2/1', { value: { ok: true } }]
        ])
      })
    ))

  it('leaves the names of the Steps in it as they are, and is no Step of the Run', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* ran(() => phase('Prepare', noted('prepare')), { prepare: 'a' })

        expect(run.steps.map(taken => taken.name)).toEqual(['prepare'])
        expect(run.visits).toEqual([])
      })
    ))

  it('records that it failed and fails as what it holds does', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* ran(() => phase('Prepare', noted('prepare')), { prepare: scriptedFailure('no') })

        expect(Exit.isFailure(run.result)).toBe(true)
        expect(phases(run.journal)).toMatchObject([
          ['phase/Prepare/1', {}],
          ['phase_end/Prepare/1', { value: { ok: false } }]
        ])
      })
    ))

  it('replays from the journal as it ran', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const loop = loopOf(() => phase('Prepare', noted('prepare')))
        const live = yield* testLoop(loop, { input: {}, outputs: { prepare: 'a' } })
        const again = yield* testLoop(loop, { input: {}, outputs: {}, journal: live.journal })

        expect(again.result).toEqual(live.result)
        expect(again.activities).toEqual([])
        expect(again.journal).toEqual(live.journal)
      })
    ))

  it('is part of the phase around it', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* ran(() => phase('Outer', phase('Inner', noted('prepare'))), { prepare: 'a' })

        expect(phases(run.journal).map(([name]) => name)).toEqual(['phase/Outer/1', 'phase_end/Outer/1'])
      })
    ))

  it('marks nothing in a shared Step whose Loop entered no phase of its own', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* ran(() => checked({ round: 1 }), { 'checked/check': 'b' })

        expect(run.result).toEqual(Exit.succeed('b'))
        expect(phases(run.journal)).toEqual([])
      })
    ))
})

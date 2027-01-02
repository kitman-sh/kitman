import * as BunServices from '@effect/platform-bun/BunServices'
import { readOutlines } from '@kitman-sh/sdk/build'
import { testLoop, type LoopJournal, type VerifyResult } from '@kitman-sh/sdk/loop'
import { decodeJournalExit, isPhaseRecord, loopSteps, runGraph, runPhasesOf, type RunGraphStep } from '@kitman/core'
import { describe, expect, it, setDefaultTimeout } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import build from './build'

// A read of the Kit's outlines takes many times longer by the clock on a busy machine.
setDefaultTimeout(60_000)

const outlineOf = (loop: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path

    return (yield* readOutlines(path.resolve(import.meta.dir, '..'))).get(loop)
  }).pipe(Effect.provide(BunServices.layer))

const targetHead = 'a'.repeat(40)

const synced = { status: 'up_to_date', base: targetHead } as const

const checked = (revision: string, status: 'passed' | 'failed'): VerifyResult => ({
  revision,
  tree: `tree-${revision}`,
  passed: status === 'passed',
  checks: [
    {
      name: 'regression',
      command: 'bun test src/regression.test.ts',
      status,
      preExisting: false,
      durationMs: 1200,
      evidenceId: `evidence-${revision}`
    }
  ]
})

const reviewed = (blocking: boolean) => ({
  summary: 'Reviewed.',
  findings: blocking
    ? [
        {
          id: 'src/totals.ts:4',
          severity: 'blocker',
          file: 'src/totals.ts',
          line: 4,
          detail: 'The total drops its currency',
          seats: ['correctness']
        }
      ]
    : [],
  dropped: [],
  followUps: [],
  verdicts: [],
  blocking,
  artifactId: 'findings',
  scope: { met: true, unmet: [] }
})

/** Build, run to its second Review round and on to merge. */
const ran = (outcome: 'bug' | 'feature') =>
  testLoop(build, {
    context: { continuing: undefined },
    input: { words: 'Keep the currency of a total', outcome },
    outputs: {
      'reproduced/reproduce': {
        check: { name: 'regression', command: "bun run test:vitest src/regression.test.ts -t 'keeps its currency'" },
        summary: 'Added a failing test'
      },
      'implemented/implement': { title: 'Keep the currency', summary: 'Kept the currency', claims: [] },
      'rallied/reviewed/sync': synced,
      'rallied/reviewed#2/sync': synced,
      'rallied/fixed/fix': { summary: 'Fixed it', claims: [], rebuttals: [] }
    },
    verifications: {
      'reproduced/verify': checked('r0', 'failed'),
      'implemented/reproducing': checked('r1', 'passed'),
      'rallied/reviewed/verify': checked('r1', 'passed'),
      'rallied/fixed/reproducing': checked('r2', 'passed'),
      'rallied/reviewed#2/verify': checked('r2', 'passed')
    },
    children: {
      'rallied/reviewed/review': reviewed(true),
      'rallied/reviewed#2/review': reviewed(false),
      'landed/land': { status: 'merged', reason: 'Merged at m1', fixRounds: 0, replies: 0 }
    }
  })

const checksOf = Schema.is(Schema.Struct({ checks: Schema.Array(Schema.Struct({ status: Schema.String })) }))

/** The Run graph of a Run whose last journal entry so far is the launch `last`, an entry a second. */
const graphAt = (journal: LoopJournal, last: string) =>
  Effect.gen(function* () {
    const entries = Object.entries(journal.activities).map(([key, exit]) => ({
      name: key.slice(0, key.lastIndexOf('/')),
      exit
    }))

    const until = entries.findIndex(({ name }) => name === last)

    expect(until).toBeGreaterThan(0)

    const recorded = yield* Effect.forEach(entries.slice(0, until + 1), ({ name, exit }, second) =>
      Effect.map(decodeJournalExit(exit), decoded => ({
        name,
        at: new Date(Date.UTC(2026, 11, 1, 10, 0, second)).toISOString(),
        value: Exit.isSuccess(decoded) ? decoded.value : undefined
      }))
    )

    const steps = yield* Effect.forEach(
      recorded.filter(({ name }) => !isPhaseRecord(name)),
      ({ name, at, value }) =>
        Effect.gen(function* () {
          const [prefix = ''] = name.split('/')
          const step = name.slice(prefix.length + 1)
          const deferred = name === last ? undefined : journal.deferreds[name]
          const result = deferred === undefined ? undefined : yield* decodeJournalExit(deferred)
          const started = { id: name, name: step, startedAt: at }
          const reached = result === undefined ? started : { ...started, resolved: { at, ok: Exit.isSuccess(result) } }

          const made = ((): RunGraphStep => {
            switch (prefix) {
              case 'agent_work':
                return { ...reached, kind: 'agent', role: 'implementer', filesChanged: 3, attempts: [] }
              case 'sync':
                return { ...reached, kind: 'agent', attempts: [] }
              case 'verify': {
                const found = result !== undefined && Exit.isSuccess(result) ? result.value : undefined

                return {
                  ...reached,
                  kind: 'check',
                  ...(checksOf(found)
                    ? {
                        checks: {
                          passed: found.checks.filter(check => check.status === 'passed').length,
                          total: found.checks.length
                        }
                      }
                    : undefined)
                }
              }

              case 'call':
                return { ...reached, kind: 'child' }
              default:
                return { kind: 'activity', id: name, name, recordedAt: at, ok: true }
            }
          })()

          return { made, value }
        })
    )

    return runGraph(
      { status: 'running', output: null },
      steps.map(({ made }) => made),
      [],
      [],
      yield* outlineOf('build'),
      [],
      { phases: runPhasesOf(recorded) }
    )
  })

const secondReview = 'call/rallied/reviewed#2/review'

describe("the phases of a Build's Run", () => {
  it('reads as its Steps, with Review running a second time and Look and Land still to come, in the second Review round', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* ran('bug')

        expect(Exit.isSuccess(run.result)).toBe(true)

        const { steps, stepsSource } = yield* graphAt(run.journal, secondReview)

        expect(stepsSource).toBe('phases')
        expect(steps?.map(({ title, state, attempts, subline }) => ({ title, state, attempts, subline }))).toEqual([
          { title: 'Prepare', state: 'done', attempts: 1, subline: { kind: 'none' } },
          {
            title: 'Reproduce',
            state: 'done',
            attempts: 1,
            subline: { kind: 'agent', agent: 'implementer', filesChanged: 3 }
          },
          {
            title: 'Implement',
            state: 'done',
            attempts: 2,
            subline: { kind: 'agent', agent: 'implementer', filesChanged: 3 }
          },
          { title: 'Verify', state: 'done', attempts: 2, subline: { kind: 'checks', passed: 1, total: 1 } },
          { title: 'Look', state: 'waiting', attempts: 0, subline: { kind: 'none' } },
          { title: 'Review', state: 'running', attempts: 2, subline: { kind: 'review', round: 2, maxRounds: 3 } },
          { title: 'Land', state: 'upcoming', attempts: 0, subline: { kind: 'none' } }
        ])
      })
    ))

  it('leaves out Reproduce for a feature, whose branch is not taken, and names no Step by a path or a place', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* ran('feature')

        expect(Exit.isSuccess(run.result)).toBe(true)

        const titles = ((yield* graphAt(run.journal, secondReview)).steps ?? []).map(step => step.title)

        expect(titles).toEqual(['Prepare', 'Implement', 'Verify', 'Look', 'Review', 'Land'])
        expect(titles.filter(title => /[/#:]|\.ts/u.test(title))).toEqual([])
      })
    ))

  it('leaves out Reproduce for a feature from when `reproduced` finds nothing to prove', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* ran('feature')

        const statesAt = (last: string) =>
          Effect.map(graphAt(run.journal, last), ({ steps = [] }) => steps.map(({ title, state }) => [title, state]))

        expect(yield* statesAt('step/reproduced')).toEqual([
          ['Prepare', 'done'],
          ['Implement', 'waiting'],
          ['Verify', 'upcoming'],
          ['Look', 'upcoming'],
          ['Review', 'upcoming'],
          ['Land', 'upcoming']
        ])
        expect(yield* statesAt('phase/Implement')).toEqual([
          ['Prepare', 'done'],
          ['Implement', 'running'],
          ['Verify', 'waiting'],
          ['Look', 'upcoming'],
          ['Review', 'upcoming'],
          ['Land', 'upcoming']
        ])
      })
    ))

  it('declares phases for Build alone, though Hillclimb shares its rally', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const phased = ['build', 'hillclimb'].map(loop => outlineOf(loop))
        const [ofBuild, ofHillclimb] = yield* Effect.all(phased)

        expect(loopSteps(ofBuild ?? [])).toEqual({
          stepsSource: 'phases',
          steps: ['Prepare', 'Reproduce', 'Implement', 'Verify', 'Look', 'Review', 'Land'].map(title => ({ title }))
        })
        expect(loopSteps(ofHillclimb ?? []).stepsSource).toBe('outline')
      })
    ))
})

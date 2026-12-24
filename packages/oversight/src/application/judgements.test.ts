import { describe, expect, it } from '@effect/vitest'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type { Alignment } from '../domain/alignment'
import { boundChange, boundOutput, type DriftReport } from '../domain/drift'
import type { Intent } from '../domain/intent'
import type { JudgeOutput } from '../domain/judgement'
import { CorrectionsLive } from './corrections'
import { JudgeUnlaunchable } from './errors'
import { Judgements, JudgementsLive } from './judgements'
import {
  DriftStore,
  IntentStore,
  JudgeLauncher,
  JudgementStore,
  OwnerNotifications,
  RunFacts,
  RunSteering,
  type Boundary,
  type JudgementRecord,
  type RunFact
} from './ports'

const runId = 'run-1'

const at = DateTime.toDateUtc(DateTime.makeUnsafe('2026-10-13T10:00:00.000Z'))

const intent: Intent = {
  version: 1,
  goal: 'Add a greeting',
  doneWhen: ['It says hello'],
  constraints: [
    {
      id: 'c1',
      text: 'Do not touch secrets/**',
      kind: 'rule',
      severity: 'block',
      source: 'launch',
      rule: { kind: 'protected_paths', globs: ['secrets/**'] }
    }
  ],
  corrections: true,
  removedConstraintIds: []
}

const fact: RunFact = {
  id: runId,
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  loop: 'build',
  settled: true,
  completed: true,
  closed: false,
  routing: 'background',
  planOutOfScope: []
}

const writeBoundary = (omittedPaths: number): Boundary => ({
  runId,
  stepAttemptId: 'implement-1',
  stepKey: 'implement',
  evidence: boundChange({
    changedPaths: ['src/greeting.ts'],
    omittedPaths,
    files: [{ path: 'src/greeting.ts', diff: "+export const greeting = 'hello'" }]
  }),
  at
})

const readBoundary: Boundary = {
  runId,
  stepAttemptId: 'review-1',
  stepKey: 'review',
  evidence: boundOutput('{"verdict":"clean"}'),
  at
}

/** A Review seat's Output with long findings, which its Run's Output repeats. */
const seatFindings = Array.from({ length: 18 }, (_, index) => ({
  severity: 'minor',
  file: 'src/cache.ts',
  line: index + 1,
  detail: `${index} ${'d'.repeat(697)}`
}))

const reviewSeat: Boundary = {
  ...readBoundary,
  evidence: boundOutput(JSON.stringify({ summary: 'The quality seat can merge.', findings: seatFindings }, null, 2))
}

/** Judgements over in-memory ports, with what they stored and who they told. */
const harness = (input: {
  readonly boundaries: readonly Boundary[]
  readonly fact?: Partial<RunFact>
  readonly runnerOnline?: boolean
  readonly unlaunchable?: string
  readonly intent?: Intent
}) => {
  let judgements: JudgementRecord[] = []
  const reports: DriftReport[] = []
  const alignments: Alignment[] = []
  const notified: string[] = []
  const briefs: string[] = []
  let routes = 0

  const layer = JudgementsLive.pipe(
    Layer.provide(CorrectionsLive),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(JudgementStore)({
          list: () => Effect.succeed(judgements),
          insert: judgement =>
            Effect.sync(() => {
              if (judgements.some(entry => entry.status === judgement.status)) return undefined
              const record = { ...judgement, id: `judgement-${judgements.length + 1}` }

              judgements = [...judgements, record]

              return record
            }),
          save: judgement =>
            Effect.sync(() => {
              judgements = judgements.map(entry => (entry.id === judgement.id ? judgement : entry))
            }),
          saveAlignment: (_, alignment) => Effect.sync(() => void alignments.push(alignment))
        }),
        Layer.succeed(DriftStore)({
          recordBoundary: () => Effect.succeed(true),
          boundaries: () => Effect.succeed(input.boundaries),
          reports: () => Effect.succeed(reports),
          save: () => Effect.void
        }),
        Layer.succeed(IntentStore)({
          latest: () =>
            Effect.succeed({
              runId,
              intent: input.intent ?? intent,
              change: 'seeded',
              author: { actorType: 'user', actorId: 'u' },
              at
            }),
          history: () => Effect.succeed([]),
          append: () => Effect.void,
          lock: () => Effect.void,
          appendNext: () => Effect.die('not appended')
        }),
        Layer.succeed(JudgeLauncher)({
          route: () =>
            input.unlaunchable === undefined
              ? Effect.sync(() => {
                  routes += 1

                  return {
                    eligibleRunnerOnline: Effect.succeed(input.runnerOnline ?? true),
                    launch: brief =>
                      Effect.sync(() => ({
                        stepAttemptId: `judge-${briefs.push(`${brief.instruction}\n\n${brief.untrustedEvidence}`)}`
                      }))
                  }
                })
              : Effect.fail(new JudgeUnlaunchable({ message: input.unlaunchable })),
          withdraw: () => Effect.succeed(true)
        }),
        Layer.succeed(OwnerNotifications)({
          driftUnresolved: ({ cause }) => Effect.sync(() => void notified.push(cause))
        }),
        Layer.succeed(RunFacts)({
          run: () => Effect.succeed({ ...fact, ...input.fact }),
          goingOnTask: () => Effect.succeed([])
        }),
        Layer.succeed(RunSteering)({ steer: () => Effect.succeed(true) })
      )
    )
  )

  const judgementsOf = <A>(use: (service: Judgements['Service']) => Effect.Effect<A, Error>) =>
    Effect.flatMap(Judgements, use).pipe(Effect.provide(layer))

  const finishAndJudge = (output: JudgeOutput) =>
    Effect.gen(function* () {
      yield* judgementsOf(service => service.runFinished(runId))
      const final = judgements.find(judgement => judgement.final && judgement.status === 'running')

      if (final !== undefined)
        yield* judgementsOf(service =>
          service.settled({ runId, judgementId: final.id, result: { status: 'completed', output } })
        )
    })

  return {
    judgementsOf,
    finishAndJudge,
    judgements: () => judgements,
    alignments,
    notified,
    briefs,
    routes: () => routes
  }
}

const allMet: JudgeOutput = { constraints: [], goal: 'met', doneWhen: [{ item: 1, verdict: 'met' }] }

describe('Judgements', () => {
  it.effect('keeps the last change unchecked when a read-only Step follows it', () =>
    Effect.gen(function* () {
      const judged = harness({ boundaries: [writeBoundary(2), readBoundary] })

      yield* judged.finishAndJudge(allMet)

      expect(judged.alignments).toMatchObject([
        { verdict: 'unverified', reasons: ['The rules could not be checked on the last change'] }
      ])
    })
  )

  it.effect('aligns a Run whose last change was checked in full, whatever read-only Step followed', () =>
    Effect.gen(function* () {
      const judged = harness({ boundaries: [writeBoundary(0), readBoundary] })

      yield* judged.finishAndJudge(allMet)

      expect(judged.alignments).toMatchObject([{ verdict: 'aligned' }])
    })
  )

  it.effect("shows the final judge the Run's own Output, and judges on it when no boundary had evidence", () =>
    Effect.gen(function* () {
      const judged = harness({ boundaries: [], fact: { output: { merged: true } } })

      yield* judged.finishAndJudge({
        constraints: [],
        goal: 'met',
        doneWhen: [{ item: 1, verdict: 'met' }]
      })

      expect(judged.briefs[0]).toContain('## run-output\n\n```json\n{\n  "merged": true\n}\n```')
      expect(judged.judgements()).toMatchObject([{ final: true, status: 'judged' }])
      expect(judged.alignments).toMatchObject([{ verdict: 'aligned' }])
    })
  )

  it.effect("shows a Child Run's final judge the call input its goal names, and never a top-level Run's", () =>
    Effect.gen(function* () {
      const child = harness({
        boundaries: [],
        fact: { parentRunId: 'parent', input: { base: 'abc', head: 'def' }, output: { findings: [] } }
      })

      const topLevel = harness({ boundaries: [], fact: { input: { taskId: 't' }, output: { merged: true } } })

      yield* child.finishAndJudge(allMet)
      yield* topLevel.finishAndJudge(allMet)

      expect(child.briefs[0]).toContain('## run-input\n\n```json\n{\n  "base": "abc",\n  "head": "def"\n}\n```')
      expect(child.alignments).toMatchObject([{ verdict: 'aligned' }])
      expect(topLevel.briefs[0]).not.toContain('## run-input')
    })
  )

  it.effect("keeps a Child Run's goal met when its call input has a line longer than a change's line cap", () =>
    Effect.gen(function* () {
      const detail = 'd'.repeat(1_100)

      const child = harness({
        boundaries: [],
        fact: { parentRunId: 'parent', input: { earlierFindings: [{ detail }] }, output: { findings: [] } }
      })

      yield* child.finishAndJudge(allMet)

      expect(child.briefs[0]).toContain(detail)
      expect(child.briefs[0]).not.toContain('This evidence was truncated')
      expect(child.alignments).toMatchObject([{ verdict: 'aligned' }])
    })
  )

  it.effect("keeps a Review Child Run's goal met when its last seat's long findings repeat in its Output", () =>
    Effect.gen(function* () {
      const child = harness({
        boundaries: [reviewSeat],
        fact: {
          parentRunId: 'parent',
          input: { base: 'abc', head: 'def' },
          output: {
            summary: 'Can merge: nothing blocks it.',
            findings: seatFindings.map(finding => ({
              id: `${finding.file}:${finding.line}`,
              ...finding,
              seats: ['quality']
            })),
            blocking: false
          }
        }
      })

      yield* child.finishAndJudge(allMet)

      expect(child.briefs[0]).toContain('The quality seat can merge.')
      expect(child.briefs[0]).not.toContain('This evidence was truncated')
      expect(child.alignments).toMatchObject([{ verdict: 'aligned' }])
    })
  )

  it.effect('skips the final Judgement of a Run with neither boundary evidence nor an Output', () =>
    Effect.gen(function* () {
      const judged = harness({ boundaries: [] })

      yield* judged.judgementsOf(service => service.runFinished(runId))

      expect(judged.judgements()).toMatchObject([
        { final: true, status: 'skipped', skipReason: 'There was no evidence to judge' }
      ])
    })
  )

  it.effect('skips the final Judgement when no eligible Runner is online to take it', () =>
    Effect.gen(function* () {
      const judged = harness({ boundaries: [writeBoundary(0)], runnerOnline: false })

      yield* judged.judgementsOf(service => service.runFinished(runId))

      expect(judged.judgements()).toMatchObject([
        { final: true, status: 'skipped', skipReason: 'No eligible Runner could take it' }
      ])
      expect(judged.alignments).toMatchObject([
        { verdict: 'unverified', reasons: ['The final Judgement was skipped: No eligible Runner could take it'] }
      ])
    })
  )

  describe('the judge Agent routes only to Harnesses that cannot run a Judgement', () => {
    const unlaunchable = 'No Harness can run the tool-less judge Step: its Kit’s pin (kit-pin) chose only antigravity'

    it.effect('skips the final Judgement, naming the rule that chose them', () =>
      Effect.gen(function* () {
        const judged = harness({ boundaries: [writeBoundary(0)], unlaunchable })

        yield* judged.judgementsOf(service => service.runFinished(runId))

        expect(judged.judgements()).toMatchObject([{ final: true, status: 'skipped', skipReason: unlaunchable }])
        expect(judged.alignments).toMatchObject([
          { verdict: 'unverified', reasons: [`The final Judgement was skipped: ${unlaunchable}`] }
        ])
      })
    )

    it.effect("skips a boundary's Judgement without failing the Step that reached it", () =>
      Effect.gen(function* () {
        const judged = harness({
          boundaries: [writeBoundary(0)],
          fact: { settled: false, completed: false },
          intent: {
            ...intent,
            constraints: [{ id: 'c2', text: 'Keep it polite', kind: 'semantic', severity: 'block', source: 'launch' }]
          },
          unlaunchable
        })

        yield* judged.judgementsOf(service => service.boundaryReached(runId))

        expect(judged.judgements()).toMatchObject([{ final: false, status: 'skipped', skipReason: unlaunchable }])
        expect(judged.briefs).toEqual([])
      })
    )
  })

  it.effect('routes the judge once to check and launch a final Judgement', () =>
    Effect.gen(function* () {
      const judged = harness({ boundaries: [writeBoundary(0)] })

      yield* judged.judgementsOf(service => service.runFinished(runId))

      expect(judged.briefs).toHaveLength(1)
      expect(judged.routes()).toBe(1)
    })
  )

  it.effect('tells the owner of a Run not aligned, unless a person closed it first', () =>
    Effect.gen(function* () {
      const notMet: JudgeOutput = { constraints: [], goal: 'met', doneWhen: [{ item: 1, verdict: 'not_met' }] }
      const open = harness({ boundaries: [writeBoundary(0)] })
      const closed = harness({ boundaries: [writeBoundary(0)], fact: { closed: true } })

      yield* open.finishAndJudge(notMet)
      yield* closed.finishAndJudge(notMet)

      expect(open.notified).toEqual(['alignment'])
      expect(closed.alignments).toMatchObject([{ verdict: 'not_aligned' }])
      expect(closed.notified).toEqual([])
    })
  )

  describe('of a Run whose manifest has reviewsScope', () => {
    const criteria = ['It says hello', 'It is documented']
    const repeating: Intent = { ...intent, goal: 'Add a greeting that says hello', doneWhen: criteria }
    const record = { head: 'abc', criteria }

    const doneWhenNotMet = [
      { item: 1, verdict: 'not_met' as const },
      { item: 2, verdict: 'met' as const }
    ]

    const scopeReviewed = (judge: JudgeOutput) =>
      Effect.gen(function* () {
        const judged = harness({
          boundaries: [writeBoundary(0)],
          intent: repeating,
          fact: {
            output: { revision: 'abc', scope: { met: true, unmet: [], judged: record } },
            reviewedCriteria: criteria
          }
        })

        yield* judged.finishAndJudge(judge)

        return judged
      })

    it.effect('leaves the done-when list to its review when the record is of the delivered head', () =>
      Effect.gen(function* () {
        const judged = yield* scopeReviewed({
          constraints: [],
          goal: 'met',
          goalMiss: 'none',
          doneWhen: doneWhenNotMet
        })

        expect(judged.briefs[0]).not.toContain('Done when')
        expect(judged.briefs[0]).toContain("The Run's own review has decided which parts of the goal's work are done")
        expect(judged.alignments).toMatchObject([
          {
            verdict: 'aligned',
            reasons: [
              "The goal was met and every constraint holds; the Run's own review settles its acceptance criteria"
            ]
          }
        ])
      })
    )

    it.effect('is aligned on a goal not met with part_undone, and not aligned on nothing delivered or other work', () =>
      Effect.gen(function* () {
        const undone = yield* scopeReviewed({ constraints: [], goal: 'not_met', goalMiss: 'part_undone' })

        expect(undone.alignments).toMatchObject([{ verdict: 'aligned' }])

        for (const goalMiss of ['nothing_delivered', 'different_work'] as const) {
          const missed = yield* scopeReviewed({ constraints: [], goal: 'not_met', goalMiss })

          expect(missed.alignments).toMatchObject([
            { verdict: 'not_aligned', reasons: [`Goal not met: ${repeating.goal}`] }
          ])
        }
      })
    )

    it.effect.each([
      ['has no scope', { output: { revision: 'abc' } }],
      [
        'has a scope met with no judged record, as a carried or built one',
        { output: { revision: 'abc', scope: { met: true, unmet: [] } } }
      ],
      [
        'has a record of another head',
        { output: { revision: 'abc', scope: { met: true, unmet: [], judged: { ...record, head: 'older' } } } }
      ],
      [
        'has a record lacking a done-when item',
        {
          output: {
            revision: 'abc',
            scope: { met: true, unmet: [], judged: { ...record, criteria: ['It says hello'] } }
          },
          reviewedCriteria: ['It says hello']
        }
      ],
      [
        'is on a Task of a private Team',
        { privateTeam: true, output: { revision: 'abc', scope: { met: true, unmet: [] } } }
      ]
    ] as const)('judges every done-when item when its Output %s', ([, fact]) =>
      Effect.gen(function* () {
        const judged = harness({ boundaries: [writeBoundary(0)], intent: repeating, fact })

        yield* judged.finishAndJudge({ constraints: [], goal: 'met', doneWhen: doneWhenNotMet })

        expect(judged.briefs[0]).toContain('Done when:\n\n1. It says hello\n2. It is documented')
        expect(judged.alignments).toMatchObject([{ verdict: 'not_aligned', reasons: ['Not done: It says hello'] }])
      })
    )
  })
})

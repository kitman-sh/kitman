import { describe, expect, it } from '@effect/vitest'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { boundChange, type DriftReport } from '../domain/drift'
import type { Intent } from '../domain/intent'
import { CorrectionsLive } from './corrections'
import { Drift, DriftLive } from './drift'
import {
  DriftStore,
  IntentStore,
  JudgementStore,
  OwnerNotifications,
  RunFacts,
  RunSteering,
  type RunFact
} from './ports'

const runId = 'run-1'

const at = DateTime.toDateUtc(DateTime.makeUnsafe('2026-10-13T10:00:00.000Z'))

const intent = (corrections: boolean): Intent => ({
  version: 1,
  goal: 'Add a greeting',
  doneWhen: [],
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
  corrections,
  removedConstraintIds: []
})

const fact: RunFact = {
  id: runId,
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  loop: 'build',
  settled: false,
  completed: false,
  closed: false,
  routing: 'background',
  planOutOfScope: []
}

/** Drift over in-memory ports, with the steers it sent and who it told. */
const harness = (input: {
  readonly fact?: Partial<RunFact>
  readonly corrections?: boolean
  readonly steerable?: boolean
}) => {
  const reports = new Map<string, DriftReport>()
  const steers: { readonly runId: string; readonly text: string; readonly idempotencyKey: string }[] = []
  const notified: string[] = []

  const layer = DriftLive.pipe(
    Layer.provide(CorrectionsLive),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(DriftStore)({
          recordBoundary: () => Effect.succeed(true),
          boundaries: () => Effect.succeed([]),
          reports: () => Effect.sync(() => [...reports.values()]),
          save: (_, report) => Effect.sync(() => void reports.set(report.constraintId, report))
        }),
        Layer.succeed(IntentStore)({
          latest: () =>
            Effect.succeed({
              runId,
              intent: intent(input.corrections ?? true),
              change: 'seeded',
              author: { actorType: 'user', actorId: 'u' },
              at
            }),
          history: () => Effect.succeed([]),
          append: () => Effect.void,
          lock: () => Effect.void,
          appendNext: () => Effect.die('not appended')
        }),
        Layer.succeed(JudgementStore)({
          list: () => Effect.succeed([]),
          insert: () => Effect.undefined,
          save: () => Effect.void,
          saveAlignment: () => Effect.void
        }),
        Layer.succeed(OwnerNotifications)({
          driftUnresolved: ({ cause, shown }) => Effect.sync(() => void notified.push(`${cause}: ${shown}`))
        }),
        Layer.succeed(RunFacts)({
          run: () => Effect.succeed({ ...fact, ...input.fact }),
          goingOnTask: () => Effect.succeed([])
        }),
        Layer.succeed(RunSteering)({
          steer: steer => Effect.sync(() => (input.steerable === false ? false : (steers.push(steer), true)))
        })
      )
    )
  )

  let boundaries = 0

  const boundary = (...changedPaths: string[]) =>
    Effect.flatMap(Drift, drift =>
      drift.boundaryReached({
        runId,
        stepAttemptId: `step-${++boundaries}`,
        stepKey: `step:${boundaries}`,
        evidence: boundChange({ changedPaths, files: [] })
      })
    ).pipe(Effect.provide(layer))

  return { boundary, report: () => reports.get('c1'), steers, notified }
}

const statuses = (report: DriftReport | undefined) => report?.history.map(entry => entry.status)

describe('Corrections at a boundary', () => {
  it.effect('steers a background Run once per breach, twice at most, then escalates to its owner once', () =>
    Effect.gen(function* () {
      const run = harness({})

      yield* run.boundary('secrets/a.txt')

      expect(run.steers).toEqual([
        {
          runId,
          text: 'Kitman oversight: this Run breaches a constraint of its Intent. Constraint (block): "Do not touch secrets/**". Cited: secrets/a.txt. Fix it, or stop and say in your Output why it cannot be fixed.',
          idempotencyKey: 'correction:c1:1'
        }
      ])
      expect(run.report()?.status).toBe('correction_sent')

      yield* run.boundary('secrets/a.txt')
      yield* run.boundary('secrets/a.txt')
      yield* run.boundary('secrets/a.txt')

      expect(run.steers.map(steer => steer.idempotencyKey)).toEqual(['correction:c1:1', 'correction:c1:2'])
      expect(statuses(run.report())).toEqual(['open', 'correction_sent', 'correction_sent', 'escalated'])
      expect(run.notified).toEqual(['c1: Do not touch secrets/**'])
    })
  )

  it.effect('verifies a corrected report once a later boundary no longer breaches', () =>
    Effect.gen(function* () {
      const run = harness({})

      yield* run.boundary('secrets/a.txt')
      yield* run.boundary('GREETING.md')

      expect(statuses(run.report())).toEqual(['open', 'correction_sent', 'verified'])
      expect(run.notified).toEqual([])
    })
  )

  it.effect('never steers a foreground Run, and escalates at once', () =>
    Effect.gen(function* () {
      const run = harness({ fact: { routing: 'foreground' } })

      yield* run.boundary('secrets/a.txt')

      expect(run.steers).toEqual([])
      expect(statuses(run.report())).toEqual(['open', 'escalated'])
      expect(run.notified).toEqual(['c1: Do not touch secrets/**'])
    })
  )

  it.effect('escalates at once with corrections switched off', () =>
    Effect.gen(function* () {
      const run = harness({ corrections: false })

      yield* run.boundary('secrets/a.txt')

      expect(run.steers).toEqual([])
      expect(statuses(run.report())).toEqual(['open', 'escalated'])
    })
  )

  it.effect('leaves the report open when the Run cannot be steered', () =>
    Effect.gen(function* () {
      const run = harness({ steerable: false })

      yield* run.boundary('secrets/a.txt')

      expect(statuses(run.report())).toEqual(['open'])
      expect(run.notified).toEqual([])
    })
  )

  it.effect('escalates on a closed Run without telling anyone', () =>
    Effect.gen(function* () {
      const run = harness({ fact: { routing: 'foreground', closed: true } })

      yield* run.boundary('secrets/a.txt')

      expect(run.report()?.status).toBe('escalated')
      expect(run.notified).toEqual([])
    })
  )
})

import * as Context from 'effect/Context'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { correctionsSent, correctionText, decideCorrections, escalate, recordCorrection } from '../domain/correction'
import { isUnresolved, type DriftReport } from '../domain/drift'
import type { Citation } from '../domain/judgement'
import type { RunNotFound } from './errors'
import {
  DriftStore,
  IntentStore,
  OwnerNotifications,
  RunFacts,
  RunSteering,
  type IntentRecord,
  type RunFact
} from './ports'

/** A constraint a check found breached, with what it cited. */
export type Found = { readonly constraintId: string; readonly citations: readonly Citation[] }

/** The Run's Intent and facts as the caller already read them in this operation. */
export type Known = {
  readonly intent: Effect.Effect<IntentRecord['intent'] | undefined, Error>
  readonly run: Effect.Effect<RunFact, RunNotFound | Error>
}

const makeCorrections = Effect.gen(function* () {
  const drift = yield* DriftStore
  const intents = yield* IntentStore
  const facts = yield* RunFacts
  const steering = yield* RunSteering
  const notifications = yield* OwnerNotifications
  const now = Effect.map(DateTime.now, DateTime.toDateUtc)

  const read = (runId: string): Known => ({
    intent: Effect.map(intents.latest(runId), latest => latest?.intent),
    run: facts.run(runId)
  })

  const settle = Effect.fn('Corrections.settle')(function* (
    runId: string,
    moment: 'boundary' | 'finish',
    found: (report: DriftReport) => Found | undefined,
    known: Known
  ) {
    const intent = yield* known.intent

    if (intent === undefined) return
    const run = yield* known.run
    const at = yield* now

    const { correct, escalate: escalated } = decideCorrections({
      reports: (yield* drift.reports(runId)).filter(report => found(report) !== undefined),
      corrections: intent.corrections,
      routing: run.routing,
      moment
    })

    for (const report of correct) {
      const sent = yield* steering.steer({
        runId,
        text: correctionText(report, found(report)?.citations ?? []),
        idempotencyKey: `correction:${report.constraintId}:${correctionsSent(report) + 1}`
      })

      if (sent) yield* drift.save(runId, recordCorrection(report, at))
    }

    for (const report of escalated) {
      yield* drift.save(runId, escalate(report, at))

      if (!run.closed)
        yield* notifications.driftUnresolved({ runId, cause: report.constraintId, shown: report.constraintText })
    }
  })

  /** A boundary's breaches: each is corrected, at most twice per constraint, or escalated to the Delivery Owner. */
  const boundaryChecked = (runId: string, found: readonly Found[], known = read(runId)) =>
    settle(runId, 'boundary', report => found.find(entry => entry.constraintId === report.constraintId), known)

  /** A completed Run's unresolved reports escalate: no later Step could act on a Correction. */
  const runFinished = (runId: string, known = read(runId)) =>
    settle(
      runId,
      'finish',
      report =>
        isUnresolved(report)
          ? { constraintId: report.constraintId, citations: report.citedPaths.map(path => ({ path })) }
          : undefined,
      known
    )

  return { boundaryChecked, runFinished }
})

export class Corrections extends Context.Service<Corrections, Effect.Success<typeof makeCorrections>>()(
  'oversight/Corrections'
) {}

export const CorrectionsLive = Layer.effect(Corrections, makeCorrections)

import * as Context from 'effect/Context'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { checkRules, dismissReport, settleRuleReports, type Evidence } from '../domain/drift'
import { Corrections } from './corrections'
import { DriftReportNotFound, NotDeliveryOwner } from './errors'
import { DriftStore, IntentStore, JudgementStore, RunFacts, type IntentAuthor } from './ports'

/** A boundary's evidence, or why there is none. */
export type BoundaryEvidence = { readonly evidence: Evidence } | { readonly uncheckedReason: string }

const makeDrift = Effect.gen(function* () {
  const store = yield* DriftStore
  const intents = yield* IntentStore
  const facts = yield* RunFacts
  const judgements = yield* JudgementStore
  const corrections = yield* Corrections
  const now = Effect.map(DateTime.now, DateTime.toDateUtc)

  /**
   * Records an accepted agent Step's or a pushed command's boundary and checks the Run's rules against its change, with
   * no model, correcting or escalating what they find. True when the boundary is new and has evidence to judge.
   */
  const boundaryReached = Effect.fn('Drift.boundaryReached')(function* (
    input: { readonly runId: string; readonly stepAttemptId: string; readonly stepKey: string } & BoundaryEvidence
  ) {
    const at = yield* now
    const intent = (yield* intents.latest(input.runId))?.intent

    const recorded = yield* store.recordBoundary({
      runId: input.runId,
      stepAttemptId: input.stepAttemptId,
      stepKey: input.stepKey,
      ...(intent === undefined ? undefined : { intentVersion: intent.version }),
      ...('evidence' in input ? { evidence: input.evidence } : { uncheckedReason: input.uncheckedReason }),
      at
    })

    if (!recorded || intent === undefined || !('evidence' in input)) return false

    if (input.evidence.kind === 'change') {
      const changed = settleRuleReports({
        reports: yield* store.reports(input.runId),
        intent,
        evidence: input.evidence,
        at
      })

      yield* Effect.forEach(changed, report => store.save(input.runId, report), { discard: true })

      const rules = intent.constraints.filter(constraint => constraint.kind === 'rule')

      yield* corrections.boundaryChecked(
        input.runId,
        checkRules(rules, input.evidence.changedPaths).map(breach => ({
          constraintId: breach.constraint.id,
          citations: breach.citedPaths.map(path => ({ path }))
        }))
      )
    }

    return true
  })

  const dismiss = Effect.fn('Drift.dismiss')(function* (input: {
    readonly runId: string
    readonly constraintId: string
    readonly reason: string
    readonly author: IntentAuthor
    /** The person asking, or the person a delegated agent acts for. */
    readonly userId: string
  }) {
    const run = yield* facts.run(input.runId)

    if (run.deliveryOwnerUserId !== input.userId)
      return yield* new NotDeliveryOwner({ message: "Only the Run's Delivery Owner dismisses its Drift Reports" })
    const report = (yield* store.reports(run.id)).find(existing => existing.constraintId === input.constraintId)

    if (report === undefined)
      return yield* new DriftReportNotFound({ message: `The Run has no Drift Report on ${input.constraintId}` })

    const dismissed = yield* Effect.fromResult(
      dismissReport(report, { reason: input.reason, actor: input.author, at: yield* now })
    )

    yield* store.save(run.id, dismissed)

    return dismissed
  })

  const drift = Effect.fn('Drift.drift')(function* (runId: string) {
    const run = yield* facts.run(runId)

    return {
      reports: yield* store.reports(run.id),
      boundaries: yield* store.boundaries(run.id),
      judgements: yield* judgements.list(run.id)
    }
  })

  return { boundaryReached, dismiss, drift }
})

export class Drift extends Context.Service<Drift, Effect.Success<typeof makeDrift>>()('oversight/Drift') {}

export const DriftLive = Layer.effect(Drift, makeDrift)

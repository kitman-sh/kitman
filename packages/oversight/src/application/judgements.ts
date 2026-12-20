import * as Context from 'effect/Context'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import { deriveAlignment, type FinalJudgement } from '../domain/alignment'
import { settleRuleReports, type OutputEvidence } from '../domain/drift'
import type { Intent } from '../domain/intent'
import { Corrections, type Known } from './corrections'
import { JudgeUnlaunchable } from './errors'
import {
  judgeBrief,
  JudgeOutput,
  isScopeReviewed,
  needsFinalJudgement,
  readJudgement,
  renderEvidence,
  semanticConstraints,
  settleSemanticReports
} from '../domain/judgement'
import {
  DriftStore,
  IntentStore,
  JudgeLauncher,
  JudgementStore,
  OwnerNotifications,
  RunFacts,
  type Boundary,
  type JudgementRecord,
  type RunFact
} from './ports'

/** How a judge StepAttempt ended. */
export type JudgeResult =
  | { readonly status: 'completed'; readonly output: unknown }
  | { readonly status: 'failed' | 'canceled'; readonly reason: string }

const unclaimed = 'No eligible Runner claimed it before the Run settled'

const untakeable = 'No eligible Runner could take it'

const decodeOutput = Schema.decodeUnknownResult(JudgeOutput)

/** Whole, not line-capped: renderEvidence cuts it to the judge's budget and says when it did. */
const wholeOutput = (text: string): OutputEvidence => ({ kind: 'output', text, truncated: false })

/** A top-level Run whose own review settles its done-when list, so the final Judgement leaves it out. */
const scopeReviewedOf = (run: RunFact, intent: Intent, final: boolean) =>
  final && run.parentRunId === undefined && isScopeReviewed(intent, run.reviewedCriteria)

/** A final Judgement also reads the Run's own Output and, for a Child Run, the call input its goal names. */
const runPartsOf = (run: RunFact, final: boolean) =>
  final
    ? {
        ...(run.parentRunId === undefined || run.input === undefined
          ? undefined
          : { runInput: wholeOutput(JSON.stringify(run.input, null, 2)) }),
        ...(run.output === undefined ? undefined : { runOutput: wholeOutput(JSON.stringify(run.output, null, 2)) })
      }
    : {}

const makeJudgements = Effect.gen(function* () {
  const store = yield* JudgementStore
  const drift = yield* DriftStore
  const intents = yield* IntentStore
  const launcher = yield* JudgeLauncher
  const notifications = yield* OwnerNotifications
  const facts = yield* RunFacts
  const corrections = yield* Corrections
  const now = Effect.map(DateTime.now, DateTime.toDateUtc)

  /** One operation's reads of a Run's Intent, facts and boundaries, which nothing here writes, made once each. */
  interface Reads extends Known {
    readonly boundaries: Effect.Effect<readonly Boundary[], Error>
  }

  const readsOf = (runId: string) =>
    Effect.all({
      intent: Effect.cached(Effect.map(intents.latest(runId), latest => latest?.intent)),
      run: Effect.cached(facts.run(runId)),
      boundaries: Effect.cached(drift.boundaries(runId))
    }) satisfies Effect.Effect<Reads>

  /**
   * Derives the completed Run's Alignment and stores it; a top-level Run not aligned tells its owner. Reports still
   * unresolved escalate.
   */
  const align = Effect.fn('Judgements.align')(function* (runId: string, judgement: FinalJudgement, reads: Reads) {
    const intent = yield* reads.intent

    if (intent === undefined) return
    yield* corrections.runFinished(runId, reads)

    // Only a write boundary records a change or why it has none; a read-only Step after it changes nothing.
    const lastWrite = (yield* reads.boundaries).findLast(
      boundary => boundary.uncheckedReason !== undefined || boundary.evidence?.kind === 'change'
    )

    const rulesChecked =
      lastWrite === undefined || (lastWrite.evidence?.kind === 'change' && lastWrite.evidence.omittedPaths === 0)

    const { verdict, reasons } = deriveAlignment({
      intent,
      reports: yield* drift.reports(runId),
      rulesChecked,
      judgement
    })

    yield* store.saveAlignment(runId, {
      verdict,
      reasons: [...reasons],
      intentVersion: intent.version,
      judgedAt: yield* now
    })

    const run = yield* reads.run

    // A Child Run reports to its parent, as its finish does; a Run a person closed notifies nobody.
    if (verdict === 'not_aligned' && run.parentRunId === undefined && !run.closed)
      yield* notifications.driftUnresolved({ runId, cause: 'alignment' })
  })

  const skip = Effect.fn('Judgements.skip')(function* (judgement: JudgementRecord, reason: string, reads: Reads) {
    yield* store.save({ ...judgement, status: 'skipped', skipReason: reason, settledAt: yield* now })

    if (judgement.final) yield* align(judgement.runId, { kind: 'skipped', reason }, reads)
  })

  /** Launches a Judgement on the Run's newest evidence, or skips it, saying why, when no Harness can run it. */
  const start = (judgement: JudgementRecord, reads: Reads) =>
    launch(judgement, reads).pipe(
      Effect.catchIf(Schema.is(JudgeUnlaunchable), unlaunchable => skip(judgement, unlaunchable.message, reads))
    )

  const launch = Effect.fn('Judgements.launch')(function* (judgement: JudgementRecord, reads: Reads) {
    const intent = yield* reads.intent
    const boundary = (yield* reads.boundaries).findLast(entry => entry.evidence !== undefined)
    const run = yield* reads.run
    const runParts = runPartsOf(run, judgement.final)

    if (intent === undefined || (boundary?.evidence === undefined && runParts.runOutput === undefined))
      return yield* skip(judgement, 'There was no evidence to judge', reads)

    // The Run has settled, so nothing later would skip a final Judgement no Runner can take.
    if (judgement.final && !(yield* launcher.eligibleRunnerOnline(judgement.runId)))
      return yield* skip(judgement, untakeable, reads)

    const brief = judgeBrief({
      intent,
      ...(boundary?.evidence === undefined ? undefined : { evidence: boundary.evidence }),
      ...runParts,
      final: judgement.final,
      scopeReviewed: scopeReviewedOf(run, intent, judgement.final)
    })

    const { stepAttemptId } = yield* launcher.launch({
      runId: judgement.runId,
      judgementId: judgement.id,
      instruction: brief.instruction,
      untrustedEvidence: brief.evidence,
      outputSchema: brief.outputSchema
    })

    yield* store.save({
      ...judgement,
      status: 'running',
      stepAttemptId,
      ...(boundary === undefined ? undefined : { boundaryStepAttemptId: boundary.stepAttemptId }),
      intentVersion: intent.version
    })
  })

  /** Starts the waiting Judgement once none runs; one waiting on a Run that settled otherwise is skipped. */
  const next = Effect.fn('Judgements.next')(function* (runId: string, reads: Reads) {
    const queued = (yield* store.list(runId)).find(judgement => judgement.status === 'queued')

    if (queued === undefined) return
    const run = yield* reads.run

    if (queued.final || !run.settled) return yield* start(queued, reads)

    yield* skip(queued, 'The Run settled before it was judged', reads)
  })

  /** One Judgement runs and one waits per Run; the waiting one judges the newest evidence when it starts. */
  const request = Effect.fn('Judgements.request')(function* (runId: string, final: boolean, reads: Reads) {
    const at = yield* now
    const judgements = yield* store.list(runId)
    const queued = judgements.find(judgement => judgement.status === 'queued')

    if (!judgements.some(judgement => judgement.status === 'running')) {
      const running =
        queued === undefined
          ? yield* store.insert({ runId, final, status: 'running', createdAt: at })
          : { ...queued, final: queued.final || final }

      if (running !== undefined) return yield* start(running, reads)
    }

    if (queued === undefined) yield* store.insert({ runId, final, status: 'queued', createdAt: at })
    else if (final && !queued.final) yield* store.save({ ...queued, final: true })
  })

  /** A boundary's evidence is judged when the Intent has semantic constraints. */
  const boundaryReached = Effect.fn('Judgements.boundaryReached')(function* (runId: string) {
    const reads = yield* readsOf(runId)
    const intent = yield* reads.intent

    if (intent !== undefined && semanticConstraints(intent).length > 0) yield* request(runId, false, reads)
  })

  /** Reads a judge StepAttempt's Output into verdicts, and judges the next boundary waiting. */
  const settled = Effect.fn('Judgements.settled')(function* (input: {
    readonly runId: string
    readonly judgementId: string
    readonly result: JudgeResult
  }) {
    const { result } = input
    const judgement = (yield* store.list(input.runId)).find(entry => entry.id === input.judgementId)

    if (judgement?.status !== 'running') return

    const output = result.status === 'completed' ? decodeOutput(result.output) : undefined
    const reads = yield* readsOf(judgement.runId)
    const intent = yield* reads.intent
    const run = yield* reads.run

    const evidence = (yield* reads.boundaries).find(
      boundary => boundary.stepAttemptId === judgement.boundaryStepAttemptId
    )?.evidence

    const judged = {
      ...(evidence === undefined ? undefined : { evidence }),
      ...runPartsOf(run, judgement.final)
    }

    if (result.status !== 'completed') yield* skip(judgement, result.reason, reads)
    else if (
      output === undefined ||
      Result.isFailure(output) ||
      intent === undefined ||
      (judged.evidence === undefined && judged.runOutput === undefined)
    )
      yield* skip(judgement, 'Its Output could not be read', reads)
    else {
      const at = yield* now

      const reading = readJudgement({
        ...judged,
        intent,
        output: output.success,
        final: judgement.final,
        scopeReviewed: scopeReviewedOf(run, intent, judgement.final)
      })

      const changed = settleSemanticReports({
        reports: yield* drift.reports(judgement.runId),
        intent,
        reading,
        truncated: renderEvidence(judged).truncated,
        at
      })

      yield* Effect.forEach(changed, report => drift.save(judgement.runId, report), { discard: true })
      yield* store.save({ ...judgement, status: 'judged', reading, settledAt: at })

      if (judgement.final) yield* align(judgement.runId, { kind: 'judged', reading }, reads)
      else
        yield* corrections.boundaryChecked(
          judgement.runId,
          reading.constraints.filter(entry => entry.verdict === 'breached'),
          reads
        )
    }

    yield* next(judgement.runId, reads)
  })

  /** Withdraws the running Judgement when no Runner holds it; true when none runs any more. */
  const withdrawRunning = Effect.fn('Judgements.withdrawRunning')(function* (runId: string, reads: Reads) {
    const running = (yield* store.list(runId)).find(judgement => judgement.status === 'running')

    if (running === undefined) return true

    if (running.stepAttemptId !== undefined && !(yield* launcher.withdraw(running.stepAttemptId, unclaimed)))
      return false

    yield* skip(running, unclaimed, reads)

    return true
  })

  /** A completed Run: the rules on its last change, then one final Judgement, or the rules alone. */
  const runFinished = Effect.fn('Judgements.runFinished')(function* (runId: string) {
    yield* intents.lock(runId)
    const reads = yield* readsOf(runId)
    const intent = yield* reads.intent

    if (intent === undefined) return
    const lastChange = (yield* reads.boundaries).findLast(boundary => boundary.evidence?.kind === 'change')

    if (lastChange?.evidence?.kind === 'change') {
      const changed = settleRuleReports({
        reports: yield* drift.reports(runId),
        intent,
        evidence: lastChange.evidence,
        at: yield* now
      })

      yield* Effect.forEach(changed, report => drift.save(runId, report), { discard: true })
    }

    if (!needsFinalJudgement(intent)) return yield* align(runId, { kind: 'rules_only' }, reads)

    yield* withdrawRunning(runId, reads)
    yield* request(runId, true, reads)
  })

  /** A Run that failed or was stopped gets no Alignment; what waits on a Runner is skipped. */
  const runSettled = Effect.fn('Judgements.runSettled')(function* (runId: string) {
    yield* intents.lock(runId)
    const reads = yield* readsOf(runId)

    if (!(yield* withdrawRunning(runId, reads))) return
    const queued = (yield* store.list(runId)).find(judgement => judgement.status === 'queued')

    if (queued !== undefined) yield* skip(queued, 'The Run settled before it was judged', reads)
  })

  return { boundaryReached, settled, runFinished, runSettled, list: store.list }
})

export class Judgements extends Context.Service<Judgements, Effect.Success<typeof makeJudgements>>()(
  'oversight/Judgements'
) {}

export const JudgementsLive = Layer.effect(Judgements, makeJudgements)

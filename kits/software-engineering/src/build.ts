import {
  type CalledLoop,
  defineLoop,
  deliveryBase,
  evidenceGate,
  failsOn,
  isBlocking,
  type LoopOutcome,
  runContext,
  testsNotRunReasons,
  writeBack
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { BuildInput, BuildOutput, type Built, type ChangeBuilt, type CriterionAnswer } from './build-schemas'
import { brokenChecks, changeRequestBody, codeFindings, unsettledItems } from './change-request-body'
import { epicOf, ownDeliveryTarget } from './delivery'
import { implemented, proofsOf, type Implemented } from './implemented'
import { landed } from './landed'
import { opened } from './opened'
import { caseOf, inCase, listedCases, outOfScopeLines } from './out-of-scope'
import { rallied, type Unchanged } from './rallied'
import { reproduced } from './reproduced'
import review from './review'
import type { ReviewedScope } from './reviewed-scope'
import shepherd from './shepherd'
import { BuildBlocked, standing } from './standing'
import { SuggestedCheck } from './suggested-check'

export { BuildInput, BuildOutput, SuggestedCheck }

export class BuildTargetMissing extends Schema.TaggedError<BuildTargetMissing>()('BuildTargetMissing', {
  message: Schema.String
}) {}

/** Build cannot prove a gain: Hillclimb commits a benchmark first and measures each change against it. */
export class BuildOutcomeRefused extends Schema.TaggedError<BuildOutcomeRefused>()('BuildOutcomeRefused', {
  message: Schema.String
}) {}

type Input = typeof BuildInput.Type

type Built = typeof Built.Type

const answerLine = (answer: CriterionAnswer, cases: readonly string[]) => {
  const line = `${answer.criterion}: ${answer.status.replaceAll('_', ' ')}, ${answer.detail}`
  const item = answer.status === 'not_met' ? caseOf(cases, answer) : undefined

  return item === undefined ? line : `${line} (proposed Out of scope: ${item})`
}

/** Only the last review, judging the head that ships, settles a criterion; a Task without a list keeps every one unsettled. */
const reviewedAs = (criterion: string, cases: readonly string[], scope: ReviewedScope | undefined) => {
  if (cases.length === 0 || scope === undefined) return undefined
  const judged = scope.criteria?.find(entry => entry.criterion === criterion)

  if (judged?.status === 'open' || scope.unmet.includes(criterion)) return { status: 'open' } as const

  if (judged?.status === 'met') return { status: 'met' } as const

  if (judged?.status === 'reported' || scope.reported?.includes(criterion)) return { status: 'reported' } as const

  const item = judged?.item ?? scope.outOfScope?.find(entry => entry.part === criterion)?.item

  return item !== undefined && cases.includes(item) ? ({ status: 'out_of_scope', item } as const) : undefined
}

/** A criterion as the ChangeRequest reports it: the review's judgement, with the implementer's answer as its claim. */
const criterionLine = (answer: CriterionAnswer, cases: readonly string[], scope: ReviewedScope | undefined) => {
  const final = reviewedAs(answer.criterion, cases, scope)
  const answered = `answered ${answer.status.replaceAll('_', ' ')}: ${answer.detail}`

  if (final === undefined || (final.status === 'met' && answer.status === 'met')) return answerLine(answer, cases)

  if (final.status === 'open')
    return answer.status === 'not_met'
      ? answerLine(answer, cases)
      : `${answer.criterion}: not met, as Review judged it (${answered})`

  if (final.status === 'met') return `${answer.criterion}: met, as Review judged it (${answered})`

  if (final.status === 'reported') return `${answer.criterion}: out of scope by an answer (${answered})`

  return answer.status === 'not_met'
    ? inCase(`${answer.criterion}: not met, ${answer.detail}`, final.item)
    : inCase(`${answer.criterion}: not done, as Review judged it (${answered})`, final.item)
}

/** The criteria the implementer answered with `status`, which Review judges only for a Task with an Out of scope list. */
const answeredAs = (
  criteria: readonly CriterionAnswer[],
  cases: readonly string[],
  status: CriterionAnswer['status']
) => (cases.length === 0 ? [] : criteria.flatMap(answer => (answer.status === status ? [answer.criterion] : [])))

const stoppedAs = {
  Settled: 'settled',
  DisputeStands: 'dispute_stands',
  FindingsReturned: 'findings_returned',
  RoundCap: 'round_cap'
} as const

const startingFrom = (input: Input) =>
  Effect.gen(function* () {
    const epic = epicOf(input)
    // The Task's open ChangeRequest an earlier Run left, which this Build fixes forward instead of rebuilding.
    const { continuing } = yield* runContext

    // Under epic delivery a sub-task branches from its epic's branch, which the first sub-task's Build makes.
    if (epic !== undefined && continuing === undefined && input.branch === undefined) yield* deliveryBase('epic-branch')

    if (input.changeRequestId !== undefined && continuing?.changeRequestId !== input.changeRequestId)
      return yield* new BuildTargetMissing({
        message: `Kitman did not put this Run on ChangeRequest ${input.changeRequestId}'s branch`
      })

    // A retry given an earlier Run's branch starts there; Kitman leaves `branch` as what it merges into.
    return { continuing, target: continuing?.targetBranch ?? input.branch ?? epic?.branch ?? input.targetBranch }
  })

/** What the head proves and what still stands, as the ChangeRequest says it and the Build's Output reports it. */
const gated = ({
  outcome,
  before,
  change,
  last,
  cases
}: {
  readonly cases: readonly string[]
  readonly outcome: LoopOutcome | undefined
  readonly before: Effect.Success<ReturnType<typeof reproduced>>
  readonly change: Implemented
  readonly last: Exclude<Effect.Success<ReturnType<typeof rallied>>, Unchanged>
}) => {
  const verdict = evidenceGate({
    ...(outcome === undefined ? undefined : { outcome }),
    head: last.head,
    ...(before._tag === 'NotNeeded' ? undefined : { base: before.base }),
    ...(last.scope === undefined ? undefined : { review: last.scope }),
    ...(before._tag === 'Reproduced' ? { reproducing: before.check.name } : undefined),
    ...(change.documented === undefined ? undefined : { documented: change.documented.map(check => check.name) }),
    ...(change.rollback === undefined ? undefined : { rollback: change.rollback.name })
  })

  const stopped = stoppedAs[last._tag]
  const findings = codeFindings(last.settled)
  const notRun = testsNotRunReasons(last.head)

  // An Outcome's gate may not read every check, so a failing one is reported here too, once.
  const unsettled = [
    ...new Set([
      ...(verdict.settled ? [] : verdict.reasons),
      ...brokenChecks(last.head).map(check => failsOn('head', check, last.head.tree)),
      ...unsettledItems(last.settled),
      ...last.conflicts,
      ...change.criteria.flatMap(answer =>
        answer.status === 'not_met' && (reviewedAs(answer.criterion, cases, last.scope)?.status ?? 'open') === 'open'
          ? [`Criterion not met: ${answer.criterion} (${answer.detail})`]
          : []
      )
    ])
  ]

  const body = changeRequestBody({
    summary: change.summary,
    head: last.head,
    claims: last.claims,
    unsettled,
    criteria: change.criteria.map(answer => criterionLine(answer, cases, last.scope)),
    later: last.settled.open.filter(finding => !isBlocking(finding)).map(finding => `${finding.id}: ${finding.detail}`),
    outOfScope: outOfScopeLines(last.outOfScope, last.scope),
    rounds: last.round,
    stopped
  })

  return {
    body,
    // The last round's Review passed on the head that ships, so it is the independent approval Shepherd waits for.
    // Without one, Shepherd waits for a person's.
    approves:
      unsettled.length === 0
        ? {
            head: last.head.revision,
            summary: `Review round ${last.round} passed with nothing blocking.`,
            review: last.review
          }
        : undefined,
    found: {
      revision: last.head.revision,
      tree: last.head.tree,
      settled: unsettled.length === 0,
      unsettled,
      rounds: last.round,
      stopped,
      criteria: change.criteria,
      ...(notRun.length === 0 ? undefined : { notRun }),
      ...(findings.length === 0 ? undefined : { findings }),
      ...(last.outOfScope.length === 0 ? undefined : { outOfScopeFindings: last.outOfScope }),
      ...(last.scope === undefined ? undefined : { scope: last.scope }),
      blockingCounts: last.blockingCounts
    }
  }
}

const outputOf = (
  input: Input,
  changeRequest: (typeof ChangeBuilt.Type)['changeRequest'],
  built: Built
): typeof ChangeBuilt.Type => ({
  changeRequest,
  ...built,
  next: { changeRequestId: changeRequest.id },
  ...(input.deliversTo === undefined ? undefined : { deliversTo: input.deliversTo })
})

/**
 * Implements a Task or words, reviews and fixes until the rally stops, gates on the evidence for the head, and opens the
 * Run's ChangeRequest with the evidence, the claims and whatever it could not settle (ADR-0051). Nothing unsettled
 * reaches Shepherd. It writes the Run's milestones to its Task: started, ChangeRequest opened, and failed, or blocked
 * instead of failed when it ends as `BuildBlocked`.
 */
const build = defineLoop({
  id: 'build',
  version: '4.0.0',
  title: 'Build',
  intent: 'task',
  description: 'Implements a Task or words, reviews and fixes the change, and opens a ChangeRequest with its evidence.',
  input: BuildInput,
  output: BuildOutput,
  agents: { implementer: 'implementer', 'planned-implementer': 'planned-implementer' },
  checkout: 'write',
  offers: [
    { id: 'shepherd', title: 'Shepherd it to merge', loop: 'shepherd', from: 'next' },
    { id: 'review', title: 'Review again', loop: 'review', from: 'next' },
    { id: 'tidy', title: 'Tidy', loop: 'tidy' },
    { id: 'retry', title: 'Retry with a steer', loop: 'build' }
  ],
  capabilities: ['agent_work', 'verify', 'change_request', 'write_back', 'post_comment', 'approve_change_request'],
  calls: (): readonly CalledLoop[] => [review, shepherd, build],
  run: input =>
    Effect.gen(function* () {
      if (input.words === undefined && input.taskId === undefined)
        return yield* new BuildTargetMissing({ message: 'Give the words to build, or a Task' })

      if (input.outcome === 'performance')
        return yield* new BuildOutcomeRefused({
          message:
            'Build cannot prove a performance gain; start Hillclimb, which commits a benchmark and keeps only the changes Kitman measures faster'
        })

      yield* writeBack('write-back:started', { milestone: 'started' })

      const { words, taskId, outcome } = input
      const { continuing, target } = yield* startingFrom(input)
      const cases = listedCases(input.taskOutOfScope)
      const before = yield* reproduced({ words, outcome, continuing })

      const change = yield* implemented({
        words,
        taskId,
        outcome,
        continuing,
        ...(cases.length === 0 ? undefined : { cases }),
        ...(before._tag === 'Reproduced' ? { reproducing: before.check } : undefined),
        ...(input.planReviewed === true ? { planReviewed: true } : undefined)
      })

      const proven = [...(before._tag === 'Reproduced' ? [before.check] : []), ...proofsOf(outcome, change)]

      const last = yield* rallied({
        fixer: 'implementer',
        maxRounds: input.maxRounds ?? 3,
        target,
        outcome,
        claims: [...change.claims, ...change.criteria.map(answer => `Criterion ${answerLine(answer, cases)}`)],
        suggested: change.checks ?? [],
        extra: proven.length === 0 ? undefined : proven,
        reviewed: input.reviewed,
        earlier: input.earlier,
        deliveredBy: input.changeRequestId,
        outOfScopeFindings: input.outOfScopeFindings,
        unmetCriteria: answeredAs(change.criteria, cases, 'not_met'),
        metCriteria: answeredAs(change.criteria, cases, 'met'),
        afterMergeCriteria: answeredAs(change.criteria, cases, 'after_merge'),
        scope: input.scope
      })

      if (last._tag === 'Unchanged') {
        const { summary, claims, criteria } = change
        const { revision, tree } = last.head

        return {
          status: 'nothing_to_do',
          output: {
            status: 'nothing_to_do',
            summary,
            claims,
            criteria,
            revision,
            tree,
            ...(last.reverted ? { reverted: true } : undefined)
          } satisfies BuildOutput
        }
      }

      const gate = gated({ outcome, before, change, last, cases })

      const { changeRequest, approval } = yield* opened({
        title: change.title,
        body: gate.body,
        continues: input.changeRequestId === undefined ? undefined : continuing,
        report: 'kitman-build',
        settled: gate.approves
      })

      let built: Built = { ...gate.found, ...(approval === undefined ? undefined : { approval }) }

      // Each end's `status` names it in the outline; the Output has none.
      if (input.land === false) return { status: 'left_open', output: outputOf(input, changeRequest, built) }

      for (let rebuilds = 0; built.unsettled.length > 0; rebuilds++) {
        const decided = yield* standing({
          changeRequest,
          unsettled: built.unsettled,
          revision: built.revision,
          findings: built.findings,
          outOfScopeFindings: built.outOfScopeFindings,
          scope: built.scope,
          blockingCounts: built.blockingCounts,
          again: rebuilds < (input.maxRebuilds ?? 1),
          build: input
        })

        if (decided._tag === 'TakenOver') return { status: 'taken_over', output: outputOf(input, changeRequest, built) }

        if (decided._tag === 'RebuildUnchanged') return { status: 'nothing_to_do', output: decided.built }

        built = decided.built
      }

      const shepherded = yield* landed({
        changeRequestId: changeRequest.id,
        notRun: built.notRun,
        taskId,
        branch: input.branch,
        ...ownDeliveryTarget(input)
      })

      return { status: 'landed', output: { ...outputOf(input, changeRequest, built), landed: shepherded } }
    }).pipe(
      Effect.map(end => end.output),
      Effect.tapErrorTag('BuildBlocked', () =>
        Effect.ignore(writeBack('write-back:blocked', { milestone: 'blocked' }))
      ),
      Effect.tapError(error =>
        error instanceof BuildBlocked
          ? Effect.void
          : Effect.ignore(writeBack('write-back:failed', { milestone: 'failed' }))
      )
    )
})

export default build

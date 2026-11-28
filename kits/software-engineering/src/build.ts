import {
  agentWork,
  ask,
  agentWorkOnce,
  approveChangeRequest,
  ApproveChangeRequestResult,
  call,
  CheckName,
  Continuing,
  continuingBrief,
  deliveryBase,
  ResolvedDeliveryTarget,
  syncBase,
  changeRequest,
  ChangeRequestResult,
  comment,
  defineLoop,
  type CalledLoop,
  evidenceGate,
  failsOn,
  isBlocking,
  LoopOutcome,
  note,
  rallyStop,
  Rebuttal,
  settleRound,
  testsNotRunReasons,
  verify,
  writeBack,
  type Disputed,
  MergedFinding,
  type RallyDecision,
  type SettledRound,
  type VerifyResult
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import {
  brokenChecks,
  changeRequestBody,
  checkFindings,
  isCheckFinding,
  scopeFindings,
  unsettledItems
} from './change-request-body'
import { blockingCount, rebuildRefusal } from './convergence'
import {
  caseOf,
  inCase,
  listedCases,
  numberedCases,
  OutOfScopeFinding,
  outOfScopeCase,
  outOfScopeLines
} from './out-of-scope'
import review from './review'
import { ReviewedScope } from './reviewed-scope'
import shepherd from './shepherd'
import { ShepherdOutput } from './shepherd-output'
import { DeliveryFields, epicOf, ownDeliveryTarget } from './delivery'
import { ChangeRequestSummary, Reason, ShortStatement } from './text-limits'

export const BuildInput = Schema.Struct({
  /** What to build, when no Task says it. */
  words: Schema.optional(Schema.String),
  taskId: Schema.optional(Schema.String),
  repoBindingId: Schema.optional(Schema.String),
  /**
   * The base branch; the repository's default branch when left out. Kitman reads an earlier Run's branch as where the
   * Build starts and puts the branch it merges into here instead.
   */
  branch: Schema.optional(Schema.String),
  /** Where to start; the head of `branch` when left out. */
  revision: Schema.optional(Schema.String),
  outcome: Schema.optional(LoopOutcome),
  /** Review rounds before the rally stops; 3 when left out. */
  maxRounds: Schema.optional(Schema.Int),
  /** The Task's open ChangeRequest an earlier Run left, which this Build fixes forward instead of rebuilding. */
  continuing: Schema.optional(Continuing),
  /** Sees the ChangeRequest through to merge with Shepherd once it opens; false leaves it open for a person. */
  land: Schema.optional(Schema.Boolean),
  /**
   * An open ChangeRequest to fix forward on: the Run works its branch, never force-pushing, and reports in one comment
   * on it, leaving the ChangeRequest's title and description to its author.
   */
  changeRequestId: Schema.optional(Schema.String),
  /**
   * How many more Builds an unattended full-auto Run starts on its ChangeRequest while review findings still stand,
   * before it fails with them; 1 when left out. None starts after Review rounds that were not converging.
   */
  maxRebuilds: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** The head an earlier review read, whose `earlier` findings this Build fixes: its first review reviews the fix. */
  reviewed: Schema.optional(Schema.String),
  earlier: Schema.optional(Schema.Array(MergedFinding)),
  outOfScopeFindings: Schema.optional(Schema.Array(OutOfScopeFinding)),
  taskOutOfScope: Schema.optional(Schema.Array(Schema.String)),
  /** That review's scope judgement, whose unmet items this Build's first review judges again. */
  scope: Schema.optional(ReviewedScope),
  /**
   * Plan review passed the Task, and this is its first implementation, which the `planned-implementer` makes; Kitman
   * sets it when the Run starts.
   */
  planReviewed: Schema.optional(Schema.Boolean),
  ...DeliveryFields
})

/** The implementer's answer to one acceptance criterion of the Task. */
const CriterionAnswer = Schema.Struct({
  criterion: Schema.String,
  status: Schema.Literals(['met', 'after_merge', 'not_met']),
  /** The test or file that shows it met, or why it is after merge or not met. */
  detail: ShortStatement,
  ...outOfScopeCase
})

type CriterionAnswer = typeof CriterionAnswer.Type

const Criteria = Schema.Struct({ criteria: Schema.Array(CriterionAnswer) })

export const SuggestedCheck = Schema.Struct({
  name: CheckName,
  command: Schema.String,
  workingDirectory: Schema.optionalKey(Schema.String)
})

const Implemented = Schema.Struct({
  /** The ChangeRequest's title. */
  title: Schema.String,
  summary: ChangeRequestSummary,
  claims: Schema.Array(ShortStatement),
  /** The approved checks that run the documented commands, for a docs Outcome. */
  documented: Schema.optional(Schema.Array(Schema.String)),
  /** The approved check that rolls a migration back. */
  rollback: Schema.optional(Schema.String),
  /** Each acceptance criterion of the Task, answered; empty when it has none, left out when building from words. */
  criteria: Schema.optional(Schema.Array(CriterionAnswer)),
  /** Checks to run when the repository has none approved, from its package scripts or CI config. */
  checks: Schema.optional(Schema.Array(SuggestedCheck))
})

const Reproduced = Schema.Struct({
  /** The check that runs only the test reproducing the bug; verify runs it on the base and on each head. */
  check: SuggestedCheck,
  summary: ChangeRequestSummary
})

/** A bug's proof; a continued Build recovers it from the branch an earlier Run left. */
const ReproducedOnBranch = Schema.Struct({
  ...Reproduced.fields,
  /** The branch's commit where the reproducing test is in place and the fix is not yet; the head when none is. */
  revision: Schema.optional(Schema.String)
})

const FixRebuttal = Schema.Struct({ ...Rebuttal.fields, reason: Reason })

const Fixed = Schema.Struct({
  summary: ChangeRequestSummary,
  claims: Schema.Array(ShortStatement),
  rebuttals: Schema.Array(FixRebuttal)
})

export const BuildOutput = Schema.Struct({
  changeRequest: ChangeRequestResult,
  revision: Schema.String,
  tree: Schema.String,
  settled: Schema.Boolean,
  unsettled: Schema.Array(Schema.String),
  rounds: Schema.Int,
  stopped: Schema.Literals(['settled', 'dispute_stands', 'findings_returned', 'round_cap']),
  criteria: Schema.Array(CriterionAnswer),
  /** Why each head test verify never ran is unverified; absent when it ran them all. */
  notRun: Schema.optional(Schema.Array(Schema.String)),
  /** The last review's code findings still open or disputed, which a Build fixing them takes as `earlier`. */
  findings: Schema.optional(Schema.Array(MergedFinding)),
  /** The reviews' findings kept apart as out of scope, which a Build fixing what it left takes as its own. */
  outOfScopeFindings: Schema.optional(Schema.Array(OutOfScopeFinding)),
  /** The last review's scope judgement, which a Build fixing what it left takes as `scope`. */
  scope: Schema.optional(ReviewedScope),
  /** Each Review round's blocking count, first to last, which decides whether a Rebuild may follow. */
  blockingCounts: Schema.optional(Schema.Array(Schema.Int)),
  /** Whether the last Review's approval was recorded, or why not, when nothing was left unsettled. */
  approval: Schema.optional(ApproveChangeRequestResult),
  /** What Shepherd did with the ChangeRequest, when the Build was told to land it. */
  landed: Schema.optional(ShepherdOutput),
  /** The input its Shepherd and Review offers start from. */
  next: Schema.Struct({ changeRequestId: Schema.String }),
  /** Where the Run's delivery landed and the layer it came from. */
  deliversTo: Schema.optional(ResolvedDeliveryTarget)
})

/** Build was marked blocked on findings that still stand, so the Task waits on its owner. */
export class BuildBlocked extends Schema.TaggedError<BuildBlocked>()('BuildBlocked', {
  message: Schema.String
}) {}

/** The base sync did not say which target commit it merged, so a review would have no fixed base to diff against. */
export class BuildBaseUnpinned extends Schema.TaggedError<BuildBaseUnpinned>()('BuildBaseUnpinned', {
  message: Schema.String
}) {}

export class BuildTargetMissing extends Schema.TaggedError<BuildTargetMissing>()('BuildTargetMissing', {
  message: Schema.String
}) {}

const outcomeGuidance = {
  feature: 'Deliver the whole scope; review checks it was met.',
  bug: 'Your failing test is already in place: make it pass.',
  refactor: 'Keep behaviour exactly as it is; the approved verifications must pass before and after.',
  investigation: 'Investigate and report what you found, with its sources.',
  docs: 'Name, in `documented`, the approved checks that run the commands you documented.',
  migration: 'Name, in `rollback`, the approved check that rolls the migration back.',
  performance: 'Make it faster without changing behaviour.'
} as const satisfies { readonly [outcome in LoopOutcome]: string }

/** Build cannot prove a gain: Hillclimb commits a benchmark first and measures each change against it. */
export class BuildOutcomeRefused extends Schema.TaggedError<BuildOutcomeRefused>()('BuildOutcomeRefused', {
  message: Schema.String
}) {}

const criteriaGuidance =
  'If your brief has a Task, answer each of its acceptance criteria in `criteria`: met, with the test or file that shows it; after_merge, with why it can only be seen once merged; or not_met, with why. Give an empty `criteria` when the Task has none.'

const outOfScopeGuidance = (cases: readonly string[]) =>
  cases.length === 0
    ? []
    : [
        [
          "The Task's Out of scope list is these numbered cases. Do not build them: Review reports a problem in one without holding the change for it, unless it is a blocker, such as a security hole or lost data.",
          ...numberedCases(cases),
          "A criterion that is not met only because it falls in one of these is not_met, with `outOfScope` set to the case's number; Review says whether it agrees."
        ].join('\n')
      ]

const checksGuidance =
  'If your brief lists no approved verifications for this repository, name in `checks` the commands from its package scripts or CI config that test, lint and typecheck it, each with a `name` of letters, digits, `.`, `_`, `:` and `-` only, such as `unit-tests`; Kitman runs them and labels them as suggested by you.'

/** How Build and Errand adapt the implement skill to a Step. */
export const implementAdaptation =
  'You run the implement skill as a Kitman Step. The work is in this prompt and your brief, so fetch no ticket. Leave your changes uncommitted: the Run owns the branch. Skip its final code-review: a Review run or a person reviews the change.'

const implementPrompt = (
  task: string,
  outcome: LoopOutcome | undefined,
  continuing: Continuing | undefined,
  cases: readonly string[]
) =>
  [
    ...(continuing === undefined ? [] : [continuingBrief(continuing), 'Fix forward from there.']),
    `Build ${task}`,
    implementAdaptation,
    ...(outcome === undefined ? [] : [outcomeGuidance[outcome]]),
    'Commit nothing yourself: Kitman pushes what you leave in the workspace. Give the ChangeRequest a title and a summary, and list as claims what you believe but Kitman has not checked, such as "the tests pass".',
    ...outOfScopeGuidance(cases),
    criteriaGuidance,
    checksGuidance
  ].join('\n\n')

const criteriaPrompt = (unanswered: boolean, unmet: readonly CriterionAnswer[], cases: readonly string[]) =>
  [
    unanswered
      ? "You did not answer the Task's acceptance criteria. Answer each one before anyone reviews the change."
      : 'These acceptance criteria are not met yet. Meet them, or say why they cannot be met here, such as an answer under Answers so far that put them out of scope; do not ask that Question again:',
    ...unmet.map(answer => `- ${answer.criterion}: ${answer.detail}`),
    ...outOfScopeGuidance(cases),
    criteriaGuidance
  ].join('\n\n')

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

const reproducingCheckGuidance =
  'Give in `check` the command that runs only that test, with a `name` of letters, digits, `.`, `_`, `:` and `-` that no approved verification of the repository has, unless it is exactly that approved check. Kitman runs it before the fix, where it must fail, and on every head after, where it must pass.'

const reproducePrompt = (task: string) =>
  [
    `Reproduce the bug in ${task} before anyone fixes it.`,
    'Add a test that fails because of the bug, and change nothing else.',
    reproducingCheckGuidance
  ].join('\n\n')

const reproducedOnBranchPrompt = (task: string) =>
  [
    `An earlier Run already worked on fixing the bug in ${task}, on this branch.`,
    'Find the commit on this branch where the test reproducing the bug was in place and the fix was not yet, and give it as `revision`. Change nothing.',
    'If no commit on the branch has the reproducing test without the fix, add a test that fails on the branch head now, change nothing else, and give no `revision`.',
    reproducingCheckGuidance
  ].join('\n\n')

const findingLine = (finding: MergedFinding) => `- **${finding.severity}** \`${finding.id}\` ${finding.detail}`

const disputeLine = ({ finding, rebuttal }: Disputed) => `${findingLine(finding)}\n  You rebutted: ${rebuttal.reason}`

const fixPrompt = (settled: SettledRound) => {
  const checks = settled.open.filter(finding => isCheckFinding(finding.id))

  const findings = settled.open.filter(finding => !isCheckFinding(finding.id))

  return [
    ...(checks.length === 0
      ? []
      : [
          'These checks fail on your head and pass on the base. Only the check passing closes one. If you are sure the change did not cause it, such as a flaky test, rebut it with your reason: the ChangeRequest reports that as your claim and the check stays open. A check does not run again on an unchanged tree, so if you change nothing and only these are open, the rally ends.',
          ...checks.map(findingLine),
          'Read the full output of a failed check with the Kitman tool check_output, by its name.'
        ]),
    ...(findings.length === 0
      ? []
      : [
          'The review found these. Fix each, or rebut it with your reason if it is wrong; reviewers judge the rebuttals next round.',
          ...findings.map(findingLine)
        ]),
    ...(settled.standing.length === 0
      ? []
      : [
          'The reviewers rejected your rebuttal of these. Fix each, or rebut it again with a better reason; one you leave stays a dispute for a person to settle.',
          ...settled.standing.map(disputeLine)
        ])
  ].join('\n')
}

const takenOverAnswer = 'Taken over'

const buildAgainAnswer = 'Build again'

const blockedAnswer = 'Mark blocked'

const standingConstraint = (item: string) => `Settle what an earlier Build left standing: ${item}`

const blockingIds = (settled: SettledRound) => settled.open.filter(isBlocking).map(finding => finding.id)

const onlyChecksBlock = (settled: SettledRound) =>
  blockingIds(settled).every(isCheckFinding) && !settled.standing.some(entry => isBlocking(entry.finding))

type Round = {
  readonly round: number
  readonly head: VerifyResult
  readonly settled: SettledRound
  readonly decision: RallyDecision & { readonly stop: true }
  readonly claims: readonly string[]
  readonly scope: ReviewedScope | undefined
  readonly outOfScope: readonly OutOfScopeFinding[]
  readonly conflicts: readonly string[]
  readonly earlier: readonly MergedFinding[]
  readonly blockingCounts: readonly number[]
}

/**
 * Verifies the head and has it reviewed, then has the implementer fix or rebut the findings, until the rally stops.
 * The last Step that changes code comes before the last review, so the reviewed revision is the one that ships.
 */
const rally = (input: {
  readonly maxRounds: number
  readonly target: string | undefined
  readonly outcome: LoopOutcome | undefined
  readonly claims: readonly string[]
  readonly suggested: readonly (typeof SuggestedCheck.Type)[]
  /** The bug's reproducing check, run on every head besides the approved ones. */
  readonly reproducing: typeof SuggestedCheck.Type | undefined
  readonly reviewed: string | undefined
  readonly deliveredBy: string | undefined
  readonly earlier: readonly MergedFinding[]
  readonly outOfScope: readonly OutOfScopeFinding[]
  readonly unmetCriteria: readonly string[]
  readonly metCriteria: readonly string[]
  readonly afterMergeCriteria: readonly string[]
  readonly scope: ReviewedScope | undefined
}) =>
  Effect.gen(function* () {
    const claims = [...input.claims]
    const conflicts: string[] = []
    const blockingCounts: number[] = []
    let rebuttals: readonly Rebuttal[] = []
    let earlier = input.earlier
    let outOfScope = input.outOfScope
    let previous: readonly string[] | undefined
    let last: Pick<Round, 'head' | 'settled' | 'scope'> | undefined
    const shown = new Set<string>()

    for (let round = 1; ; round++) {
      // Reviewers see what will merge; a conflict the implementer cannot settle is left unsettled, not hidden.
      const synced = yield* syncBase(`sync:${round}`, {
        agent: 'implementer',
        ...(input.target === undefined ? undefined : { target: input.target })
      })

      // A round that merges or finds the branch up to date settles every round before it that could not merge.
      if (synced.status === 'conflict')
        conflicts.push(
          `Could not merge the target branch in round ${round}: ${synced.files.join(', ')} (${synced.reason})`
        )
      else conflicts.length = 0

      // Pinned, so a target that moves during the round does not move what is reviewed.
      const base = synced.base

      if (base === undefined)
        return yield* new BuildBaseUnpinned({
          message: `The Runner did not report which commit of ${input.target ?? 'the default branch'} it merged in round ${round}, so there is no base to review against; update the Runner`
        })

      const head = yield* verify(`verify:${round}`, {
        suggested: input.suggested,
        ...(input.reproducing === undefined ? undefined : { extra: [input.reproducing] })
      })

      // Evidence is held per tree, so the same checks would fail again and a review would judge the same change.
      if (last !== undefined && last.head.tree === head.tree && rebuttals.length === 0 && onlyChecksBlock(last.settled))
        return {
          ...last,
          round: round - 1,
          head,
          decision: { stop: true, reason: 'findings_returned', unsettled: blockingIds(last.settled) },
          claims,
          outOfScope,
          conflicts,
          earlier,
          blockingCounts
        } satisfies Round

      const failing = brokenChecks(head).map(check => check.name)
      const notRun = testsNotRunReasons(head)

      const scope = last === undefined ? input.scope : last.scope

      const reviewed = yield* call(`review:${round}`, review, {
        base,
        head: head.revision,
        ...(input.deliveredBy === undefined ? undefined : { deliveredBy: input.deliveredBy }),
        ...(rebuttals.length === 0 ? undefined : { rebuttals }),
        ...(earlier.length === 0 ? undefined : { earlier }),
        ...(last === undefined
          ? input.reviewed === undefined
            ? undefined
            : { reviewed: input.reviewed }
          : { reviewed: last.head.revision }),
        ...(outOfScope.length === 0 ? undefined : { outOfScopeFindings: outOfScope }),
        ...(input.unmetCriteria.length === 0 ? undefined : { unmetCriteria: input.unmetCriteria }),
        ...(input.metCriteria.length === 0 ? undefined : { metCriteria: input.metCriteria }),
        ...(input.afterMergeCriteria.length === 0 ? undefined : { afterMergeCriteria: input.afterMergeCriteria }),
        ...(scope === undefined ? undefined : { scope }),
        ...(input.outcome === undefined ? undefined : { outcome: input.outcome }),
        ...(failing.length === 0 ? undefined : { failing }),
        ...(notRun.length === 0 ? undefined : { notRun }),
        claims: [...claims]
      })

      outOfScope = reviewed.outOfScopeFindings ?? []
      const checks = checkFindings(head)

      const settled = settleRound({
        findings: [...reviewed.findings, ...scopeFindings(reviewed.scope), ...checks],
        rebuttals,
        verdicts: reviewed.verdicts
      })

      blockingCounts.push(blockingCount(settled))

      // A dispute that stands stays in front of the reviewers when a broken check carries the rally on past it.
      earlier = [...settled.open, ...settled.standing.map(entry => entry.finding)].filter(
        finding => !finding.id.startsWith('scope: ') && !isCheckFinding(finding.id)
      )

      // A failure the implementer has not been shown has not returned, and a dispute does not keep it from them.
      const unseen = checks.some(finding => !shown.has(finding.detail))

      const decision = rallyStop({
        round,
        maxRounds: input.maxRounds,
        settled,
        ...(previous === undefined || unseen ? undefined : { previous })
      })

      if (decision.stop && (!unseen || round >= input.maxRounds))
        return {
          round,
          head,
          settled,
          decision,
          claims,
          scope: reviewed.scope,
          outOfScope,
          conflicts,
          earlier,
          blockingCounts
        } satisfies Round

      for (const finding of checks) shown.add(finding.detail)

      const fixed = yield* agentWork(`fix:${round}`, {
        agent: 'implementer',
        prompt: fixPrompt(settled),
        output: Fixed
      })

      claims.push(
        ...fixed.claims,
        ...fixed.rebuttals.flatMap(rebuttal =>
          isCheckFinding(rebuttal.findingId) ? [`Rebutted ${rebuttal.findingId}: ${rebuttal.reason}`] : []
        )
      )
      // Evidence is not the reviewers' to withdraw.
      const rebutted = fixed.rebuttals.filter(rebuttal => !isCheckFinding(rebuttal.findingId))

      // A blocking dispute the implementer does not repeat is still one, unless the fix ends the finding.
      rebuttals = [
        ...rebutted,
        ...settled.standing
          .filter(entry => isBlocking(entry.finding))
          .map(entry => entry.rebuttal)
          .filter(rebuttal => !rebutted.some(entry => entry.findingId === rebuttal.findingId))
      ]
      previous = blockingIds(settled)
      last = { head, settled, scope: reviewed.scope }
    }
  })

/**
 * Implements a Task or words, reviews and fixes until the rally stops, gates on the evidence for the head, and opens
 * the Run's ChangeRequest with the evidence, the claims and whatever it could not settle (ADR-0051). It writes the
 * Run's milestones to its Task: started, ChangeRequest opened, and failed, or blocked instead of failed when findings
 * still stand once full auto's rebuilds run out or its Review rounds are not converging; those findings go on the Task as a blocker
 * before the Run fails.
 */
const build = defineLoop({
  id: 'build',
  version: '2.13.0',
  title: 'Build',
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

      const task = input.words === undefined ? 'the Task your brief describes.' : `this: ${input.words}`
      const outcome = input.outcome
      const cases = listedCases(input.taskOutOfScope)
      // A retry given an earlier Run's branch starts there; Kitman leaves `branch` as what it merges into.
      const epic = epicOf(input)
      const target = input.continuing?.targetBranch ?? input.branch ?? epic?.branch

      // Under epic delivery a sub-task branches from its epic's branch, which the first sub-task's Build makes.
      if (epic !== undefined && input.continuing === undefined && input.branch === undefined)
        yield* deliveryBase('epic-branch')

      if (input.changeRequestId !== undefined && input.continuing?.changeRequestId !== input.changeRequestId)
        return yield* new BuildTargetMissing({
          message: `Kitman did not put this Run on ChangeRequest ${input.changeRequestId}'s branch`
        })

      // A continued bug recovers its proof from the branch: the commit where the test failed before the fix.
      const reproduced =
        outcome === 'bug'
          ? yield* agentWork('reproduce', {
              agent: 'implementer',
              prompt: input.continuing === undefined ? reproducePrompt(task) : reproducedOnBranchPrompt(task),
              output: ReproducedOnBranch
            })
          : undefined

      const base =
        reproduced !== undefined
          ? yield* verify('verify:reproduction', {
              ...(reproduced.revision === undefined ? undefined : { revision: reproduced.revision }),
              extra: [reproduced.check]
            })
          : outcome === 'refactor'
            ? yield* verify('verify:base', {})
            : undefined

      const implemented = yield* agentWorkOnce('implement', {
        agent: input.planReviewed === true ? 'planned-implementer' : 'implementer',
        skill: 'implement',
        prompt: implementPrompt(task, outcome, input.continuing, cases),
        output: Implemented
      })

      // Every criterion is answered before a reviewer reads the change; what is missing or unmet goes back once.
      // An empty list says the Task has none; only a missing one goes back.
      const unanswered = input.taskId !== undefined && implemented.criteria === undefined

      const unmet = (implemented.criteria ?? []).filter(
        answer => answer.status === 'not_met' && caseOf(cases, answer) === undefined
      )

      const criteria =
        unanswered || unmet.length > 0
          ? (yield* agentWorkOnce('criteria', {
              agent: 'implementer',
              prompt: criteriaPrompt(unanswered, unmet, cases),
              output: Criteria
            })).criteria
          : (implemented.criteria ?? [])

      const last = yield* rally({
        maxRounds: input.maxRounds ?? 3,
        target,
        outcome,
        claims: [...implemented.claims, ...criteria.map(answer => `Criterion ${answerLine(answer, cases)}`)],
        suggested: implemented.checks ?? [],
        reproducing: reproduced?.check,
        reviewed: input.reviewed,
        deliveredBy: input.changeRequestId,
        earlier: input.earlier ?? [],
        outOfScope: input.outOfScopeFindings ?? [],
        unmetCriteria:
          cases.length === 0 ? [] : criteria.flatMap(answer => (answer.status === 'not_met' ? [answer.criterion] : [])),
        metCriteria:
          cases.length === 0 ? [] : criteria.flatMap(answer => (answer.status === 'met' ? [answer.criterion] : [])),
        afterMergeCriteria:
          cases.length === 0
            ? []
            : criteria.flatMap(answer => (answer.status === 'after_merge' ? [answer.criterion] : [])),
        scope: input.scope
      })

      const verdict = evidenceGate({
        ...(outcome === undefined ? undefined : { outcome }),
        head: last.head,
        ...(base === undefined ? undefined : { base }),
        ...(last.scope === undefined ? undefined : { review: last.scope }),
        ...(reproduced === undefined ? undefined : { reproducing: reproduced.check.name }),
        ...(implemented.documented === undefined ? undefined : { documented: implemented.documented }),
        ...(implemented.rollback === undefined ? undefined : { rollback: implemented.rollback })
      })

      const lastNotRun = testsNotRunReasons(last.head)

      // An Outcome's gate may not read every check, so a failing one is reported here too, once.
      const unsettled = [
        ...new Set([
          ...(verdict.settled ? [] : verdict.reasons),
          ...brokenChecks(last.head).map(check => failsOn('head', check, last.head.tree)),
          ...unsettledItems(last.settled, last.decision),
          ...last.conflicts,
          ...criteria.flatMap(answer =>
            answer.status === 'not_met' &&
            (reviewedAs(answer.criterion, cases, last.scope)?.status ?? 'open') === 'open'
              ? [`Criterion not met: ${answer.criterion} (${answer.detail})`]
              : []
          )
        ])
      ]

      const body = changeRequestBody({
        summary: implemented.summary,
        head: last.head,
        claims: last.claims,
        unsettled,
        criteria: criteria.map(answer => criterionLine(answer, cases, last.scope)),
        later: last.settled.open
          .filter(finding => !isBlocking(finding))
          .map(finding => `${finding.id}: ${finding.detail}`),
        outOfScope: outOfScopeLines(last.outOfScope, last.scope),
        rounds: last.round,
        stopped: last.decision.reason
      })

      const named = input.changeRequestId === undefined ? undefined : input.continuing

      const opened =
        named === undefined
          ? yield* changeRequest('change-request', { title: implemented.title, body })
          : yield* comment('report', { changeRequestId: named.changeRequestId, body, summary: 'kitman-build' }).pipe(
              Effect.as({ id: named.changeRequestId, number: named.number, url: named.url })
            )

      if (named === undefined)
        yield* writeBack('write-back', { milestone: 'change_request_opened', changeRequestUrl: opened.url })

      // The last round's Review passed on the head that ships, so it is the independent approval Shepherd waits for.
      // Without one, Shepherd waits for a person's.
      const approval =
        unsettled.length === 0
          ? yield* approveChangeRequest('approve', {
              changeRequestId: opened.id,
              head: last.head.revision,
              summary: `Review round ${last.round} passed with nothing blocking.`,
              review: `review:${last.round}`
            }).pipe(
              Effect.catchTag('StepFailed', error => Effect.succeed({ approved: false as const, reason: error.reason }))
            )
          : undefined

      let settledAs: Omit<typeof BuildOutput.Type, 'changeRequest' | 'landed' | 'next'> = {
        revision: last.head.revision,
        tree: last.head.tree,
        settled: unsettled.length === 0,
        unsettled,
        rounds: last.round,
        stopped: last.decision.reason,
        criteria,
        ...(lastNotRun.length === 0 ? undefined : { notRun: lastNotRun }),
        ...(last.earlier.length === 0 ? undefined : { findings: last.earlier }),
        ...(last.outOfScope.length === 0 ? undefined : { outOfScopeFindings: last.outOfScope }),
        ...(last.scope === undefined ? undefined : { scope: last.scope }),
        blockingCounts: last.blockingCounts,
        ...(approval === undefined ? undefined : { approval })
      }

      const maxRebuilds = input.maxRebuilds ?? 1

      // Anything left unsettled stops here with the findings for a person, not in Shepherd. Full auto builds again on
      // the same branch up to the cap while its Review rounds converge, then fails with them rather than wait on a
      // Question nobody answers.
      for (let rebuilds = 0; input.land !== false && settledAs.unsettled.length > 0;) {
        const standing = settledAs.unsettled
        const refusal = rebuildRefusal(settledAs.blockingCounts ?? [])
        const again = rebuilds < maxRebuilds && refusal === undefined
        const refused = refusal === undefined ? [] : [`Another Build is not offered: ${refusal}.`]

        const answer = yield* ask(rebuilds === 0 ? 'unsettled' : `unsettled:${rebuilds + 1}`, {
          prompt: [
            `The ChangeRequest ${opened.url} is open, but these still stand: ${standing.join('; ')}. Build will not land it.`,
            ...refused
          ].join(' '),
          options: [
            { value: takenOverAnswer, description: 'A person fixes, rebuts or steers it from here.' },
            again
              ? {
                  value: buildAgainAnswer,
                  description: 'Starts one more Build on this branch, with each of these as a constraint.'
                }
              : {
                  value: blockedAnswer,
                  description: 'Fails this Build, recording these as a blocker on its Task, and tells its owner.'
                }
          ],
          recommended: takenOverAnswer,
          recommendationReason: 'Build stopped with these unsettled, so the next step is a person’s.',
          // No default: an unattended Run would take it at once even in a gated Team, and finish as partial.
          default: null,
          unattendedAuto: again ? buildAgainAnswer : blockedAnswer
        })

        if (answer === takenOverAnswer) break

        if (answer === blockedAnswer) {
          if (input.taskId !== undefined)
            yield* note('blocked', {
              kind: 'blocker',
              text: [
                `Build stopped without landing ${opened.url}, marked blocked on what still stands:`,
                '',
                ...standing.map(item => `- ${item}`),
                ...(refused.length === 0 ? [] : ['', ...refused])
              ].join('\n')
            })

          yield* Effect.ignore(writeBack('write-back:blocked', { milestone: 'blocked' }))

          return yield* new BuildBlocked({
            message: `The ChangeRequest ${opened.url} is open, and Build was marked blocked on what still stands: ${standing.join('; ')}`
          })
        }

        rebuilds++

        const {
          changeRequest: _,
          landed: __,
          next: ___,
          ...rebuilt
        } = yield* call(
          `rebuild:${rebuilds}`,
          { id: 'build', input: BuildInput, output: BuildOutput },
          {
            ...(input.words === undefined ? undefined : { words: input.words }),
            ...(input.taskId === undefined ? undefined : { taskId: input.taskId }),
            ...(input.repoBindingId === undefined ? undefined : { repoBindingId: input.repoBindingId }),
            ...(input.outcome === undefined ? undefined : { outcome: input.outcome }),
            ...(input.maxRounds === undefined ? undefined : { maxRounds: input.maxRounds }),
            changeRequestId: opened.id,
            land: false,
            // Its first review reviews the fix of what the last review read.
            reviewed: settledAs.revision,
            ...(settledAs.findings === undefined ? undefined : { earlier: settledAs.findings }),
            ...(settledAs.outOfScopeFindings === undefined
              ? undefined
              : { outOfScopeFindings: settledAs.outOfScopeFindings }),
            ...(settledAs.scope === undefined ? undefined : { scope: settledAs.scope }),
            ...ownDeliveryTarget(input)
          },
          { constraints: standing.map(standingConstraint) }
        )

        settledAs = rebuilt
      }

      const landed =
        input.land !== false && settledAs.unsettled.length === 0
          ? yield* call('land', shepherd, {
              changeRequestId: opened.id,
              ...(settledAs.notRun === undefined ? undefined : { notRun: settledAs.notRun }),
              ...(input.taskId === undefined ? undefined : { taskId: input.taskId }),
              ...(input.branch === undefined ? undefined : { branch: input.branch }),
              ...ownDeliveryTarget(input)
            })
          : undefined

      return {
        changeRequest: opened,
        ...settledAs,
        ...(landed === undefined ? undefined : { landed }),
        next: { changeRequestId: opened.id },
        ...(input.deliversTo === undefined ? undefined : { deliversTo: input.deliversTo })
      }
    }).pipe(
      Effect.tapError(error =>
        error instanceof BuildBlocked
          ? Effect.void
          : Effect.ignore(writeBack('write-back:failed', { milestone: 'failed' }))
      )
    )
})

export default build

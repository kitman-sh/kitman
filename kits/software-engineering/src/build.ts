import {
  type CalledLoop,
  callableLoops,
  defineLoop,
  deliveryBase,
  evidenceGate,
  failsOn,
  followUp,
  isBlocking,
  LoopOutcome,
  note,
  phase,
  runContext,
  splitOff,
  step,
  surfaces,
  syncBase,
  taskCriteria,
  taskSplit,
  testsNotRunReasons,
  writeBack
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import {
  BuildInput,
  BuildOutput,
  type Built,
  type ChangeBuilt,
  type CriterionAnswer,
  type FiledMinors,
  type MinorsTask,
  type NothingToDo
} from './build-schemas'
import {
  brokenChecks,
  changeRequestBody,
  codeFindings,
  isCheckFinding,
  laterLine,
  type Minor,
  minorCriterion,
  minorsOf,
  unsettledItems
} from './change-request-body'
import { currentCriteria, reanswered, sameCriteria } from './current-criteria'
import { deliverable } from './deliverable'
import { epicOf, ownDeliveryTarget } from './delivery'
import { implemented, proofsOf, type Implemented } from './implemented'
import { type SettledFinding } from './conductor-input'
import { unlanded } from './conductor-output'
import { landed } from './landed'
import { opened } from './opened'
import { caseOf, inCase, listedCases, outOfScopeLines } from './out-of-scope'
import { rallied, type Unchanged } from './rallied'
import { needsProofFromBefore, reproduced } from './reproduced'
import review from './review'
import type { ReviewedScope } from './reviewed-scope'
import conductor from './conductor'
import { taskBased } from './blockers'
import { BuildBlocked, standing } from './standing'
import { SuggestedCheck } from './suggested-check'
import { movedCriteria, splitOffTo, splitRefusals, TaskSplitEntry } from './task-split'

export { BuildInput, BuildOutput, SuggestedCheck }

export class BuildTargetMissing extends Schema.TaggedError<BuildTargetMissing>()('BuildTargetMissing', {
  message: Schema.String
}) {}

/** Another Loop does this work: Hillclimb measures a gain, and Research answers a question that asks for no change. */
export class BuildOutcomeRefused extends Schema.TaggedError<BuildOutcomeRefused>()('BuildOutcomeRefused', {
  message: Schema.String
}) {}

type Input = typeof BuildInput.Type

type Built = typeof Built.Type

/** A Build whose head ended at its base. */
interface NothingToDoEnd {
  readonly status: 'nothing_to_do'
  readonly output: typeof NothingToDo.Type
}

/** The criteria a split moved, by their trimmed text; those answered or named split that no Task took; and those no answer puts out of scope. */
interface Split {
  readonly moved: ReadonlyMap<string, Omit<TaskSplitEntry, 'criteria'>>
  readonly unsplit: ReadonlySet<string>
  readonly asked: ReadonlySet<string>
}

const noSplit: Split = { moved: new Map(), unsplit: new Set(), asked: new Set() }

/** A moved criterion is answered split, and one answered or named split that no Task took is answered not met. */
const splitAnswers = (answers: readonly CriterionAnswer[], { moved, unsplit }: Split): readonly CriterionAnswer[] =>
  answers.map(answer =>
    moved.has(answer.criterion.trim())
      ? { ...answer, status: 'split' }
      : answer.status === 'split' || unsplit.has(answer.criterion.trim())
        ? { ...answer, status: 'not_met' }
        : answer
  )

const isUnsplit = (answer: CriterionAnswer, { unsplit }: Split) =>
  answer.status === 'not_met' && unsplit.has(answer.criterion.trim())

const answerLine = (answer: CriterionAnswer, cases: readonly string[]) => {
  const line = `${answer.criterion}: ${answer.status.replaceAll('_', ' ')}, ${answer.detail}`
  const item = answer.status === 'not_met' ? caseOf(cases, answer) : undefined

  return item === undefined ? line : `${line} (proposed Out of scope: ${item})`
}

/** Only the last review settles a criterion, and without a Task's list only one answered after merge. */
const reviewedAs = (
  answer: CriterionAnswer,
  cases: readonly string[],
  scope: ReviewedScope | undefined,
  split: Split = noSplit
) => {
  const { criterion } = answer
  const afterMerge = answer.status === 'after_merge'

  if (scope === undefined) return undefined
  const judged = scope.criteria?.find(entry => entry.criterion === criterion)

  // Only Review finding it met settles a criterion of a split no Task took.
  if (isUnsplit(answer, split))
    return judged?.status === 'met' ? ({ status: 'met' } as const) : ({ status: 'open' } as const)

  // A line that is no acceptance criterion of the Task holds nothing, with or without an Out of scope list.
  if (judged?.status === 'gap') return { status: 'gap' } as const

  if (cases.length === 0 && !afterMerge) return undefined

  if (judged?.status === 'open' || scope.unmet.includes(criterion)) return { status: 'open' } as const

  if (judged?.status === 'met') return { status: 'met' } as const

  if (afterMerge) return scope.afterMerge?.includes(criterion) ? ({ status: 'after_merge' } as const) : undefined

  if (!split.asked.has(criterion.trim()) && (judged?.status === 'reported' || scope.reported?.includes(criterion)))
    return { status: 'reported' } as const

  const item = judged?.item ?? scope.outOfScope?.find(entry => entry.part === criterion)?.item

  return item !== undefined && cases.includes(item) ? ({ status: 'out_of_scope', item } as const) : undefined
}

/** A criterion as the ChangeRequest reports it: the review's judgement, with the implementer's answer as its claim. */
const criterionLine = (
  answer: CriterionAnswer,
  cases: readonly string[],
  scope: ReviewedScope | undefined,
  split: Split
) => {
  if (answer.status === 'split') return movedLine(answer.criterion, split)
  const final = reviewedAs(answer, cases, scope, split)
  const answered = `answered ${answer.status.replaceAll('_', ' ')}: ${answer.detail}`

  if (final === undefined || (final.status === 'met' && answer.status === 'met')) return answerLine(answer, cases)

  if (final.status === 'open')
    return answer.status === 'not_met'
      ? answerLine(answer, cases)
      : `${answer.criterion}: not met, as Review judged it (${answered})`

  if (final.status === 'gap')
    return `${answer.criterion}: not an acceptance criterion of the Task, reported as a gap (${answered})`

  if (final.status === 'met') return `${answer.criterion}: met, as Review judged it (${answered})`

  if (final.status === 'after_merge') return `${answer.criterion}: after merge, as Review confirmed (${answer.detail})`

  if (final.status === 'reported') return `${answer.criterion}: out of scope by an answer (${answered})`

  return answer.status === 'not_met'
    ? inCase(`${answer.criterion}: not met, ${answer.detail}`, final.item)
    : inCase(`${answer.criterion}: not done, as Review judged it (${answered})`, final.item)
}

const movedLine = (criterion: string, { moved }: Split) =>
  `${criterion}: split off to ${splitOffTo(moved.get(criterion.trim()))}`

/** Review judges criteria answered met or not met only for a Task with an Out of scope list. */
const answeredAs = (
  criteria: readonly CriterionAnswer[],
  cases: readonly string[],
  status: CriterionAnswer['status'],
  split: Split = noSplit
) =>
  cases.length === 0 && status !== 'after_merge'
    ? []
    : criteria.flatMap(answer => (answer.status === status && !isUnsplit(answer, split) ? [answer.criterion] : []))

const declaresSplit = Schema.is(
  Schema.Struct({ properties: Schema.Struct({ taskSplit: Schema.Unknown, taskSplitAsked: Schema.Unknown }) })
)

/** The Loops a Build's Reviews and Rebuild start from, as they resolve now, are told what a split moved. */
const toldOfSplits = (taskId: string) =>
  Effect.map(callableLoops('split:loops', { taskId }), ({ loops }) =>
    ['review', 'build'].every(id => declaresSplit(loops.find(loop => loop.id === id)?.inputSchema))
  )

/** Files one entry of the approved split; an entry Kitman refuses files nothing. Each entry is a Step of its own. */
const splitFiled = step('split-filed', {
  payload: {
    position: Schema.Finite,
    criteria: Schema.Array(Schema.String),
    body: Schema.String,
    outcome: Schema.optional(LoopOutcome)
  },
  success: Schema.Struct({ split: Schema.optional(TaskSplitEntry) }),
  key: ({ position }) => String(position),
  run: ({ criteria, body, outcome }) =>
    splitOff('file', { criteria, body, ...(outcome === undefined ? undefined : { outcome }) }).pipe(
      Effect.map(({ taskId, taskKey, criteria: moved }) =>
        moved.length === 0
          ? {}
          : {
              split: {
                criteria: moved,
                ...(taskId === undefined ? undefined : { taskId }),
                ...(taskKey === undefined ? undefined : { taskKey })
              }
            }
      ),
      Effect.catchTag('StepFailed', failed =>
        failed.code !== undefined && splitRefusals.has(failed.code) ? Effect.succeed({}) : Effect.fail(failed)
      )
    )
})

/** What Kitman filed for the Task since `known`, as a person approved a split at any Step: only criteria not yet moved. */
const laterSplits = (known: readonly TaskSplitEntry[], now: readonly TaskSplitEntry[]) => {
  const moved = movedCriteria(known)

  return now.flatMap(entry => {
    const criteria = entry.criteria.filter(criterion => !moved.has(criterion.trim()))

    return criteria.length === 0 ? [] : [{ ...entry, criteria }]
  })
}

/** Files each entry of the approved split. */
const filedSplits = (
  entries: readonly { readonly criteria: readonly string[]; readonly body: string }[],
  outcome: LoopOutcome | undefined
) =>
  Effect.map(
    Effect.forEach(
      entries,
      ({ criteria, body }, index) =>
        splitFiled({ position: index + 1, criteria, body, ...(outcome === undefined ? undefined : { outcome }) }),
      { concurrency: 'unbounded' }
    ),
    results => results.flatMap(({ split }) => (split === undefined ? [] : [split]))
  )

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

type Rallied = Exclude<Effect.Success<ReturnType<typeof rallied>>, Unchanged>

/** Reviews that each judged criteria the Task no longer had before Build gates on one that judges them as they are. */
const maxRejudges = 2

const staleCriteria =
  "The Task's acceptance criteria changed again after each review, so no review judged them as the Task has them now"

const answerClaims = (answers: readonly CriterionAnswer[], cases: readonly string[]) =>
  answers.map(answer => `Criterion ${answerLine(answer, cases)}`)

const noParkedState = 'follow_up_no_parked_state'

const earlierFiled = (given: typeof MinorsTask.Type) => `Earlier minor findings are filed as ${given.taskKey}.`

/**
 * Lists the last review's minors in the built Task's one follow-up Task, and says in "Left for later" where they are
 * filed. A Team with no state where a Task waits leaves them unfiled.
 */
const filedMinors = ({
  taskId,
  minors,
  title,
  revision,
  given
}: {
  readonly taskId: string | undefined
  readonly minors: readonly Minor[]
  readonly title: string
  readonly revision: string
  readonly given: typeof MinorsTask.Type | undefined
}) =>
  Effect.gen(function* () {
    if (taskId === undefined) return {}

    if (minors.length === 0)
      return given === undefined
        ? {}
        : { note: earlierFiled(given), followUp: { ...given, added: 0 } satisfies typeof FiledMinors.Type }

    const acceptanceCriteria = minors.map(minorCriterion)

    const filed = yield* followUp('minors-follow-up', {
      kind: 'minors',
      title: `Review follow-ups: ${title}`,
      body: `Review left these minor findings on the change; none of them blocked it. They were found on the head \`${revision}\`.`,
      acceptanceCriteria,
      promise: 'Each minor finding Review left on this change is fixed or dismissed.',
      existing: 'add_criteria'
    }).pipe(
      Effect.map(result => ({ ...result, added: result.created ? acceptanceCriteria.length : result.added })),
      Effect.catchTag('StepFailed', failed => (failed.code === noParkedState ? Effect.undefined : Effect.fail(failed)))
    )

    if (filed === undefined)
      return given === undefined
        ? {}
        : {
            note: `${earlierFiled(given)} These could not be filed, because the Team has no state where a Task waits:`,
            followUp: { ...given, added: 0, unfiled: minors.length } satisfies typeof FiledMinors.Type
          }

    const followUpTask: typeof FiledMinors.Type = { taskId: filed.taskId, taskKey: filed.taskKey, added: filed.added }

    return {
      note:
        given === undefined || given.taskId === filed.taskId
          ? `Filed as ${filed.taskKey}.`
          : `Filed as ${filed.taskKey}. ${earlierFiled(given)}`,
      followUp: followUpTask
    }
  })

/** A Rebuild's follow-up Task, with what this Build added to the same one before it. */
const followUpAfter = (before: typeof FiledMinors.Type | undefined, rebuilt: typeof FiledMinors.Type | undefined) =>
  before === undefined || rebuilt === undefined || before.taskId !== rebuilt.taskId
    ? rebuilt
    : { ...rebuilt, added: before.added + rebuilt.added }

/** What the head proves and what still stands, as the ChangeRequest says it and the Build's Output reports it. */
const gated = ({
  outcome,
  before,
  change,
  criteria,
  last,
  rounds,
  claims,
  cases,
  stale,
  minors,
  laterNote,
  split
}: {
  readonly split: Split
  /** The last review's minors, which "Left for later" lists. */
  readonly minors: readonly Minor[]
  /** Where they are filed, or why not, above them. */
  readonly laterNote: string | undefined
  readonly cases: readonly string[]
  /** The Task's criteria kept changing after each review, so none judged them as the Task has them now. */
  readonly stale: boolean
  readonly outcome: LoopOutcome | undefined
  readonly before: Effect.Success<ReturnType<typeof reproduced>>
  readonly change: Implemented
  /** The implementer's answers to the criteria the Task has now. */
  readonly criteria: readonly CriterionAnswer[]
  readonly last: Rallied
  /** Every round that reviewed, the last rally's and those before it. */
  readonly rounds: number
  readonly claims: readonly string[]
}) => {
  const { scope, settled } = last

  const verdict = evidenceGate({
    ...(outcome === undefined ? undefined : { outcome }),
    head: last.head,
    ...(before._tag === 'NotNeeded' ? undefined : { base: before.base }),
    ...(scope === undefined ? undefined : { review: scope }),
    ...(before._tag === 'Reproduced' ? { reproducing: before.check.name } : undefined),
    ...(change.documented === undefined ? undefined : { documented: change.documented.map(check => check.name) }),
    ...(change.rollback === undefined ? undefined : { rollback: change.rollback.name }),
    ...(last.conclusion === undefined ? undefined : { conclusion: last.conclusion })
  })

  const stopped = stoppedAs[last._tag]
  const findings = codeFindings(settled)
  const notRun = testsNotRunReasons(last.head)

  const reasons = verdict.settled ? [] : verdict.reasons

  const passedOnTarget =
    before._tag === 'Reproduced' && before.passedOnTarget !== undefined
      ? { name: before.check.name, target: before.passedOnTarget, tree: before.base.tree }
      : undefined

  const reportedReasons =
    passedOnTarget === undefined
      ? reasons
      : [
          ...reasons.filter(reason => !reason.startsWith(`${passedOnTarget.name} does not fail on the base tree `)),
          `${passedOnTarget.name} no longer fails on ${passedOnTarget.target} (tree ${passedOnTarget.tree}), so the reproduction is not taken for a fix`
        ]

  const afterMerge = criteria.flatMap(answer =>
    answer.status === 'after_merge' && reviewedAs(answer, cases, scope)?.status === 'after_merge'
      ? [{ criterion: answer.criterion, detail: answer.detail }]
      : []
  )

  const unmetAfterMerge = criteria.flatMap(answer =>
    answer.status === 'after_merge' && scope?.unmet.includes(answer.criterion) === true ? [answer.criterion] : []
  )

  // Review's finding of an after-merge criterion not done stands once, as the scope's unmet item.
  const replaced = new Set(unmetAfterMerge.map(criterion => `scope: ${criterion}`))

  const scopeItems = [
    ...unsettledItems({
      ...settled,
      open: settled.open.filter(finding => !replaced.has(finding.id)),
      standing: settled.standing.filter(entry => !replaced.has(entry.finding.id))
    }),
    ...unmetAfterMerge.map(criterion => `Review found the scope unmet: ${criterion}`)
  ]

  // An Outcome's gate may not read every check, so a failing one is reported here too, once.
  const unsettled = [
    ...new Set([
      ...reportedReasons,
      // The investigation gate settles on the conclusion alone, but this one ships with a change.
      ...notRun,
      ...brokenChecks(last.head).map(check => failsOn('head', check, last.head.tree)),
      ...scopeItems,
      ...last.conflicts,
      ...criteria.flatMap(answer =>
        answer.status === 'not_met' && (reviewedAs(answer, cases, scope, split)?.status ?? 'open') === 'open'
          ? [`Criterion not met: ${answer.criterion} (${answer.detail})`]
          : []
      ),
      ...criteria.flatMap(answer => {
        if (answer.status !== 'after_merge' || reviewedAs(answer, cases, scope) !== undefined) return []

        return [`Criterion not confirmed as after merge: ${answer.criterion} (${answer.detail})`]
      }),
      ...(stale ? [staleCriteria] : [])
    ])
  ]

  const body = changeRequestBody({
    summary: change.summary,
    ...(last.conclusion === undefined ? undefined : { conclusion: last.conclusion }),
    head: last.head,
    claims,
    unsettled,
    criteria: [
      ...criteria.map(answer => criterionLine(answer, cases, scope, split)),
      ...[...split.moved.keys()].flatMap(criterion =>
        criteria.some(answer => answer.criterion.trim() === criterion) ? [] : [movedLine(criterion, split)]
      )
    ],
    later: minors.map(laterLine),
    ...(laterNote === undefined ? undefined : { laterNote }),
    outOfScope: outOfScopeLines(last.outOfScope, scope),
    look: last.look,
    rounds,
    stopped
  })

  return {
    body,
    // The last round's Review passed on the head that ships, so it is the independent approval Conductor waits for.
    // Without one, Conductor waits for a person's.
    approves:
      unsettled.length === 0
        ? {
            head: last.head.revision,
            summary: `Review round ${rounds} passed with nothing blocking.`,
            review: last.review
          }
        : undefined,
    found: {
      revision: last.head.revision,
      tree: last.head.tree,
      settled: unsettled.length === 0,
      unsettled,
      rounds,
      stopped,
      criteria,
      ...(afterMerge.length === 0 ? undefined : { afterMerge }),
      ...(last.conclusion === undefined ? undefined : { conclusion: last.conclusion }),
      ...(notRun.length === 0 ? undefined : { notRun }),
      ...(findings.length === 0 ? undefined : { findings }),
      ...(last.outOfScope.length === 0 ? undefined : { outOfScopeFindings: last.outOfScope }),
      ...(scope === undefined ? undefined : { scope }),
      blockingCounts: last.blockingCounts,
      ...(last.look === undefined ? undefined : { look: last.look }),
      ...(last.criteria === undefined ? undefined : { judgedCriteria: last.criteria })
    }
  }
}

/** Files the "Show: <criterion>" Task of one after-merge criterion; each visit is a Step of its own. */
const showTask = step('show-task', {
  payload: {
    position: Schema.Finite,
    url: Schema.String,
    criterion: Schema.String,
    detail: Schema.String,
    merge: Schema.String
  },
  success: Schema.Struct({ taskId: Schema.String, taskKey: Schema.String }),
  key: ({ position }) => String(position),
  run: ({ url, criterion, detail, merge }) =>
    followUp('file', {
      kind: 'show',
      subject: [criterion],
      title: `Show: ${criterion}`,
      body: [
        'This acceptance criterion could only be shown after merge.',
        `ChangeRequest: ${url}`,
        `Implementer: ${detail}`,
        merge
      ].join('\n\n'),
      acceptanceCriteria: [criterion],
      promise: `The merged change shows: ${criterion}`,
      outcome: 'investigation',
      existing: 'keep'
    })
})

/** Files one "Show: <criterion>" Task per after-merge criterion of a merged change; the followUp Step bounds its identity. */
const shown = (url: string, built: Built, mergeRevision: string | undefined) =>
  Effect.gen(function* () {
    const merge =
      mergeRevision === undefined
        ? `The ChangeRequest was merged outside this Run; the last review read head ${built.revision}.`
        : `Merged as ${mergeRevision}.`

    const entries = built.afterMerge ?? []

    const results = yield* Effect.forEach(
      entries,
      ({ criterion, detail }, index) =>
        showTask({ position: index + 1, url, criterion, detail, merge }).pipe(
          // The Team has no state where a follow-up waits without starting a Run.
          Effect.catchTag('StepFailed', error =>
            error.code === 'follow_up_no_parked_state' ? Effect.undefined : Effect.fail(error)
          )
        ),
      { concurrency: 'unbounded' }
    )

    const filed: { criterion: string; taskId: string; taskKey: string }[] = []
    const unfiled: string[] = []

    for (const [index, task] of results.entries()) {
      const entry = entries[index]

      if (entry === undefined) continue

      if (task === undefined) unfiled.push(`- ${entry.criterion}`)
      else filed.push({ criterion: entry.criterion, taskId: task.taskId, taskKey: task.taskKey })
    }

    if (unfiled.length > 0)
      yield* note('show-tasks:unfiled', {
        text: [
          'These criteria can only be shown after merge and got no Show Task, because the Team has no state where a Task waits without starting a Run. They are still to show:',
          ...unfiled
        ].join('\n')
      })

    return filed
  })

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
 * reaches Conductor. It writes the Run's milestones to its Task: started, ChangeRequest opened, and failed, or blocked
 * instead of failed when it ends as `BuildBlocked`.
 */
const build = defineLoop({
  id: 'build',
  version: '4.12.0',
  title: 'Build',
  intent: 'task',
  reviewsScope: true,
  description: 'Implements a Task or words, reviews and fixes the change, and opens a ChangeRequest with its evidence.',
  input: BuildInput,
  output: BuildOutput,
  agents: { implementer: 'implementer', 'planned-implementer': 'planned-implementer', looker: 'looker' },
  checkout: 'write',
  offers: [
    { id: 'conductor', title: 'Conductor it to merge', loop: 'conductor', from: 'next' },
    { id: 'review', title: 'Review again', loop: 'review', from: 'next' },
    { id: 'tidy', title: 'Tidy', loop: 'tidy' },
    { id: 'retry', title: 'Retry with a steer', loop: 'build' }
  ],
  capabilities: [
    'agent_work',
    'verify',
    'change_request',
    'write_back',
    'post_comment',
    'approve_change_request',
    'create_tasks',
    'surfaces',
    'call',
    'ask'
  ],
  calls: (): readonly CalledLoop[] => [review, conductor, build],
  run: input =>
    Effect.gen(function* () {
      if (input.words === undefined && input.taskId === undefined)
        return yield* new BuildTargetMissing({ message: 'Give the words to build, or a Task' })

      if (input.outcome === 'performance')
        return yield* new BuildOutcomeRefused({
          message:
            'Build cannot prove a performance gain; start Hillclimb, which commits a benchmark and keeps only the changes Kitman measures faster'
        })

      // An open ChangeRequest already shows that the Task asks for a change.
      if (input.outcome === 'investigation' && (yield* runContext).continuing === undefined) {
        const asked = yield* phase('Prepare', deliverable({ words: input.words, domain: input.domain }))

        if (asked.deliverable === 'answer')
          return yield* new BuildOutcomeRefused({
            message: `Build lands a change to the repository, and this investigation asks only for an answer (${asked.reason}); start Research, which answers it in a reviewed report`
          })
      }

      const { words, taskId, outcome, domain } = input

      const { answeredOn, described, continuing, target, splitTold } = yield* phase(
        'Prepare',
        Effect.gen(function* () {
          yield* taskBased(input)

          const [, { acceptanceCriteria }, starting, told] = yield* Effect.all(
            [
              writeBack('write-back:started', { milestone: 'started' }),
              taskCriteria('criteria:start'),
              startingFrom(input),
              taskId !== undefined && input.taskSplit?.length === 0 ? toldOfSplits(taskId) : Effect.succeed(false)
            ],
            { concurrency: 'unbounded' }
          )

          const described = yield* surfaces('surfaces')

          return { answeredOn: acceptanceCriteria, ...starting, splitTold: told, described }
        })
      )

      const targetLabel = target ?? 'the default branch'

      // A Build that starts again takes in its target branch before its first check; a clean up-to-date sync runs nothing extra.
      const targetSync =
        continuing === undefined
          ? undefined
          : yield* syncBase('sync', { agent: 'implementer', ...(target === undefined ? undefined : { target }) })

      if (targetSync?.status === 'merged' && targetSync.settled.length > 0)
        yield* note('sync:resolved', {
          text: `Merged ${targetLabel} into the branch before the first check and resolved conflicts in: ${targetSync.settled.join(', ')}.`
        })
      else if (targetSync?.status === 'conflict') {
        const message = `Could not merge ${targetLabel} into the branch before the first check: ${targetSync.files.join(', ')} (${targetSync.reason}).`

        yield* note('sync:conflict', { kind: 'blocker', text: message })

        return yield* new BuildBlocked({ message })
      }

      const targetMerged = targetSync?.status === 'merged' ? targetLabel : undefined
      const cases = listedCases(input.taskOutOfScope)

      // Kitman files a split when a person approves it, whichever Step asked; splitOff here finds what it filed.
      const readsSplit = taskId !== undefined && input.taskSplit?.length === 0 && splitTold
      const offersSplit = readsSplit && continuing === undefined
      const filesSplits = taskId !== undefined && input.taskSplit !== undefined

      const earlierSplits = input.taskSplit ?? []

      // A function, as `runImplemented` is, so the outline shows its Step in the phase that runs it.
      const runReproduced = () =>
        reproduced({
          words,
          outcome,
          continuing,
          ...(targetMerged === undefined ? undefined : { targetMerged }),
          ...(domain === undefined ? undefined : { domain })
        })

      const runImplemented = (reproducing?: typeof SuggestedCheck.Type) =>
        phase(
          'Implement',
          Effect.gen(function* () {
            const made = yield* implemented({
              ...(offersSplit ? { offersSplit } : undefined),
              ...(earlierSplits.length === 0 ? undefined : { taskSplit: earlierSplits }),
              words,
              taskId,
              outcome,
              ...(domain === undefined ? undefined : { domain }),
              continuing,
              ...(cases.length === 0 ? undefined : { cases }),
              ...(reproducing === undefined ? undefined : { reproducing }),
              ...(input.planReviewed === true ? { planReviewed: true } : undefined),
              verifyReproducing: false
            })

            return {
              change: made,
              splits: [...earlierSplits, ...(readsSplit ? yield* filedSplits(made.split ?? [], outcome) : [])]
            }
          })
        )

      // A refactor's baseline verification does not block `implemented`, so both run concurrently.
      const [before, { change, splits: implementedSplits }] =
        outcome === 'refactor'
          ? yield* Effect.all([phase('Reproduce', runReproduced()), runImplemented()], { concurrency: 'unbounded' })
          : yield* Effect.gen(function* () {
              // Called for every Outcome, as a fork's Layer may prove one of the others.
              const repro = needsProofFromBefore(outcome)
                ? yield* phase('Reproduce', runReproduced())
                : yield* runReproduced()

              if (repro._tag === 'Reproduced' && repro.passedOnTarget !== undefined)
                yield* note('reproduced:passed-on-target', {
                  text: `${repro.check.name} no longer fails on ${repro.passedOnTarget} (tree ${repro.base.tree}), so the reproduction is not taken for a fix.`
                })

              const impl = yield* runImplemented(repro._tag === 'Reproduced' ? repro.check : undefined)

              return [repro, impl] as const
            })

      let splits = implementedSplits
      const unsplit = new Set<string>()

      let split: Split = {
        moved: movedCriteria(splits),
        unsplit,
        asked: new Set((input.taskSplitAsked ?? []).map(item => item.trim()))
      }

      // Every criterion answered or named split that no Task took is answered not met, and only Review settles it.
      const splitAs = (given: readonly CriterionAnswer[]) => {
        const named = [
          ...(change.split ?? []).flatMap(entry => entry.criteria),
          ...given.flatMap(answer => (answer.status === 'split' ? [answer.criterion] : []))
        ]

        for (const criterion of named) if (!split.moved.has(criterion.trim())) unsplit.add(criterion.trim())

        return splitAnswers(given, split)
      }

      const splitOutput = () => (splits.length === 0 ? undefined : { split: splits })
      const firstAnswers = splitAs(change.criteria)

      // The implementer re-binds the reproducing check when it renamed or moved the test.
      const reproducing = before._tag === 'Reproduced' ? (change.reproducing ?? before.check) : undefined
      const proven = [...(reproducing === undefined ? [] : [reproducing]), ...proofsOf(outcome, change)]

      const rallying = {
        fixer: 'implementer',
        target,
        outcome,
        suggested: change.checks ?? [],
        extra: proven.length === 0 ? undefined : proven,
        ...(reproducing === undefined ? undefined : { reproducing }),
        ...(change.conclusion === undefined ? undefined : { conclusion: change.conclusion }),
        deliveredBy: input.changeRequestId,
        ...(described.surfaces.length === 0 ? undefined : { look: { described, looker: 'looker' } })
      }

      // A later rally runs the reproducing check, and has the conclusion reviewed, as the last one left them.
      const rallyingFrom = ({ reproducing: bound, conclusion }: Rallied) => ({
        ...rallying,
        ...(conclusion === undefined ? undefined : { conclusion }),
        ...(bound === undefined
          ? undefined
          : {
              reproducing: bound,
              extra: rallying.extra?.map(check => (check.name === bound.name ? bound : check))
            })
      })

      const judging = (answers: readonly CriterionAnswer[], on: readonly string[] | undefined) => ({
        unmetCriteria: answeredAs(answers, cases, 'not_met', split),
        unsplitCriteria: answers.flatMap(answer => (isUnsplit(answer, split) ? [answer.criterion] : [])),
        metCriteria: answeredAs(answers, cases, 'met'),
        afterMergeCriteria: answeredAs(answers, cases, 'after_merge'),
        answeredCriteria: on
      })

      const nothingToDo = ({ head, reverted }: Unchanged): NothingToDoEnd => ({
        status: 'nothing_to_do',
        output: {
          status: 'nothing_to_do',
          summary: change.summary,
          claims: change.claims,
          criteria: firstAnswers,
          ...(change.conclusion === undefined ? undefined : { conclusion: change.conclusion }),
          ...splitOutput(),
          revision: head.revision,
          tree: head.tree,
          ...(reverted ? { reverted: true } : undefined)
        }
      })

      const rally = yield* rallied({
        ...rallying,
        maxRounds: input.maxRounds ?? 3,
        claims: [...change.claims, ...answerClaims(firstAnswers, cases)],
        reviewed: input.reviewed,
        earlier: input.earlier,
        outOfScopeFindings: input.outOfScopeFindings,
        scope: input.scope,
        judgedCriteria: input.judgedCriteria,
        ...judging(firstAnswers, answeredOn)
      })

      if (rally._tag === 'Unchanged') return nothingToDo(rally)

      let last: Rallied = rally
      let rounds = rally.round
      let nextRound = (rally.lastRound ?? rally.round) + 1
      let claims = rally.claims
      let answers = firstAnswers
      let answersOn = answeredOn
      let stale = false

      // A person may edit the Task's criteria after the last review: Build gates only on one that judged them as they are.
      for (let rejudges = 0; answeredOn !== undefined; rejudges++) {
        const now = (yield* currentCriteria({})).acceptanceCriteria

        if (now === undefined) break
        const reviewedNow = last.criteria !== undefined && sameCriteria(last.criteria, now)
        const answeredNow = answersOn !== undefined && sameCriteria(answersOn, now)

        if (reviewedNow && answeredNow) break

        if (rejudges === maxRejudges) {
          stale = true
          break
        }

        if (!answeredNow) {
          const stated = answerClaims(answers, cases)

          answers = splitAs((yield* phase('Implement', reanswered({ criteria: now, cases }))).criteria)
          answersOn = now
          claims = [...claims.filter(claim => !stated.includes(claim)), ...answerClaims(answers, cases)]
        }

        if (reviewedNow) continue

        const again = yield* rallied({
          ...rallyingFrom(last),
          firstRound: nextRound,
          maxRounds: 1,
          claims,
          reviewed: last.head.revision,
          earlier: codeFindings(last.settled),
          outOfScopeFindings: last.outOfScope,
          judgedCriteria: last.criteria,
          ...judging(answers, answersOn)
        })

        if (again._tag === 'Unchanged') return nothingToDo(again)

        last = again
        rounds += again.round
        nextRound = (again.lastRound ?? nextRound + again.round - 1) + 1
        claims = again.claims
      }

      // A split a person approved after implement, at a fix Step say, moves its criteria too.
      const later = filesSplits ? laterSplits(splits, (yield* taskSplit('split:filed')).taskSplit ?? []) : []

      if (later.length > 0) {
        const stated = answerClaims(answers, cases)

        splits = [...splits, ...later]
        split = { ...split, moved: movedCriteria(splits) }

        for (const criterion of split.moved.keys()) unsplit.delete(criterion)
        answers = splitAnswers(answers, split)
        claims = [...claims.filter(claim => !stated.includes(claim)), ...answerClaims(answers, cases)]
      }

      const minors = minorsOf(last.settled, last.outOfScope)

      const filed = yield* filedMinors({
        taskId,
        minors,
        title: change.title,
        revision: last.head.revision,
        given: input.minorsTask
      })

      const gate = gated({
        outcome,
        before,
        change,
        criteria: answers,
        last,
        rounds,
        claims,
        cases,
        stale,
        minors,
        laterNote: filed.note,
        split
      })

      const { changeRequest, approval } = yield* opened({
        title: change.title,
        body: gate.body,
        continues: input.changeRequestId === undefined ? undefined : continuing,
        report: 'kitman-build',
        settled: gate.approves
      })

      let built: Built = {
        ...gate.found,
        ...splitOutput(),
        ...(filed.followUp === undefined ? undefined : { followUp: filed.followUp }),
        ...(approval === undefined ? undefined : { approval })
      }

      // Each end's `status` names it in the outline; the Output has none.
      if (input.land === false) return { status: 'left_open', output: outputOf(input, changeRequest, built) }

      return yield* phase(
        'Land',
        Effect.gen(function* () {
          for (let rebuilds = 0; built.unsettled.length > 0;) {
            const decided = yield* standing({
              changeRequest,
              unsettled: built.unsettled,
              revision: built.revision,
              findings: built.findings,
              outOfScopeFindings: built.outOfScopeFindings,
              scope: built.scope,
              blockingCounts: built.blockingCounts,
              again: rebuilds < (input.maxRebuilds ?? 1),
              criteria: built.judgedCriteria,
              ...(built.followUp === undefined
                ? undefined
                : { minorsTask: { taskId: built.followUp.taskId, taskKey: built.followUp.taskKey } }),
              build: input
            })

            if (decided._tag === 'TakenOver')
              return { status: 'taken_over', output: outputOf(input, changeRequest, built) }

            if (decided._tag === 'RebuildUnchanged') return { status: 'nothing_to_do', output: decided.built }

            if (decided.rejudged !== true) rebuilds++
            const { followUp: rebuiltFollowUp, ...rebuilt } = decided.built
            const carried = followUpAfter(built.followUp, rebuiltFollowUp)

            built = {
              ...rebuilt,
              ...(rebuilt.split === undefined && built.split !== undefined ? { split: built.split } : undefined),
              ...(carried === undefined ? undefined : { followUp: carried })
            }
          }

          const builtLook = built.look ?? []
          const lookFindingIds = new Set(builtLook.flatMap(entry => entry.findings).map(finding => finding.id))

          const sourceOf = (finding: {
            readonly id: string
            readonly subject?: { readonly kind?: string }
          }): 'look' | 'review' =>
            finding.subject?.kind === 'surface' || lookFindingIds.has(finding.id) ? 'look' : 'review'

          const minorNote = built.followUp === undefined ? 'minor (left open)' : `filed in ${built.followUp.taskKey}`
          const openSeen = new Set<string>()
          const fromCurrentRally = built.revision === last.head.revision

          const settledFindings: SettledFinding[] = fromCurrentRally
            ? [
                ...last.settled.open.flatMap(finding => {
                  if (isCheckFinding(finding.id) || openSeen.has(finding.id)) return []
                  openSeen.add(finding.id)

                  return [
                    {
                      id: finding.id,
                      severity: finding.severity,
                      source: sourceOf(finding),
                      detail: finding.detail,
                      settlement: isBlocking(finding) ? 'open' : minorNote
                    }
                  ]
                }),
                ...last.settled.withdrawn.map(({ finding }) => ({
                  id: finding.id,
                  severity: finding.severity,
                  source: sourceOf(finding),
                  detail: finding.detail,
                  settlement: 'withdrawn'
                })),
                ...last.settled.standing.map(({ finding }) => ({
                  id: finding.id,
                  severity: finding.severity,
                  source: sourceOf(finding),
                  detail: finding.detail,
                  settlement: 'dispute stands'
                })),
                ...last.outOfScope.map(finding => ({
                  id: finding.id,
                  severity: finding.severity,
                  source: sourceOf(finding),
                  detail: finding.detail,
                  settlement: 'out of scope'
                }))
              ]
            : [
                ...(built.findings ?? []).flatMap(finding => {
                  if (isCheckFinding(finding.id) || openSeen.has(finding.id)) return []
                  openSeen.add(finding.id)

                  return [
                    {
                      id: finding.id,
                      severity: finding.severity,
                      source: sourceOf(finding),
                      detail: finding.detail,
                      settlement: isBlocking(finding) ? 'open' : minorNote
                    }
                  ]
                }),
                ...(built.outOfScopeFindings ?? []).map(finding => ({
                  id: finding.id,
                  severity: finding.severity,
                  source: sourceOf(finding),
                  detail: finding.detail,
                  settlement: 'out of scope'
                }))
              ]

          const conducted = yield* landed({
            changeRequestId: changeRequest.id,
            changeRequestNumber: changeRequest.number,
            builtHead: built.revision,
            ...(built.look === undefined ? undefined : { look: built.look }),
            ...(settledFindings.length === 0 ? undefined : { findings: settledFindings }),
            notRun: built.notRun,
            taskId,
            branch: input.branch,
            ...ownDeliveryTarget(input)
          })

          const showTasks =
            conducted.status === 'merged' && taskId !== undefined
              ? yield* shown(changeRequest.url, built, conducted.revision)
              : []

          return {
            status: 'landed',
            output: {
              ...outputOf(input, changeRequest, built),
              unsettled: [...built.unsettled, ...unlanded(conducted)],
              landed: conducted,
              ...(showTasks.length === 0 ? undefined : { showTasks })
            }
          }
        })
      )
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

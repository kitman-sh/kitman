import {
  type CalledLoop,
  type ChildSettled,
  branch,
  closeChangeRequest,
  comparisonTasks,
  defineLoop,
  deleteBranch,
  nextEvents,
  openQuestion,
  QuestionSettled,
  questionSettledEvent,
  runContext,
  runSettledEvent,
  runTelemetry,
  startChild
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import build from './build'
import { BuildOutput, isNothingToDo } from './build-schemas'

const SetupKind = Schema.Literals(['current', 'vm'])

type SetupKind = typeof SetupKind.Type

/** Refused because the Loop may only be started by a person or received an invalid count answer. */
export class CompareSetupsRefused extends Schema.TaggedError<CompareSetupsRefused>()('CompareSetupsRefused', {
  message: Schema.String
}) {}

const recommendTen = '10 Tasks (about 20 Builds)'

const fiveOption = '5 Tasks (about 10 Builds)'

const fifteenOption = '15 Tasks (about 30 Builds)'

const ownNumberOption = 'Own number'

const notNowOption = 'Not now'

const countQuestionOptions = [
  { value: recommendTen, description: 'Recommended balance between signal and cost.' },
  { value: fiveOption, description: 'Smaller run for a quick check.' },
  { value: fifteenOption, description: 'Larger run for a tighter read.' },
  { value: ownNumberOption, description: 'Answer with your own number of Tasks.' },
  { value: notNowOption, description: 'Stop without starting any Build.' }
] as const

const TaskSpec = Schema.Struct({
  taskId: Schema.String.annotate({ description: 'The Task id to rebuild in both setups.' }),
  taskKey: Schema.optionalKey(Schema.String).annotate({ description: 'The Task key, such as KIT-123.' }),
  title: Schema.String.annotate({ description: "The Task's title, passed to both Builds without the real change." }),
  description: Schema.optionalKey(Schema.String).annotate({ description: "The Task's description." }),
  acceptanceCriteria: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "The Task's acceptance criteria, passed to both Builds."
  }),
  repoBindingId: Schema.String.annotate({ description: 'The repository holding the merged change.' }),
  baseRevision: Schema.String.annotate({
    description: 'The revision right before the original change merged, where both Builds start.'
  }),
  mergedChangeRequestId: Schema.optionalKey(Schema.String).annotate({
    description: 'The original merged ChangeRequest id, recorded for provenance and never passed to the Builds.'
  }),
  reviewPassed: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Whether the original change had a passing Review.'
  }),
  completedAt: Schema.optionalKey(Schema.String).annotate({
    description: 'When the Task finished, used to pick the newest ones.'
  })
})

export type CompareTaskSpec = typeof TaskSpec.Type

const SelectedTask = Schema.Struct({
  taskId: Schema.String,
  taskKey: Schema.optionalKey(Schema.String),
  title: Schema.String,
  repoBindingId: Schema.String,
  baseRevision: Schema.String
})

const SetupBuildResult = Schema.Struct({
  setup: SetupKind,
  runId: Schema.optionalKey(Schema.String),
  branch: Schema.String,
  finished: Schema.Boolean,
  whyNot: Schema.optionalKey(Schema.String),
  durationMs: Schema.Int,
  tokens: Schema.Int,
  networkHostRefused: Schema.Array(Schema.String),
  networkHostsRequested: Schema.Array(Schema.String),
  environmentsLost: Schema.Int,
  changeRequestClosed: Schema.optionalKey(Schema.Boolean),
  branchDeleted: Schema.Boolean,
  childBranchDeleted: Schema.optionalKey(Schema.Boolean)
})

export type SetupBuildResult = typeof SetupBuildResult.Type

const PairResult = Schema.Struct({
  taskId: Schema.String,
  taskKey: Schema.optionalKey(Schema.String),
  repoBindingId: Schema.String,
  baseRevision: Schema.String,
  order: Schema.Tuple([SetupKind, SetupKind]),
  current: SetupBuildResult,
  vm: SetupBuildResult
})

export type PairResult = typeof PairResult.Type

const SetupTotals = Schema.Struct({
  builds: Schema.Int,
  finished: Schema.Int,
  failed: Schema.Int,
  durationMs: Schema.Int,
  tokens: Schema.Int,
  networkHostRefused: Schema.Array(Schema.String),
  networkHostsRequested: Schema.Array(Schema.String),
  environmentsLost: Schema.Int
})

const CleanupSummary = Schema.Struct({
  branchesCreated: Schema.Int,
  branchesDeleted: Schema.Int,
  changeRequestsClosed: Schema.Int
})

const CompareStatus = Schema.Literals(['completed', 'paused', 'waiting', 'declined', 'insufficient_tasks'])

const CompareVerdict = Schema.Literals(['pass', 'fail', 'pending'])

export const CompareSetupsInput = Schema.Struct({
  count: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
    description: 'How many past Tasks to compare; without it, a human-only Question asks before any Build starts.'
  }),
  tasks: Schema.optional(Schema.Array(TaskSpec)).annotate({
    description:
      'Past Tasks to compare; without it, the newest finished Tasks with a merged change and passing Review are spread over the Workspace repositories.'
  }),
  harness: Schema.optional(Schema.Literals(['claude', 'codex', 'pi', 'opencode', 'antigravity'])).annotate({
    description: 'The Harness both Builds share so setup is the only variable.'
  }),
  model: Schema.optional(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128), Schema.isPattern(/^\S(?:.*\S)?$/u))
  ).annotate({
    description: 'The model both Builds share so setup is the only variable.'
  }),
  stopAfterPair: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
    description: 'Stop after this many completed Task pairs so the comparison can be resumed.'
  }),
  priorResults: Schema.optional(Schema.Array(PairResult)).annotate({
    description: 'Completed Task pairs from an earlier run, skipped on resume so they are not rebuilt.'
  }),
  comparisonId: Schema.optional(Schema.String).annotate({
    description: 'Stable comparison identifier used in `compare/<run>/<task>/<setup>` branches when resuming.'
  })
})

export const CompareSetupsOutput = Schema.Struct({
  status: CompareStatus.annotate({
    description:
      'Whether the comparison completed, paused after a pair, is waiting on the count Question, was declined, or lacked eligible Tasks.'
  }),
  verdict: CompareVerdict.annotate({
    description:
      'pass when `vm` finished within `Math.ceil(pairs.length / 10)` fewer Tasks than `current`, fail when beyond that line, or pending.'
  }),
  comparisonId: Schema.String.annotate({
    description: 'Identifier used in `compare/<run>/<task>/<setup>` branch names and when resuming.'
  }),
  questionId: Schema.optional(Schema.String).annotate({
    description: 'The open human-only Question id when `status` is `waiting`.'
  }),
  allowedGap: Schema.Int.annotate({
    description: 'How many fewer Tasks `vm` may finish than `current`: one for every 10 Tasks or part of 10.'
  }),
  selectedTasks: Schema.Array(SelectedTask).annotate({
    description: 'The past Tasks chosen for comparison, spread across repositories.'
  }),
  pairs: Schema.Array(PairResult).annotate({
    description: 'Per-Task results for both `current` and `vm`, including finish status, telemetry and cleanup.'
  }),
  remainingTasks: Schema.Array(TaskSpec).annotate({
    description: 'Tasks not yet built when `status` is `paused`, to pass back on resume.'
  }),
  totals: Schema.Struct({
    current: SetupTotals,
    vm: SetupTotals
  }).annotate({
    description: 'Aggregated counts, timing, tokens, refused/requested hosts and lost Environments for each setup.'
  }),
  cleanup: CleanupSummary.annotate({
    description: 'How many comparison branches were created and deleted, and how many ChangeRequests were closed.'
  })
})

export type CompareSetupsInput = typeof CompareSetupsInput.Type

export type CompareSetupsOutput = typeof CompareSetupsOutput.Type

/** One fewer Task for every 10 Tasks, or part of 10, may finish in `vm`. */
export const allowedVmGap = (taskCount: number) => Math.ceil(taskCount / 10)

const branchSegment = (raw: string) =>
  raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^-+|-+$/gu, '') || 'task'

const childRunBranch = (runId: string) => `kitman/run/${runId}`

const comparisonBranch = (comparisonId: string, taskSlug: string, setup: SetupKind) =>
  `compare/${branchSegment(comparisonId)}/${branchSegment(taskSlug)}/${setup}`

const taskSlugOf = (task: CompareTaskSpec) => branchSegment(task.taskKey ?? task.taskId)

const taskLabelOf = (task: CompareTaskSpec) => task.taskKey ?? task.taskId

/** Builds the Build prompt strictly from the Task's own words and criteria, with no hint of the real change. */
export const taskBuildWords = (task: CompareTaskSpec) => {
  const parts = [task.title]

  if (task.description !== undefined && task.description.trim() !== '') parts.push(task.description.trim())

  if (task.acceptanceCriteria !== undefined && task.acceptanceCriteria.length > 0)
    parts.push(['Acceptance criteria:', ...task.acceptanceCriteria.map(item => `- ${item}`)].join('\n'))

  return parts.join('\n\n')
}

/**
 * Selects eligible past Tasks (with a base revision and a passing Review), newest first, spread round-robin across
 * repositories, up to `count`.
 */
export const selectComparisonTasks = (tasks: readonly CompareTaskSpec[], count: number): readonly CompareTaskSpec[] => {
  const eligible = tasks
    .filter(task => task.baseRevision.trim() !== '' && task.reviewPassed === true)
    .toSorted((left, right) => {
      const leftTime = left.completedAt === undefined ? '' : left.completedAt
      const rightTime = right.completedAt === undefined ? '' : right.completedAt

      if (leftTime !== rightTime) return rightTime.localeCompare(leftTime)

      return taskLabelOf(left).localeCompare(taskLabelOf(right))
    })

  const byRepo = new Map<string, CompareTaskSpec[]>()

  for (const task of eligible) {
    const existing = byRepo.get(task.repoBindingId)

    if (existing === undefined) byRepo.set(task.repoBindingId, [task])
    else existing.push(task)
  }

  const buckets = [...byRepo.values()]
  const selected: CompareTaskSpec[] = []

  for (let round = 0; selected.length < count; round++) {
    let added = false

    for (const bucket of buckets) {
      const item = bucket[round]

      if (item !== undefined && selected.length < count) {
        selected.push(item)
        added = true
      }
    }

    if (!added) break
  }

  return selected
}

const parsePositiveCount = (answer: string): number | undefined => {
  const trimmed = answer.trim()
  const match = /^(\d+)(?:\s+tasks?\b.*)?$/iu.exec(trimmed)

  if (match === null) return undefined
  const value = Number.parseInt(match[1] ?? '', 10)

  return Number.isSafeInteger(value) && value >= 1 ? value : undefined
}

const uniqueStrings = (values: readonly string[]) => [...new Set(values)]

const summarizeSetup = (results: readonly SetupBuildResult[]): typeof SetupTotals.Type => ({
  builds: results.length,
  finished: results.filter(item => item.finished).length,
  failed: results.filter(item => !item.finished).length,
  durationMs: results.reduce((sum, item) => sum + item.durationMs, 0),
  tokens: results.reduce((sum, item) => sum + item.tokens, 0),
  networkHostRefused: uniqueStrings(results.flatMap(item => item.networkHostRefused)),
  networkHostsRequested: uniqueStrings(results.flatMap(item => item.networkHostsRequested)),
  environmentsLost: results.reduce((sum, item) => sum + item.environmentsLost, 0)
})

const totalsOf = (pairs: readonly PairResult[]) => ({
  current: summarizeSetup(pairs.map(pair => pair.current)),
  vm: summarizeSetup(pairs.map(pair => pair.vm))
})

const cleanupOf = (pairs: readonly PairResult[]): typeof CleanupSummary.Type => {
  const builds = pairs.flatMap(pair => [pair.current, pair.vm])

  return {
    branchesCreated: builds.length,
    branchesDeleted:
      builds.filter(item => item.branchDeleted).length + builds.filter(item => item.childBranchDeleted === true).length,
    changeRequestsClosed: builds.filter(item => item.changeRequestClosed === true).length
  }
}

const verdictOf = (
  status: typeof CompareStatus.Type,
  pairs: readonly PairResult[],
  totals: { readonly current: typeof SetupTotals.Type; readonly vm: typeof SetupTotals.Type }
): typeof CompareVerdict.Type => {
  if (status !== 'completed') return 'pending'
  const gap = totals.current.finished - totals.vm.finished

  return gap <= allowedVmGap(pairs.length) ? 'pass' : 'fail'
}

const emptyOutput = (
  status: typeof CompareStatus.Type,
  comparisonId: string,
  extra: Partial<Pick<CompareSetupsOutput, 'questionId' | 'selectedTasks' | 'remainingTasks' | 'pairs'>> = {}
): CompareSetupsOutput => {
  const pairs = extra.pairs ?? []
  const totals = totalsOf(pairs)

  return {
    status,
    verdict: verdictOf(status, pairs, totals),
    comparisonId,
    ...(extra.questionId === undefined ? undefined : { questionId: extra.questionId }),
    allowedGap: allowedVmGap(pairs.length),
    selectedTasks: extra.selectedTasks ?? [],
    pairs,
    remainingTasks: extra.remainingTasks ?? [],
    totals,
    cleanup: cleanupOf(pairs)
  }
}

const isChildSettled = Schema.is(
  Schema.Struct({
    runId: Schema.String,
    parentRunId: Schema.String,
    loop: Schema.String,
    status: Schema.Literals(['completed', 'failed', 'canceled', 'expired']),
    step: Schema.optionalKey(Schema.String),
    output: Schema.optionalKey(Schema.Json),
    outputTooLarge: Schema.optionalKey(Schema.Boolean),
    failure: Schema.optionalKey(
      Schema.Struct({
        summary: Schema.optionalKey(Schema.String),
        code: Schema.optionalKey(Schema.String)
      })
    )
  })
)

const isQuestionSettled = Schema.is(QuestionSettled)

const isTextAnswer = Schema.is(Schema.String)

type BuildEvaluation = {
  readonly finished: boolean
  readonly whyNot?: string
  readonly changeRequestNumber?: string
  readonly head?: string
}

const evaluateBuild = (settled: ChildSettled | undefined): BuildEvaluation => {
  if (settled === undefined) return { finished: false, whyNot: 'Build did not settle' }

  if (settled.status !== 'completed')
    return { finished: false, whyNot: settled.failure?.summary ?? settled.failure?.code ?? `Build ${settled.status}` }

  if (settled.output === undefined)
    return {
      finished: false,
      whyNot: settled.outputTooLarge === true ? 'Build output was too large' : 'Build produced no output'
    }

  const decoded = Schema.decodeUnknownOption(BuildOutput)(settled.output)

  if (Option.isNone(decoded)) return { finished: false, whyNot: 'Build output did not match BuildOutput schema' }

  const output = decoded.value

  if (isNothingToDo(output))
    return {
      finished: false,
      whyNot: output.summary.trim() === '' ? 'Nothing to do' : `Nothing to do: ${output.summary}`,
      ...(output.changeRequest === undefined
        ? undefined
        : { changeRequestNumber: output.changeRequest.number, head: output.revision })
    }

  const cr = { changeRequestNumber: output.changeRequest.number, head: output.revision }

  if (output.notRun !== undefined && output.notRun.length > 0)
    return { finished: false, whyNot: `Checks did not pass: ${output.notRun.join('; ')}`, ...cr }

  const lastBlocking = output.blockingCounts?.at(-1)

  if (!output.settled || output.unsettled.length > 0 || (lastBlocking !== undefined && lastBlocking > 0))
    return {
      finished: false,
      whyNot:
        output.unsettled.length > 0
          ? output.unsettled.join('; ')
          : `Review stopped with blocking findings (${output.stopped})`,
      ...cr
    }

  return { finished: true, ...cr }
}

/** Extracts a hostname from real `refused <host>: <reason>` transcript text, JSON, or key/value strings. */
export const hostFromText = (text: string): string => {
  const refusedMatch = /^refused\s+([^\s:;]+)(?::|$)/iu.exec(text.trim())

  if (refusedMatch !== null && refusedMatch[1] !== undefined) return refusedMatch[1]

  const jsonMatch = /"host"\s*:\s*"([^"]+)"/u.exec(text)

  if (jsonMatch !== null && jsonMatch[1] !== undefined) return jsonMatch[1]

  const match = /\b(?:host|address)\s*[:=]\s*([^\s,;]+)/iu.exec(text)

  if (match !== null && match[1] !== undefined) return match[1]

  return text.trim()
}

const askForCount = () =>
  Effect.gen(function* () {
    const opened = yield* openQuestion('ask-count', {
      prompt: 'How many past Tasks should this comparison rebuild in both `current` and `vm` setups?',
      options: countQuestionOptions,
      recommended: recommendTen,
      recommendationReason: '10 Tasks (about 20 Builds) gives a meaningful pass/fail line of 1 fewer in vm.',
      humanOnly: true
    })

    const batch = yield* nextEvents('wait-count', {
      types: [questionSettledEvent],
      correlate: { runId: opened.runId },
      after: 0
    })

    const answered = batch.events.find(
      event =>
        event.type === questionSettledEvent &&
        isQuestionSettled(event.data) &&
        event.data.questionId === opened.questionId
    )

    if (answered === undefined || !isQuestionSettled(answered.data))
      return { kind: 'waiting' as const, questionId: opened.questionId }

    if (answered.data.status === 'no_longer_needed') return { kind: 'declined' as const }

    if (answered.data.by !== 'person' || !isTextAnswer(answered.data.answer))
      return yield* new CompareSetupsRefused({
        message: 'Only a person may choose how many Tasks compare-setups builds'
      })

    const answer = answered.data.answer.trim()

    if (answer.toLowerCase() === 'not now') return { kind: 'declined' as const }

    if (answer === ownNumberOption) {
      const own = yield* openQuestion('ask-own-count', {
        prompt: 'Enter the number of past Tasks to compare in both `current` and `vm` setups.',
        freeText: true,
        informationOnly: true,
        recommendationReason: 'No default is set; a person chooses the exact number of Tasks.',
        humanOnly: true
      })

      const ownBatch = yield* nextEvents('wait-own-count', {
        types: [questionSettledEvent],
        correlate: { runId: own.runId },
        after: batch.cursor
      })

      const ownAnswered = ownBatch.events.find(
        event =>
          event.type === questionSettledEvent &&
          isQuestionSettled(event.data) &&
          event.data.questionId === own.questionId
      )

      if (ownAnswered === undefined || !isQuestionSettled(ownAnswered.data))
        return { kind: 'waiting' as const, questionId: own.questionId }

      if (
        ownAnswered.data.status === 'no_longer_needed' ||
        ownAnswered.data.by !== 'person' ||
        !isTextAnswer(ownAnswered.data.answer)
      )
        return ownAnswered.data.status === 'no_longer_needed'
          ? { kind: 'declined' as const }
          : yield* new CompareSetupsRefused({
              message: 'Only a person may choose how many Tasks compare-setups builds'
            })

      if (ownAnswered.data.answer.trim().toLowerCase() === 'not now') return { kind: 'declined' as const }

      const parsedOwn = parsePositiveCount(ownAnswered.data.answer)

      if (parsedOwn === undefined)
        return yield* new CompareSetupsRefused({
          message: `Expected a positive whole number of Tasks, got "${ownAnswered.data.answer}"`
        })

      return { kind: 'count' as const, count: parsedOwn, cursor: ownBatch.cursor }
    }

    const parsed = parsePositiveCount(answer)

    if (parsed === undefined)
      return yield* new CompareSetupsRefused({
        message: `Expected a count option or positive whole number, got "${answer}"`
      })

    return { kind: 'count' as const, count: parsed, cursor: batch.cursor }
  })

/**
 * Compares today's setup (`current`) against Environments (`vm`) by rebuilding past Tasks twice from the revision
 * before each change merged, alternating order between Tasks with at most two Builds running at once. Only a person
 * may start it, and no Build starts until a person has chosen how many Tasks to run.
 */
export default defineLoop({
  id: 'compare-setups',
  version: '1.0.0',
  title: 'Compare setups',
  description: "Builds past Tasks in today's setup and in Environments, and reports which finished.",
  intent: {
    goal: 'Build past Tasks in today’s setup and in Environments, and report which finished.',
    doneWhen: [
      "The Output's `status` is one of `completed`, `paused`, `waiting`, `declined` and `insufficient_tasks`.",
      "The Output's `verdict` says pass, fail or pending, and `pairs`, `totals` and `cleanup` record the results."
    ]
  },
  input: CompareSetupsInput,
  output: CompareSetupsOutput,
  agents: {},
  checkout: 'none',
  capabilities: [
    'call',
    'ask',
    'create_branch',
    'change_request',
    'approve_change_request',
    'merge_change_request',
    'read_transcripts'
  ],
  calls: (): readonly CalledLoop[] => [build],
  run: input =>
    Effect.gen(function* () {
      const context = yield* runContext

      if (context.startedBy.kind !== 'person')
        return yield* new CompareSetupsRefused({
          message: 'Only a person may start compare-setups'
        })

      const comparisonId =
        input.comparisonId ?? branchSegment(context.runId ?? context.branch ?? context.startedBy.userId)

      let eventCursor = 0
      let requestedCount = input.count

      if (requestedCount === undefined) {
        const answer = yield* askForCount()

        if (answer.kind === 'waiting') return emptyOutput('waiting', comparisonId, { questionId: answer.questionId })

        if (answer.kind === 'declined') return emptyOutput('declined', comparisonId)

        requestedCount = answer.count
        eventCursor = answer.cursor
      }

      const candidateTasks =
        input.tasks === undefined
          ? (yield* comparisonTasks('select-tasks', { count: requestedCount })).tasks
          : input.tasks

      const selected = selectComparisonTasks(candidateTasks, requestedCount)

      const selectedSummary = selected.map(({ taskId, taskKey, title, repoBindingId, baseRevision }) => ({
        taskId,
        ...(taskKey === undefined ? undefined : { taskKey }),
        title,
        repoBindingId,
        baseRevision
      }))

      if (selected.length === 0)
        return emptyOutput('insufficient_tasks', comparisonId, { selectedTasks: selectedSummary })

      const priorResults = [...(input.priorResults ?? [])]
      const completedTaskIds = new Set(priorResults.map(pair => pair.taskId))
      const todo = selected.filter(task => !completedTaskIds.has(task.taskId))
      const pairs: PairResult[] = [...priorResults]
      const settledByRunId = new Map<string, ChildSettled>()

      const pendingByPair: {
        readonly task: CompareTaskSpec
        readonly order: readonly [SetupKind, SetupKind]
        readonly started: readonly {
          readonly setup: SetupKind
          readonly runId: string
          readonly branch: string
        }[]
      }[] = []

      let pausedAfter = false

      for (let index = 0; index < todo.length; index++) {
        const task = todo[index]

        if (task === undefined) continue
        const pairIndex = pairs.length
        const order: readonly [SetupKind, SetupKind] = pairIndex % 2 === 0 ? ['current', 'vm'] : ['vm', 'current']
        const taskSlug = taskSlugOf(task)
        const taskLabel = taskLabelOf(task)
        const words = taskBuildWords(task)

        const started: {
          readonly setup: SetupKind
          readonly runId: string
          readonly parentRunId: string
          readonly branch: string
        }[] = []

        for (const setup of order) {
          const compareBranch = comparisonBranch(comparisonId, taskSlug, setup)

          yield* branch(`branch:${taskSlug}:${setup}`, {
            branch: compareBranch,
            from: task.baseRevision,
            repoBindingId: task.repoBindingId
          })

          // Intentionally omit taskId and mergedChangeRequestId so no Task changes state and neither Build sees the real change.
          const child = yield* startChild(
            `build:${taskSlug}:${setup}`,
            build,
            {
              words,
              repoBindingId: task.repoBindingId,
              branch: compareBranch,
              revision: task.baseRevision,
              land: false
            },
            {
              sandbox: setup,
              purpose: `compare:${comparisonId}:${taskSlug}:${setup}`,
              ...(input.harness === undefined ? undefined : { harness: input.harness }),
              ...(input.model === undefined ? undefined : { model: input.model })
            }
          )

          started.push({ setup, runId: child.runId, parentRunId: child.parentRunId, branch: compareBranch })
        }

        const expected = new Set(started.map(entry => entry.runId))
        const parentRunId = started[0]?.parentRunId
        let waitRound = 0

        while (parentRunId !== undefined && [...expected].some(runId => !settledByRunId.has(runId)) && waitRound < 10) {
          waitRound += 1

          const batch = yield* nextEvents(`settled:${taskSlug}${waitRound === 1 ? '' : `#${waitRound}`}`, {
            types: [runSettledEvent],
            correlate: { parentRunId },
            after: eventCursor
          })

          if (batch.events.length === 0) break
          eventCursor = Math.max(eventCursor, batch.cursor)

          for (const event of batch.events) {
            if (event.type === runSettledEvent && isChildSettled(event.data))
              settledByRunId.set(event.data.runId, event.data)
          }
        }

        pendingByPair.push({ task, order, started })

        const resultsBySetup = new Map<SetupKind, SetupBuildResult>()

        for (const entry of started) {
          const settled = settledByRunId.get(entry.runId)
          const evaluated = evaluateBuild(settled)
          let changeRequestClosed: boolean | undefined

          if (evaluated.changeRequestNumber !== undefined && evaluated.head !== undefined) {
            const closed = yield* closeChangeRequest(`close:${taskSlug}:${entry.setup}`, {
              number: evaluated.changeRequestNumber,
              head: evaluated.head,
              repoBindingId: task.repoBindingId,
              note: `Comparison ${comparisonId} finished for ${taskLabel} (${entry.setup}); closing without merging.`
            })

            changeRequestClosed = closed.closed
          }

          const discarded = yield* deleteBranch(`delete:${taskSlug}:${entry.setup}`, {
            branch: entry.branch,
            repoBindingId: task.repoBindingId
          })

          // `build` pushes to its own `kitman/run/<childRunId>` branch targeting `entry.branch`; delete it too.
          const childDiscarded = yield* deleteBranch(`delete-child:${taskSlug}:${entry.setup}`, {
            branch: childRunBranch(entry.runId),
            repoBindingId: task.repoBindingId
          })

          resultsBySetup.set(entry.setup, {
            setup: entry.setup,
            runId: entry.runId,
            branch: entry.branch,
            finished: evaluated.finished,
            ...(evaluated.whyNot === undefined ? undefined : { whyNot: evaluated.whyNot }),
            durationMs: 0,
            tokens: 0,
            networkHostRefused: [],
            networkHostsRequested: [],
            environmentsLost: 0,
            ...(changeRequestClosed === undefined ? undefined : { changeRequestClosed }),
            branchDeleted: discarded.deleted,
            childBranchDeleted: childDiscarded.deleted
          })
        }

        const currentResult = resultsBySetup.get('current')
        const vmResult = resultsBySetup.get('vm')

        if (currentResult !== undefined && vmResult !== undefined) {
          pairs.push({
            taskId: task.taskId,
            ...(task.taskKey === undefined ? undefined : { taskKey: task.taskKey }),
            repoBindingId: task.repoBindingId,
            baseRevision: task.baseRevision,
            order: [order[0], order[1]],
            current: currentResult,
            vm: vmResult
          })
        }

        if (input.stopAfterPair !== undefined && pairs.length >= input.stopAfterPair && index + 1 < todo.length) {
          pausedAfter = true
          break
        }
      }

      if (pendingByPair.length > 0) {
        const runIds = pendingByPair.flatMap(entry => entry.started.map(item => item.runId))
        const read = yield* runTelemetry('telemetry', { runIds })
        const byRunId = new Map(read.runs.map(run => [run.runId, run]))
        const newRunIds = new Set(runIds)

        for (let index = 0; index < pairs.length; index++) {
          const pair = pairs[index]

          if (pair === undefined) continue

          const enrich = (item: SetupBuildResult): SetupBuildResult => {
            if (item.runId === undefined || !newRunIds.has(item.runId)) return item

            const row = byRunId.get(item.runId)
            const settled = settledByRunId.get(item.runId)

            if (row === undefined) {
              const environmentsLost =
                item.setup === 'vm' &&
                settled?.failure?.summary !== undefined &&
                /environment_lost/iu.test(settled.failure.summary)
                  ? 1
                  : 0

              return { ...item, environmentsLost }
            }

            return {
              ...item,
              durationMs: row.durationMs,
              tokens: row.tokens,
              networkHostRefused: uniqueStrings(row.networkHostRefused.map(hostFromText)),
              networkHostsRequested:
                item.setup === 'vm' ? uniqueStrings(row.networkHostsRequested.map(hostFromText)) : [],
              environmentsLost: item.setup === 'vm' ? row.environmentsLost : 0
            }
          }

          pairs[index] = {
            ...pair,
            current: enrich(pair.current),
            vm: enrich(pair.vm)
          }
        }
      }

      const doneIds = new Set(pairs.map(pair => pair.taskId))
      const remainingTasks = selected.filter(task => !doneIds.has(task.taskId))
      const status: typeof CompareStatus.Type = pausedAfter ? 'paused' : 'completed'
      const totals = totalsOf(pairs)

      return {
        status,
        verdict: verdictOf(status, pairs, totals),
        comparisonId,
        allowedGap: allowedVmGap(pairs.length),
        selectedTasks: selectedSummary,
        pairs,
        remainingTasks,
        totals,
        cleanup: cleanupOf(pairs)
      }
    })
})

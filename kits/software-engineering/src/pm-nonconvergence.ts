import {
  type DiagnosisGrounds,
  diagnosisGrounds,
  Lesson,
  narrowTask,
  parkTask,
  proposeLesson,
  type QuestionSettled,
  startChild,
  startRun,
  type StepFailed,
  SteerText,
  stopIdleRun
} from '@kitman-sh/sdk/loop'
import type { PmCause, PmFact } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { pm } from './agents'
import build from './build'
import { decisionTable } from './decision-table'
import { action, refusedCause } from './pm-action'
import { pmAsk, PmQuestionKind } from './pm-ask'
import { type AskedKitmanBugs, fileKitmanFault, reportKitmanBug } from './pm-kitman-fault'
import { clipped, Reason, reasonChars } from './pm-reason'

/** The purpose of the one Build of a Task the PM narrowed. */
export const pmNarrowedPurpose = 'pm:narrowed'

/** The purpose of the one Build a PM takes a Task over with, as its own Child Run. */
export const pmTakeoverPurpose = 'pm:takeover'

/**
 * A Task whose Build failed again after the PM retried it, or whose Run went idle again after the PM recovered it, for
 * `diagnose`.
 */
export class DiagnosisNeeded extends Schema.TaggedClass<DiagnosisNeeded>()('DiagnosisNeeded', {
  taskId: Schema.String,
  runIds: Schema.Array(Schema.String)
}) {}

export const diagnosisNeededOf = ({ taskId, runId }: { readonly taskId: string; readonly runId: string }) =>
  new DiagnosisNeeded({ taskId, runIds: [runId] })

const narrowOption = 'Narrow and rebuild'

const takeOverOption = 'Take over'

const parkOption = 'Park'

export const DiagnosisOption = Schema.Literals([narrowOption, takeOverOption, parkOption])

export type DiagnosisOption = typeof DiagnosisOption.Type

const Criteria = Schema.Array(Schema.String)

const NarrowFields = {
  keep: Criteria.annotate({ description: 'The acceptance criteria the Task keeps, word for word.' }),
  splitOff: Schema.optional(
    Schema.Struct({
      title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
      promise: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(reasonChars)),
      body: Schema.String.check(Schema.isMinLength(1)),
      criteria: Criteria.check(Schema.isMinLength(1)).annotate({
        description: 'The acceptance criteria moved to the new Task, word for word.'
      }),
      outOfScope: Schema.Array(Schema.Int).annotate({
        description:
          "The numbers of the Mission's out-of-scope cases any of these criteria falls under; empty for none."
      })
    })
  ).annotate({
    description: 'The new Task of the Mission that takes the other criteria; none when it keeps them all.'
  }),
  steer: SteerText.check(Schema.isMinLength(1)).annotate({ description: 'What the rebuild must do differently.' })
}

export const NarrowDiagnosis = Schema.TaggedStruct('Narrow', NarrowFields)

export const ParkDiagnosis = Schema.TaggedStruct('Park', {
  note: Reason.annotate({ description: 'Why it is parked and what would unblock it, for its thread.' })
})

export const KitmanFaultDiagnosis = Schema.TaggedStruct('KitmanFault', {
  runIds: Schema.Array(Schema.String).annotate({ description: 'The Runs that show the fault.' }),
  suspectedCause: Reason
})

export const AskDiagnosis = Schema.TaggedStruct('Ask', {
  kind: PmQuestionKind,
  recommendation: DiagnosisOption,
  reason: Reason,
  options: Schema.Array(DiagnosisOption),
  narrow: Schema.optional(Schema.Struct(NarrowFields)).annotate({
    description: `How you would narrow it, when "${narrowOption}" is an option.`
  })
})

export const PmDiagnosis = Schema.Struct({
  diagnosis: Schema.Union([NarrowDiagnosis, ParkDiagnosis, KitmanFaultDiagnosis, AskDiagnosis]),
  lesson: Schema.optional(Lesson).annotate({
    description: 'What later work on the Mission, or its Vision, should know, as Memory its reviewers accept or reject.'
  })
})

export type PmDiagnosis = typeof PmDiagnosis.Type

/** A Task that did not converge, and the Run that showed it. */
export type Stuck = {
  readonly missionId: string
  readonly needed: DiagnosisNeeded
  readonly runId: string
  /** Names this diagnosis's Steps, one per failure, idle stretch or answer. */
  readonly key: string
  readonly at: string
  readonly why: string
  readonly changeRequestId?: string | undefined
  /** The Run is idle rather than failed, so it is stopped before its Task goes on. */
  readonly idle?: true
  /** What stopped its landing, told in each action on it. */
  readonly cause?: string
}

/** How a narrowing leaves each criterion the Task lists: `dropped` are those it places nowhere. */
type Narrowing = {
  readonly keep: readonly string[]
  readonly splitOff?: {
    readonly title: string
    readonly promise: string
    readonly body: string
    readonly criteria: readonly string[]
  }
  readonly dropped: readonly string[]
  readonly steer: string | undefined
}

type Outcome =
  | { readonly _tag: 'Narrow'; readonly narrowing: Narrowing; readonly approvedByQuestionId?: string }
  | { readonly _tag: 'TakeOver'; readonly steer: string | undefined; readonly because: string }
  | { readonly _tag: 'Park'; readonly note: string }

type AskedDiagnosis = { readonly stuck: Stuck; readonly narrowing: Narrowing; readonly steer: string }

/** The PM's Questions about Tasks it diagnosed, by Question id, each applied once when it settles. */
export type AskedDiagnoses = Map<string, AskedDiagnosis>

/** The Questions a diagnosis may open. */
export type DiagnosisQuestions = { readonly diagnoses: AskedDiagnoses; readonly kitmanBugs: AskedKitmanBugs }

export const settledStatuses: ReadonlySet<string> = new Set(['completed', 'failed', 'canceled', 'expired'])

const taskOf = ({ needed }: Stuck) => ({ type: 'task' as const, id: needed.taskId })

export const journal = (stuck: Stuck, kind: string, fact: PmFact) =>
  action(`${kind}:${stuck.key}`, { v: 1, at: stuck.at, kind, subject: taskOf(stuck), fact })

/** Journals that the PM leaves the Task as it is; `detail` is Kitman's message for it. */
export const leave = (stuck: Stuck, cause: PmCause, detail?: string) =>
  journal(stuck, 'not_needed', {
    kind: 'task_left',
    taskId: stuck.needed.taskId,
    cause,
    ...(detail === undefined ? undefined : { detail: clipped(detail) })
  })

const substantive = (criteria: readonly string[]) =>
  criteria.flatMap(criterion => (criterion.trim() === '' ? [] : [criterion.trim()]))

export const steerOf = (text: string | undefined) =>
  text === undefined || text.trim() === '' ? undefined : Option.getOrUndefined(Schema.decodeOption(SteerText)(text))

const quoted = (criteria: readonly string[]) => criteria.map(criterion => `"${criterion}"`).join(', ')

const normalized = (text: string) =>
  text
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .replace(/[.\s]+$/u, '')
    .trim()

type Narrow = Omit<typeof NarrowDiagnosis.Type, '_tag'>

/**
 * The diagnosis's narrowing over the criteria the Task lists, and why it changes the Mission's scope: it does not give
 * every criterion to exactly one Task, or it splits off work the Mission leaves out.
 */
const narrowingOf = ({ task, mission }: DiagnosisGrounds, narrow: Narrow) => {
  const listed = [...new Set(substantive(task.acceptanceCriteria))]
  const given = { keep: substantive(narrow.keep), split: substantive(narrow.splitOff?.criteria ?? []) }
  const placed = [...given.keep, ...given.split]
  const keep = listed.filter(criterion => given.keep.includes(criterion))
  const moved = listed.filter(criterion => given.split.includes(criterion) && !keep.includes(criterion))
  const dropped = listed.filter(criterion => !placed.includes(criterion))
  const unlisted = placed.filter(criterion => !listed.includes(criterion))

  const leftOut = mission.outOfScope.filter(
    (excluded, index) =>
      narrow.splitOff?.outOfScope.includes(index + 1) === true ||
      given.split.some(criterion => normalized(criterion) === normalized(excluded))
  )

  const why = [
    dropped.length === 0 ? undefined : `it drops ${quoted(dropped)} from the Mission`,
    unlisted.length === 0 ? undefined : `it names criteria the Task does not list: ${quoted(unlisted)}`,
    new Set(placed).size === placed.length ? undefined : 'it gives one criterion to more than one place',
    listed.length > 0 && keep.length === 0 ? 'it leaves the Task no criterion of its own' : undefined,
    leftOut.length > 0
      ? `it splits off work the Mission leaves out: ${quoted(leftOut)}`
      : (narrow.splitOff?.outOfScope ?? []).length > 0
        ? 'it splits off work it says the Mission leaves out'
        : undefined
  ].filter(part => part !== undefined)

  const narrowing: Narrowing = {
    keep,
    ...(narrow.splitOff === undefined || moved.length === 0
      ? undefined
      : {
          splitOff: {
            title: narrow.splitOff.title,
            promise: narrow.splitOff.promise,
            body: narrow.splitOff.body,
            criteria: moved
          }
        }),
    dropped,
    steer: steerOf(narrow.steer)
  }

  return { narrowing, scopeChange: why.length === 0 ? undefined : why.join('; ') }
}

/** Whether the narrowing leaves its Task something to build. */
const buildable = ({ keep, dropped, splitOff }: Narrowing) =>
  keep.length > 0 || (dropped.length === 0 && splitOff === undefined)

/** Parks the Task, and succeeds with Kitman's refusal when the Task is still open and not parked. */
export const park = (stuck: Stuck, note: string) =>
  Effect.gen(function* () {
    const { taskId } = stuck.needed
    const detail = clipped(note)

    const refused = yield* parkTask(`park:${stuck.key}`, taskId, stuck.missionId, detail).pipe(
      Effect.as<StepFailed | undefined>(undefined),
      Effect.catchTag('StepFailed', Effect.succeed)
    )

    if (refused === undefined) yield* journal(stuck, 'parked', { kind: 'parked', taskId, detail })
    else if (refused.code === 'task_closed') yield* leave(stuck, { kind: 'task-closed' }, refused.reason)
    else yield* journal(stuck, 'not_parked', { kind: 'not_parked', taskId, cause: refusedCause(refused), detail })

    return refused?.code === 'task_closed' ? undefined : refused
  })

const withCause = ({ cause }: Stuck, note: string) => (cause === undefined ? note : `${note}. Cause: ${cause}`)

/**
 * Another Run works on the Task by now, so the PM leaves it to that one; any other refusal parks the Task, and succeeds as
 * `park` does.
 */
const refusedStart = (stuck: Stuck, what: string, refused: StepFailed) =>
  Effect.gen(function* () {
    if (refused.code !== 'task_run_unsettled')
      return yield* park(stuck, withCause(stuck, `Kitman refused its ${what.toLowerCase()}: ${refused.reason}`))

    yield* leave(stuck, { kind: 'superseded' }, withCause(stuck, `${what} not started: ${refused.reason}`))

    return undefined
  })

/** Starts the Task's one narrowed rebuild, and succeeds with Kitman's refusal when it also refused to park the Task. */
export const rebuildNarrowed = (
  stuck: Stuck,
  { narrowing, approvedByQuestionId }: Extract<Outcome, { _tag: 'Narrow' }>
) =>
  Effect.gen(function* () {
    const { key, missionId, needed } = stuck
    const { taskId } = needed
    const { keep, splitOff, dropped, steer } = narrowing

    const narrowed =
      splitOff === undefined && dropped.length === 0
        ? { splitOff: undefined }
        : yield* narrowTask(`narrow:${key}`, {
            taskId,
            missionId,
            keep,
            ...(splitOff === undefined ? undefined : { splitOff }),
            ...(dropped.length === 0 ? undefined : { dropped }),
            ...(approvedByQuestionId === undefined ? undefined : { approvedByQuestionId })
          }).pipe(Effect.catchTag('StepFailed', refused => Effect.succeed({ refused: refused.reason })))

    if ('refused' in narrowed)
      return yield* park(stuck, withCause(stuck, `Kitman refused to narrow it: ${narrowed.refused}`))

    const started = yield* startRun(
      `rebuild:${key}`,
      build,
      { taskId },
      {
        purpose: pmNarrowedPurpose,
        idempotencyKey: `${pmNarrowedPurpose}:${taskId}`,
        taskId,
        ...(steer === undefined ? undefined : { steer })
      }
    ).pipe(
      Effect.map(({ runId }) => ({ runId })),
      Effect.catchTag('StepFailed', refused =>
        Effect.map(refusedStart(stuck, 'Narrowed rebuild', refused), unparked => ({ unparked }))
      )
    )

    if ('unparked' in started) return started.unparked

    const detail = steer ?? stuck.cause

    yield* journal(stuck, 'narrowed', {
      kind: 'narrowed',
      taskId,
      startedRunId: started.runId,
      ...(narrowed.splitOff === undefined ? undefined : { splitOffTaskId: narrowed.splitOff.taskId }),
      ...(dropped.length === 0 ? undefined : { dropped }),
      ...(detail === undefined ? undefined : { detail: clipped(detail) })
    })

    return undefined
  })

/** Takes the Task over in a Child Run, and succeeds with Kitman's refusal when it also refused to park the Task. */
export const takeOver = (stuck: Stuck, { steer, because }: Extract<Outcome, { _tag: 'TakeOver' }>) =>
  startChild(
    `take_over:${stuck.key}`,
    build,
    {
      taskId: stuck.needed.taskId,
      ...(stuck.changeRequestId === undefined ? undefined : { changeRequestId: stuck.changeRequestId })
    },
    { purpose: pmTakeoverPurpose, ...(steer === undefined ? undefined : { steer }) }
  ).pipe(
    Effect.flatMap(child =>
      Effect.as(
        journal(stuck, 'took_over', {
          kind: 'took_over',
          taskId: stuck.needed.taskId,
          startedRunId: child.runId,
          detail: clipped(because)
        }),
        undefined
      )
    ),
    Effect.catchTag('StepFailed', refused => refusedStart(stuck, 'Take-over', refused))
  )

/** Why a Run did not converge, where someone who may read the PM's Run may not read it. */
export const withheldWhy = 'its reason is not shown here, as not everyone who reads this Run may read its Team'

/**
 * Stops the Run when it is idle, so its Task can go on, and succeeds with whether it may: a Run that moves again is left
 * alone, and one Kitman refuses to stop parks the Task.
 */
const idleRunStopped = (stuck: Stuck) =>
  Effect.gen(function* () {
    if (stuck.idle === true) {
      const stopped = yield* stopIdleRun(`stop_idle:${stuck.key}`, {
        missionId: stuck.missionId,
        runId: stuck.runId,
        reason: clipped(`The PM stopped this Run: ${stuck.why}`)
      }).pipe(
        Effect.map(stop => ({ outcome: stop.outcome })),
        Effect.catchTag('StepFailed', refused => Effect.succeed({ refused: refused.reason }))
      )

      if ('refused' in stopped) {
        yield* park(stuck, `Kitman refused to stop its idle Run ${stuck.runId}: ${stopped.refused}`)

        return false
      }

      if (stopped.outcome === 'moving') {
        yield* leave(stuck, { kind: 'run-moving', runId: stuck.runId })

        return false
      }
    }

    return true
  })

/** Carries one outcome out, first stopping the Run when it is idle. */
const carryOut = (stuck: Stuck, outcome: Outcome) =>
  Effect.gen(function* () {
    if (!(yield* idleRunStopped(stuck))) return

    switch (outcome._tag) {
      case 'Narrow':
        return yield* rebuildNarrowed(stuck, outcome)
      case 'TakeOver':
        return yield* takeOver(stuck, outcome)
      case 'Park':
        return yield* park(stuck, outcome.note)
    }
  })

/**
 * What Kitman records of the Task before the PM acts on it, with the stuck Task as the PM may tell of it: why it did not
 * converge is left out when the Task or its Run is withheld. Undefined when nothing is left to diagnose: journaled `not_needed` for
 * a Task that is closed, parked, or going on in its rebuild or take-over, and parked when its take-over did not finish it.
 */
const openTask = (reported: Stuck) =>
  Effect.gen(function* () {
    const { needed, missionId, runId, key } = reported

    const read = yield* diagnosisGrounds(`diagnosis_grounds:${key}`, needed.taskId, missionId).pipe(
      Effect.map(grounds => ({ grounds })),
      Effect.catchTag('StepFailed', refused => Effect.succeed({ refused: refused.reason }))
    )

    if ('refused' in read) {
      const unread = { ...reported, why: withheldWhy }

      yield* carryOut(unread, {
        _tag: 'Park',
        note: `Run ${runId} did not converge, and Kitman refused its diagnosis: ${read.refused}`
      })

      return undefined
    }

    const { task, narrowed, takeover, runs } = read.grounds
    const withheld = task.withheld === true || runs.some(run => run.id === runId && run.withheld === true)
    const stuck = withheld ? { ...reported, why: withheldWhy } : reported
    const notNeeded = (cause: PmCause) => Effect.as(leave(stuck, cause), undefined)

    if (task.closed) return yield* notNeeded({ kind: 'task-closed' })

    if (task.parked) return yield* notNeeded({ kind: 'task-parked' })

    if (narrowed !== undefined && narrowed.runId !== runId && !settledStatuses.has(narrowed.status))
      return yield* notNeeded({ kind: 'superseded', byRunId: narrowed.runId })

    if (takeover === undefined) return { stuck, grounds: read.grounds, withheld }

    const at = runs.findIndex(run => run.id === runId)
    const later = at !== -1 && at < runs.findIndex(run => run.id === takeover.runId)
    const going = !settledStatuses.has(takeover.status) || (takeover.status === 'completed' && !later)

    if (takeover.runId !== runId && going) return yield* notNeeded({ kind: 'superseded', byRunId: takeover.runId })

    yield* carryOut(stuck, {
      _tag: 'Park',
      note: `The PM narrowed and rebuilt this Task, then took it over in Run ${takeover.runId}, and it still did not converge: ${stuck.why}`
    })

    return undefined
  })

/** After the one narrowed rebuild failed: the PM takes over a Task a person asked for, and parks any other. */
const afterRebuild = ({ why }: Stuck, { task, narrowed }: DiagnosisGrounds, diagnosed?: string): Outcome => {
  const diagnosis = diagnosed ?? narrowed?.steer
  const failed = `its narrowed rebuild${narrowed === undefined ? '' : ` ${narrowed.runId}`} did not converge: ${why}`

  if (!task.requestedByPerson)
    return {
      _tag: 'Park',
      note: `Parked, as ${failed}${diagnosis === undefined ? '' : `. The PM's diagnosis: ${diagnosis}`}`
    }

  return {
    _tag: 'TakeOver',
    steer:
      steerOf(
        `You take this Task over, as ${failed}.${diagnosis === undefined ? '' : `\n\nThe diagnosis: ${diagnosis}`}`
      ) ?? steerOf(diagnosis),
    because: `a person asked for it, and ${failed}`
  }
}

export const listOf = (items: readonly string[], none: string) =>
  items.length === 0 ? none : items.map(item => `- ${item}`).join('\n')

/** The Task, its Mission's scope and its Runs, as the PM's prompts show them. */
export const groundsSections = ({ task, mission, runs }: DiagnosisGrounds) => [
  '## Mission',
  mission.promise === undefined ? 'Its Promise is not set.' : `Its Promise: ${mission.promise}`,
  mission.outOfScope.length === 0
    ? 'It states nothing out of scope.'
    : ['Out of scope:', ...mission.outOfScope.map((excluded, index) => `${index + 1}. ${excluded}`)].join('\n'),
  '## Task',
  [
    `${task.key} ${task.title} (${task.id})`,
    `Labels: ${task.labels.length === 0 ? 'none' : task.labels.join(', ')}`,
    task.requestedByPerson ? 'A person asked for it.' : 'No person asked for it.',
    task.promise === undefined ? undefined : `Promise: ${task.promise}`,
    ['Acceptance criteria:', listOf(task.acceptanceCriteria, '- none')].join('\n'),
    task.description
  ]
    .filter(line => line !== undefined)
    .join('\n\n'),
  '## Its Runs, newest first',
  runs.length === 0
    ? '- none you may read'
    : runs
        .map(run =>
          [
            `${run.loop} Run ${run.id}${run.purpose === undefined ? '' : ` (${run.purpose})`}: ${run.status}${run.failure === undefined ? '' : `: ${run.failure}`}`,
            run.withheld === true
              ? '- withheld: not everyone who reads your Run may read it, so do not read or tell of it'
              : listOf(
                  run.steps.map(
                    step => `${step.name}: ${step.status}${step.failure === undefined ? '' : ` (${step.failure})`}`
                  ),
                  '- no Steps'
                )
          ].join('\n')
        )
        .join('\n\n')
]

/** The diagnose Step's prompt: the Task, its Mission's scope and its Runs' Steps and failures. */
export const diagnosePrompt = ({ needed, runId, why, idle }: Stuck, grounds: DiagnosisGrounds) => {
  const { task, mission, narrowed } = grounds

  return [
    `Task ${task.key} of the Mission ${mission.name} (${mission.id}) does not converge: Run ${runId} ${idle === true ? 'went idle again after you recovered it' : 'failed again after you retried it'}: ${why}. Diagnose why, and say how its work goes on. You never edit code.`,
    ...groundsSections(grounds),
    `Read with the Kitman MCP the journal and summary of each failed Run, starting with ${needed.runIds.join(', ')}.`,
    '## Decide',
    [
      '- Narrow: keep the criteria one Build can meet, move the others to a new Task of this Mission with splitOff, and steer the rebuild. Copy each criterion word for word, each into exactly one of keep and splitOff.criteria.',
      ...(narrowed === undefined
        ? []
        : [
            `  You narrowed it before, and Run ${narrowed.runId} rebuilt it, so Narrow now takes the Task over when a person asked for it and parks it otherwise.`
          ]),
      '- Park: no Build can go on until something outside it changes; the note says what.',
      '- KitmanFault: Kitman itself failed the Runs, not their work; name the Runs that show it and the cause you suspect.',
      `- Ask: a person decides. Its options are among "${narrowOption}", "${takeOverOption}" and "${parkOption}", and you recommend one of them and say why.`,
      'Ask with kind mission_scope, never Narrow, when the Task can only go on by dropping a criterion, moving work out of the Mission, splitting off work under one of its out-of-scope cases or changing its Promise.',
      'With any of these you may return a lesson: one thing later work should know that no standing order in your brief says, about the mission, or about the vision when it holds for its other Missions too. It is proposed for a person to accept, so state it as a standing order that stands on its own, and name no secret and nothing withheld in it.',
      `Follow the standing orders in your brief over these defaults: where one forbids parking this Task, ${narrowed === undefined ? 'return Ask or Narrow instead of Park' : 'return Ask, not Narrow or Park'}.`
    ].join('\n')
  ].join('\n\n')
}

type Asking = {
  readonly kind: PmQuestionKind
  readonly recommendation: DiagnosisOption
  readonly reason: string
  /** As `offeredOptions` gives them. */
  readonly options: readonly DiagnosisOption[]
  readonly narrowing: Narrowing
}

/** The options the Task still has: those of `wanted`, or all of them when that leaves fewer than two to choose from. */
const offeredOptions = (
  { narrowed }: DiagnosisGrounds,
  narrowing: Narrowing,
  wanted: readonly DiagnosisOption[] = DiagnosisOption.literals
) => {
  const open = DiagnosisOption.literals.filter(
    option => option !== narrowOption || (narrowed === undefined && buildable(narrowing))
  )

  const chosen = open.filter(option => wanted.includes(option))

  return chosen.length < 2 ? open : chosen
}

const optionWords = (option: DiagnosisOption, { keep, splitOff, dropped }: Narrowing) => {
  switch (option) {
    case narrowOption:
      return clipped(
        [
          splitOff === undefined && dropped.length === 0
            ? 'Builds it once more with all its criteria and a new steer'
            : `Builds it once more with only ${quoted(keep)}`,
          splitOff === undefined ? undefined : `moves ${quoted(splitOff.criteria)} to a new Task, "${splitOff.title}"`,
          dropped.length === 0 ? undefined : `drops ${quoted(dropped)}`
        ]
          .filter(part => part !== undefined)
          .join('; ')
      )
    case takeOverOption:
      return "Builds it once more as the PM's own Child Run, with the diagnosis as its steer"
    case parkOption:
      return 'Moves it to Backlog with a note and the "Parked by PM" Label'
  }
}

const optionIds = {
  [narrowOption]: 'narrow',
  [takeOverOption]: 'take_over',
  [parkOption]: 'park'
} as const satisfies Record<DiagnosisOption, 'narrow' | 'take_over' | 'park'>

const optionActions = {
  [narrowOption]: 'Narrow & rebuild',
  [takeOverOption]: 'Take over',
  [parkOption]: 'Park Task'
} as const satisfies Record<DiagnosisOption, string>

/** Asks the lead how the Task goes on, and parks it when Kitman refuses the Question. */
const ask = (stuck: Stuck, { task }: DiagnosisGrounds, asking: Asking, asked: AskedDiagnoses) =>
  Effect.gen(function* () {
    const { key, missionId, runId, why } = stuck
    const { kind, narrowing, options } = asking
    const recommendation = options.find(option => option === asking.recommendation) ?? options[0] ?? parkOption
    const reason = clipped(asking.reason)
    const taskLabel = task.withheld === true ? `Task ${task.id}` : `${task.key} ${task.title}`

    const opened = yield* pmAsk(`ask_diagnosis:${key}`, {
      kind,
      question: `${taskLabel} does not converge: Run ${runId}: ${why}. How should its work go on?\n\n${asking.reason}`,
      body: [
        decisionTable(
          ['Field', 'Value'],
          [
            ['Task', taskLabel],
            ['Run', runId],
            ['Why', why],
            ['Kind', kind]
          ]
        )
      ],
      options: options.map(option => ({
        id: optionIds[option],
        label: option,
        action: optionActions[option],
        consequence: optionWords(option, narrowing)
      })),
      recommendation: { option: optionIds[recommendation], why: reason },
      unanswered: { waits: true },
      holds: [stuck.needed.taskId],
      subject: taskOf(stuck),
      missionId,
      ...(kind === 'mission_scope' ? { humanOnly: true as const } : undefined)
    }).pipe(
      Effect.tap(opened =>
        Effect.sync(() => asked.set(opened.questionId, { stuck, narrowing, steer: narrowing.steer ?? asking.reason }))
      ),
      Effect.map(({ questionId }) => ({ questionId })),
      Effect.catchTags({
        StepFailed: failed => Effect.succeed({ refused: failed.reason }),
        PmQuestionRefused: failed => Effect.succeed({ refused: failed.message })
      })
    )

    const { taskId } = stuck.needed

    if ('questionId' in opened)
      return yield* journal(stuck, 'asked', {
        kind: 'diagnosis_asked',
        taskId,
        questionId: opened.questionId,
        decision: kind,
        recommendation,
        detail: reason
      })

    yield* journal(stuck, 'not_asked', { kind: 'diagnosis_not_asked', taskId, detail: clipped(opened.refused) })
    yield* carryOut(stuck, { _tag: 'Park', note: `The PM could not ask how it goes on: ${opened.refused}. ${reason}` })
  })

const proposedAs = (step: string, missionId: string, lesson: Lesson) =>
  proposeLesson(step, { missionId, ...lesson }).pipe(
    Effect.catchTag('StepFailed', ({ code, reason }) =>
      Effect.succeed({ status: 'refused' as const, code, why: reason })
    )
  )

/**
 * Proposes the diagnosis's lesson for its reviewers, about the Mission when people who may not read the Mission see its
 * Vision; a refusal is journaled and holds nothing else back.
 */
const propose = (stuck: Stuck, lesson: Lesson) =>
  Effect.gen(function* () {
    const { key, missionId } = stuck
    const first = yield* proposedAs(`lesson:${key}`, missionId, lesson)
    const narrower = first.status === 'refused' && first.code === 'vision_seen_more_widely'

    const proposed = narrower
      ? yield* proposedAs(`lesson_mission:${key}`, missionId, { ...lesson, about: 'mission' })
      : first

    const subject = { missionId, about: narrower ? ('mission' as const) : lesson.about }

    switch (proposed.status) {
      case 'proposed':
        return yield* journal(stuck, 'lesson_proposed', {
          kind: 'lesson_proposed',
          ...subject,
          memoryId: proposed.memoryId
        })
      case 'already_proposed':
        return yield* journal(stuck, 'lesson_already_proposed', { kind: 'lesson_already_proposed', ...subject })
      case 'refused':
        return yield* journal(stuck, 'lesson_not_proposed', {
          kind: 'lesson_not_proposed',
          ...subject,
          cause: refusedCause({ reason: proposed.why })
        })
    }
  })

/** Every criterion stays with the Task, for a rebuild that only changes its steer. */
export const unchanged = ({ task }: DiagnosisGrounds, steer: string): Narrowing => ({
  keep: substantive(task.acceptanceCriteria),
  dropped: [],
  steer: steerOf(steer)
})

/**
 * Diagnoses a Task the PM's retry or recovery did not get through, with one pm agent Step, and carries out what it
 * returns: one narrowed rebuild ever, then a take-over or parking; a Kitman fault parks it behind a blocker Task; a
 * decision that is the lead's, a change of the Mission's scope among them, is asked. A diagnosis that fails is asked too, as a standing order
 * may forbid parking the Task, and so is a withheld Task or Run, which no agent of a Run others read may look into.
 * A lesson it returns is proposed as Memory first.
 */
export const diagnose = (reported: Stuck, asked: DiagnosisQuestions) =>
  Effect.gen(function* () {
    const { key, runId, needed } = reported
    const opened = yield* openTask(reported)

    if (opened === undefined) return

    const { stuck, grounds, withheld } = opened

    const failed = (why: string): PmDiagnosis => ({
      diagnosis: {
        _tag: 'Ask',
        kind: 'person_approval',
        recommendation: parkOption,
        reason: clipped(`The PM could not diagnose it: ${why}`),
        options: DiagnosisOption.literals
      }
    })

    const { diagnosis, lesson } = withheld
      ? failed('not everyone who reads this Run may read its Team')
      : yield* pm(`diagnose:${key}`, {
          prompt: diagnosePrompt(stuck, grounds),
          output: PmDiagnosis
        }).pipe(
          Effect.catchTags({
            StepFailed: refused => Effect.succeed(failed(refused.reason)),
            OutputInvalid: invalid => Effect.succeed(failed(invalid.message))
          })
        )

    if (lesson !== undefined) yield* propose(stuck, lesson)

    switch (diagnosis._tag) {
      case 'Park':
        return yield* carryOut(stuck, { _tag: 'Park', note: diagnosis.note })

      case 'KitmanFault': {
        const shown = grounds.runs.filter(run => run.withheld !== true).map(run => run.id)
        const known = new Set([...needed.runIds, ...shown])
        const evidence = [...new Set(diagnosis.runIds)].filter(id => known.has(id))
        const runIds = evidence.length === 0 ? [runId] : evidence

        if (!(yield* idleRunStopped(stuck))) return

        const { suspectedCause } = diagnosis
        const fault = { missionId: stuck.missionId, taskId: needed.taskId, key, at: stuck.at, runIds, suspectedCause }
        const filing = yield* fileKitmanFault(fault)

        if (filing._tag === 'TaskClosed') return

        const atFault = `Kitman itself looks at fault, in Runs ${runIds.join(', ')}`

        yield* park(
          stuck,
          filing._tag === 'Filed'
            ? `${atFault}: a blocker Task in its Mission waits on the fix`
            : `${atFault}, and refused to file its blocker Task: ${filing.reason}. Suspected cause: ${suspectedCause}`
        )

        if (filing._tag === 'Filed') yield* reportKitmanBug(fault, filing.filed, asked.kitmanBugs)

        return
      }

      case 'Narrow': {
        if (grounds.narrowed !== undefined) return yield* carryOut(stuck, afterRebuild(stuck, grounds, diagnosis.steer))

        const { narrowing, scopeChange } = narrowingOf(grounds, diagnosis)

        if (scopeChange === undefined) return yield* carryOut(stuck, { _tag: 'Narrow', narrowing })

        return yield* ask(
          stuck,
          grounds,
          {
            kind: 'mission_scope',
            recommendation: narrowOption,
            reason: `The PM would narrow it, but that is yours to decide: ${scopeChange}`,
            options: offeredOptions(grounds, narrowing),
            narrowing
          },
          asked.diagnoses
        )
      }

      case 'Ask': {
        const { kind, recommendation, reason, narrow } = diagnosis

        const { narrowing, scopeChange } =
          narrow === undefined
            ? { narrowing: unchanged(grounds, reason), scopeChange: undefined }
            : narrowingOf(grounds, narrow)

        const options = offeredOptions(grounds, narrowing, diagnosis.options)
        const changesScope = scopeChange !== undefined && options.includes(narrowOption)

        return yield* ask(
          stuck,
          grounds,
          {
            kind: changesScope ? 'mission_scope' : kind,
            recommendation,
            reason: changesScope ? `${reason} Narrowing it changes the Mission's scope: ${scopeChange}` : reason,
            options,
            narrowing
          },
          asked.diagnoses
        )
      }
    }
  })

/** The narrowed rebuild failed: takes the Task over when a person asked for it, else parks it. */
export const followFailedRebuild = (reported: Stuck) =>
  Effect.gen(function* () {
    const opened = yield* openTask(reported)

    if (opened !== undefined) yield* carryOut(opened.stuck, afterRebuild(opened.stuck, opened.grounds))
  })

/** The take-over failed: parks the Task, and nothing further. */
export const followFailedTakeover = (reported: Stuck) =>
  Effect.gen(function* () {
    const opened = yield* openTask(reported)

    if (opened !== undefined)
      yield* carryOut(opened.stuck, {
        _tag: 'Park',
        note: `The PM took it over, and it still did not converge: ${opened.stuck.why}`
      })
  })

/** Applies the lead's answer to a diagnosis Question once; one canceled, or answered by nobody, parks the Task. */
export const followDiagnosisAnswer = (settled: QuestionSettled, at: string, asked: AskedDiagnoses) =>
  Effect.gen(function* () {
    const pending = asked.get(settled.questionId)

    if (pending === undefined) return

    asked.delete(settled.questionId)

    const { narrowing, steer } = pending
    const opened = yield* openTask({ ...pending.stuck, key: `answer:${settled.questionId}`, at })

    if (opened === undefined) return

    const { stuck, grounds } = opened

    const answer = settled.status === 'answered' ? settled.answer : undefined

    switch (answer) {
      case 'narrow':
        return yield* carryOut(
          stuck,
          grounds.narrowed === undefined
            ? { _tag: 'Narrow', narrowing, approvedByQuestionId: settled.questionId }
            : afterRebuild(stuck, grounds, steer)
        )
      case 'take_over':
        return yield* carryOut(stuck, {
          _tag: 'TakeOver',
          steer: steerOf(steer),
          because: `the lead chose "${takeOverOption}"`
        })
      case 'park':
      default:
        return yield* carryOut(stuck, {
          _tag: 'Park',
          note: `${answer === undefined ? 'Nobody answered how it goes on' : `The lead chose "${answer}"`}: ${stuck.why}. ${steer}`
        })
    }
  })

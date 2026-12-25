import { RunStatuses } from '@kitman/core/loop'
import { MemoryContent, normalizedMemoryText } from '@kitman/core/memory'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { defineStep } from './host-step'

const RunStatus = Schema.Literals(RunStatuses)

/** A Run the PM started for a Task by its purpose, such as `pm:narrowed`, the latest when there are several. */
export const PurposedRun = Schema.Struct({
  runId: Schema.String,
  status: RunStatus,
  /** The steer it was started with; none when someone who may read the calling Run may not read this one's Team. */
  steer: Schema.optionalKey(Schema.String)
})

export type PurposedRun = typeof PurposedRun.Type

/** What the Mission's PM diagnoses a Task from. */
export const DiagnosisGrounds = Schema.Struct({
  task: Schema.Struct({
    id: Schema.String,
    key: Schema.String,
    title: Schema.String,
    promise: Schema.optionalKey(Schema.String),
    description: Schema.optionalKey(Schema.String),
    acceptanceCriteria: Schema.Array(Schema.String),
    labels: Schema.Array(Schema.String),
    /** A person created it or is assigned to it. */
    requestedByPerson: Schema.Boolean,
    /** It is completed, canceled or a duplicate. */
    closed: Schema.Boolean,
    /** It carries the "Parked by PM" Label. */
    parked: Schema.Boolean,
    /**
     * Someone who may read the calling Run may not read the Task's Team: its key and title are its id, and its Promise,
     * description, criteria and Labels are left out.
     */
    withheld: Schema.optionalKey(Schema.Literal(true))
  }),
  mission: Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    promise: Schema.optionalKey(Schema.String),
    outOfScope: Schema.Array(Schema.String)
  }),
  /** Its Runs, newest first, each with its Steps so far, oldest first. */
  runs: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      loop: Schema.String,
      purpose: Schema.optionalKey(Schema.String),
      status: RunStatus,
      failure: Schema.optionalKey(Schema.String),
      steps: Schema.Array(
        Schema.Struct({ name: Schema.String, status: Schema.String, failure: Schema.optionalKey(Schema.String) })
      ),
      /** Someone who may read the calling Run may not read this one's Team: its Steps and failure are left out. */
      withheld: Schema.optionalKey(Schema.Literal(true))
    })
  ),
  narrowed: Schema.optionalKey(PurposedRun),
  takeover: Schema.optionalKey(PurposedRun)
})

export type DiagnosisGrounds = typeof DiagnosisGrounds.Type

const TaskOfMission = { taskId: Schema.String, missionId: Schema.String }

export const DiagnosisGroundsStep = defineStep({
  id: 'diagnosisGrounds',
  kind: 'diagnosis_grounds',
  capability: undefined,
  request: Schema.Struct(TaskOfMission),
  result: DiagnosisGrounds,
  double: request =>
    Effect.succeed({
      task: {
        id: request.taskId,
        key: request.taskId,
        title: request.taskId,
        acceptanceCriteria: [],
        labels: [],
        requestedByPerson: false,
        closed: false,
        parked: false
      },
      mission: { id: request.missionId, name: request.missionId, outOfScope: [] },
      runs: []
    })
})

/** Each criterion the Task lists goes to exactly one of `keep`, `splitOff` and `dropped`. */
export const NarrowTaskRequest = Schema.Struct({
  ...TaskOfMission,
  keep: Schema.Array(Schema.String),
  splitOff: Schema.optionalKey(
    Schema.Struct({
      title: Schema.String,
      promise: Schema.String,
      body: Schema.String,
      criteria: Schema.Array(Schema.String)
    })
  ),
  dropped: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The calling Run's human-only Question a person answered, which `dropped` needs. */
  approvedByQuestionId: Schema.optionalKey(Schema.String)
})

export type NarrowTaskRequest = typeof NarrowTaskRequest.Type

export const TaskNarrowed = Schema.Struct({
  taskId: Schema.String,
  splitOff: Schema.optionalKey(Schema.Struct({ taskId: Schema.String, taskKey: Schema.String }))
})

export type TaskNarrowed = typeof TaskNarrowed.Type

export const NarrowTaskStep = defineStep({
  id: 'narrowTask',
  kind: 'narrow_task',
  capability: undefined,
  request: NarrowTaskRequest,
  result: TaskNarrowed,
  double: request =>
    Effect.succeed({
      taskId: request.taskId,
      ...(request.splitOff === undefined
        ? undefined
        : { splitOff: { taskId: `split-off:${request.taskId}`, taskKey: `split-off:${request.taskId}` } })
    })
})

/** `settled`: it had ended already; `moving`: it is no longer idle, so it was left alone. */
export const IdleRunStop = Schema.Struct({ outcome: Schema.Literals(['stopped', 'settled', 'moving']) })

export const StopIdleRunStep = defineStep({
  id: 'stopIdleRun',
  kind: 'stop_idle_run',
  capability: undefined,
  request: Schema.Struct({ missionId: Schema.String, runId: Schema.String, reason: Schema.String }),
  result: IdleRunStop,
  double: () => Effect.succeed({ outcome: 'stopped' as const })
})

/** What a PM learned, in the words of the Memory it becomes, and whether it is about the Mission or its Vision. */
export const Lesson = Schema.Struct({ text: MemoryContent, about: Schema.Literals(['mission', 'vision']) })

export type Lesson = typeof Lesson.Type

export const ProposeLessonRequest = Schema.Struct({ missionId: Schema.String, ...Lesson.fields })

export type ProposeLessonRequest = typeof ProposeLessonRequest.Type

/** `already_proposed`: an open proposal says the same, so nothing was stored; it tells nothing of that proposal. */
export const LessonProposed = Schema.Union([
  Schema.Struct({ status: Schema.Literal('proposed'), memoryId: Schema.String }),
  Schema.Struct({ status: Schema.Literal('already_proposed') })
])

export type LessonProposed = typeof LessonProposed.Type

export const ProposeLessonStep = defineStep({
  id: 'proposeLesson',
  kind: 'propose_lesson',
  capability: undefined,
  request: ProposeLessonRequest,
  result: LessonProposed,
  doubleEachRun: () => {
    const open = new Set<string>()

    return ({ missionId, about, text }) =>
      Effect.sync(() => {
        const proposal = [missionId, about, normalizedMemoryText(text)].join('\n')

        if (open.has(proposal)) return { status: 'already_proposed' as const }

        open.add(proposal)

        return { status: 'proposed' as const, memoryId: `memory-lesson-${open.size}` }
      })
  }
})

/**
 * What the Mission's PM diagnoses one of its Tasks from: the Task, the Mission's Promise and out-of-scope list, and the
 * Task's Runs with their Steps and failures. What someone who may read the calling Run may not read is left out, and the
 * Task or Run marked `withheld`. The same authority and refusals as `parkTask`, but a closed Task is read.
 */
export const diagnosisGrounds = (name: string, taskId: string, missionId: string) =>
  DiagnosisGroundsStep.step(name, { taskId, missionId })

/**
 * Leaves the Task the criteria in `keep` and moves those of `splitOff` to a new Backlog Task in its Mission, related to
 * it, both or neither. A Task narrowed before keeps its split-off Task and changes no further. The same authority and
 * refusals as `parkTask`; it also fails with `narrow_criteria_mismatch` unless every criterion the Task lists goes to
 * exactly one place, `narrow_takes_all` when the Task would keep none, and `narrow_not_approved` when `dropped` names a
 * criterion with no person's answer to a human-only Question of the calling Run.
 */
export const narrowTask = (name: string, request: NarrowTaskRequest) => NarrowTaskStep.step(name, request)

/**
 * Stops a Run of the Mission that Kitman still finds idle, with `reason`, so its Task can be built again or parked. Only
 * the Mission's PM Run or pm-mission Child Run may: any other fails with `not_the_pm`, and a Run of another Mission or
 * one its Delivery Owner cannot see with `not_found`.
 */
export const stopIdleRun = (name: string, request: typeof StopIdleRunStep.request.Type) =>
  StopIdleRunStep.step(name, request)

/**
 * Proposes a lesson as Memory about the Mission, or its Vision, for the people who review that Memory; it is never
 * accepted here. While an open proposal about the same subject says the same, nothing is stored and it answers
 * `already_proposed`. The same authority as `stopIdleRun`; a lesson about the Vision of a Mission that serves none
 * fails with `mission_without_vision`, and a subject the Run's Delivery Owner cannot see with `not_found`.
 */
export const proposeLesson = (name: string, request: ProposeLessonRequest) => ProposeLessonStep.step(name, request)

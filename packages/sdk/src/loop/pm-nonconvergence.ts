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

/** What may have changed since a landing stopped; a fact Kitman could not read is left out. */
export const LandingGrounds = Schema.Struct({
  readAt: Schema.String,
  /** The head of the ChangeRequest. */
  head: Schema.optionalKey(Schema.String),
  /** The head of the branch the ChangeRequest merges into. */
  baseHead: Schema.optionalKey(Schema.String),
  /** The ChangeRequest's branch lacks commits its base branch has. */
  behind: Schema.optionalKey(Schema.Boolean),
  /** The oldest and newest Kitman version of the Runners online for the Task's Team. */
  runnerVersions: Schema.optionalKey(Schema.Struct({ oldest: Schema.String, newest: Schema.String })),
  /** The Task asked about as `blocker`; `closed` without `done` is canceled or a duplicate. */
  blocker: Schema.optionalKey(
    Schema.Struct({
      taskId: Schema.String,
      done: Schema.Boolean,
      closed: Schema.Boolean,
      /** It carries the "Parked by PM" Label. */
      parked: Schema.Boolean
    })
  )
})

export type LandingGrounds = typeof LandingGrounds.Type

export const LandingGroundsRequest = Schema.Struct({
  ...TaskOfMission,
  changeRequestId: Schema.optionalKey(Schema.String),
  /** The id or key of a Task the landing may wait for. */
  blocker: Schema.optionalKey(Schema.String)
})

export type LandingGroundsRequest = typeof LandingGroundsRequest.Type

export const LandingGroundsStep = defineStep({
  id: 'landingGrounds',
  kind: 'landing_grounds',
  capability: undefined,
  request: LandingGroundsRequest,
  result: LandingGrounds,
  double: ({ changeRequestId, blocker }) =>
    Effect.succeed({
      readAt: '2026-01-01T00:00:00.000Z',
      ...(changeRequestId === undefined
        ? undefined
        : { head: `head-of-${changeRequestId}`, baseHead: `base-of-${changeRequestId}`, behind: false }),
      runnerVersions: { oldest: '0.1.0', newest: '0.1.0' },
      ...(blocker === undefined
        ? undefined
        : { blocker: { taskId: blocker, done: false, closed: false, parked: false } })
    })
})

export const Lesson = Schema.Struct({ text: MemoryContent, about: Schema.Literals(['mission', 'vision']) })

export type Lesson = typeof Lesson.Type

export const ProposeLessonRequest = Schema.Struct({ missionId: Schema.String, ...Lesson.fields })

export type ProposeLessonRequest = typeof ProposeLessonRequest.Type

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
 * it, both or neither. A second `splitOff` changes no further, and fails with `narrowed_before` when it would also drop
 * a criterion. The same authority and refusals as `parkTask`; it also fails with `narrow_criteria_mismatch` unless every criterion the Task lists goes to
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
 * What a Mission's PM tells a stopped landing of one of its Tasks changed by: the heads of its ChangeRequest and of the
 * branch that merges into, whether it is behind that, the oldest and newest Kitman version of the Runners online for its
 * Team, and whether a Task it waits for is done or parked. A ChangeRequest or blocker its Delivery Owner may not read is left out. The same authority as `parkTask`.
 */
export const landingGrounds = (name: string, request: LandingGroundsRequest) => LandingGroundsStep.step(name, request)

/**
 * Proposes a lesson as Memory about the Mission, or its Vision, for that Memory's reviewers. About the Vision it fails
 * with `vision_seen_more_widely` unless everyone who may see the Vision may read this Run and the Mission.
 */
export const proposeLesson = (name: string, request: ProposeLessonRequest) => ProposeLessonStep.step(name, request)

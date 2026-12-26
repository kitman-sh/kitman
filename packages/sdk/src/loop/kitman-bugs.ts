import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { defineStep } from './host-step'

export const FileKitmanBugRequest = Schema.Struct({
  missionId: Schema.String,
  /** The Task the fault keeps from converging, which the blocker Task blocks. */
  taskId: Schema.String,
  runIds: Schema.Array(Schema.String),
  /** Written only in the blocker Task's note; no Feedback carries it. */
  suspectedCause: Schema.String
})

export type FileKitmanBugRequest = typeof FileKitmanBugRequest.Type

/**
 * How the bug reaches Kitman: the `agent` may send it, or a `person` must; `handled` once it was sent, asked about or
 * declined for this blocker; `no_evidence` when none of its Runs failed; `off` when this control plane sends none.
 */
export const KitmanBugSending = Schema.Literals(['agent', 'person', 'handled', 'no_evidence', 'off'])

export type KitmanBugSending = typeof KitmanBugSending.Type

export const KitmanBugFiled = Schema.Struct({
  blockerTaskId: Schema.String,
  blockerTaskKey: Schema.String,
  errorClass: Schema.String,
  /** False when the Mission already had an open blocker of this fault, which now blocks the Task too. */
  created: Schema.Boolean,
  sending: KitmanBugSending
})

export type KitmanBugFiled = typeof KitmanBugFiled.Type

export const FileKitmanBugStep = defineStep({
  id: 'fileKitmanBug',
  kind: 'file_kitman_bug',
  capability: undefined,
  request: FileKitmanBugRequest,
  result: KitmanBugFiled,
  double: request =>
    Effect.succeed({
      blockerTaskId: `kitman-bug:${request.missionId}`,
      blockerTaskKey: `kitman-bug:${request.missionId}`,
      errorClass: 'unknown',
      created: true,
      sending: 'agent' as const
    })
})

const BlockerOfMission = { missionId: Schema.String, blockerTaskId: Schema.String }

export const SendKitmanBugRequest = Schema.Struct({ ...BlockerOfMission, runIds: Schema.Array(Schema.String) })

export type SendKitmanBugRequest = typeof SendKitmanBugRequest.Type

/** The Kitman Feedback the blocker Task waits on; `fixed` when its fix already runs here. */
export const BlockedOnFeedback = Schema.Struct({ feedbackId: Schema.String, fixed: Schema.Boolean })

export type BlockedOnFeedback = typeof BlockedOnFeedback.Type

export const SendKitmanBugStep = defineStep({
  id: 'sendKitmanBug',
  kind: 'send_kitman_bug',
  capability: undefined,
  request: SendKitmanBugRequest,
  result: BlockedOnFeedback,
  double: request => Effect.succeed({ feedbackId: `feedback:${request.blockerTaskId}`, fixed: false })
})

export const ConfirmKitmanBugRequest = Schema.Struct({
  ...SendKitmanBugRequest.fields,
  recommendation: Schema.Literals(['Send', "Don't send"]),
  reason: Schema.String.check(Schema.isMinLength(1))
})

export type ConfirmKitmanBugRequest = typeof ConfirmKitmanBugRequest.Type

export const ConfirmKitmanBugStep = defineStep({
  id: 'confirmKitmanBug',
  kind: 'confirm_kitman_bug',
  capability: 'ask',
  request: ConfirmKitmanBugRequest,
  result: Schema.Struct({ questionId: Schema.String, runId: Schema.String }),
  double: (_request, name) => Effect.succeed({ questionId: `test-question/${name}`, runId: 'test-run' })
})

export const BlockOnFeedbackRequest = Schema.Struct({ ...BlockerOfMission, feedbackId: Schema.String })

export type BlockOnFeedbackRequest = typeof BlockOnFeedbackRequest.Type

export const BlockOnFeedbackStep = defineStep({
  id: 'blockOnFeedback',
  kind: 'block_on_feedback',
  capability: undefined,
  request: BlockOnFeedbackRequest,
  result: BlockedOnFeedback,
  double: request => Effect.succeed({ feedbackId: request.feedbackId, fixed: false })
})

export const UnparkTasksRequest = Schema.Struct(BlockerOfMission)

export type UnparkTasksRequest = typeof UnparkTasksRequest.Type

export const TasksUnparked = Schema.Struct({
  /** Each with the pickup state it is in now. */
  unparked: Schema.Array(Schema.Struct({ taskId: Schema.String, stateId: Schema.String })),
  /** Tasks still parked, as their Team has no pickup state. */
  withoutPickup: Schema.Array(Schema.String)
})

export type TasksUnparked = typeof TasksUnparked.Type

export const UnparkTasksStep = defineStep({
  id: 'unparkTasks',
  kind: 'unpark_tasks',
  capability: undefined,
  request: UnparkTasksRequest,
  result: TasksUnparked,
  double: () => Effect.succeed({ unparked: [], withoutPickup: [] })
})

/**
 * Files a fault of Kitman itself as a Backlog Task of the Mission, "Kitman bug: <error class>", that blocks the parked
 * Task: one open blocker per fault, found by the fingerprint Kitman folds Feedback bugs by. A note on it holds the
 * evidence and the suspected cause. Nothing is sent. The same authority and refusals as `parkTask`.
 */
export const fileKitmanBug = (name: string, request: FileKitmanBugRequest) => FileKitmanBugStep.step(name, request)

/**
 * Sends the bug a blocker Task waits on as Kitman Feedback, as evidence only, and links the two; a blocker already
 * linked sends nothing more. Fails with `step_refused` when the Workspace does not let agents send, none of the Runs
 * failed, or this control plane sends no Feedback. The same authority as `parkTask`.
 */
export const sendKitmanBug = (name: string, request: SendKitmanBugRequest) => SendKitmanBugStep.step(name, request)

/**
 * Prepares the bug a blocker Task waits on and asks the first of the Mission's lead, the Vision's owner and the
 * Delivery Owner who may read its Runs to send it as their own Feedback, returning `{ questionId, runId }` at once. Its
 * `question.settled` carries `feedbackId` once they send it. The same authority as `parkTask`.
 */
export const confirmKitmanBug = (name: string, request: ConfirmKitmanBugRequest) =>
  ConfirmKitmanBugStep.step(name, request)

/**
 * Links a Kitman Feedback of this Workspace to the blocker Task that waits on its fix, as `feedback.block` does, noting
 * it on the Task. The same authority as `parkTask`.
 */
export const blockOnFeedback = (name: string, request: BlockOnFeedbackRequest) =>
  BlockOnFeedbackStep.step(name, request)

/**
 * Moves each Task of the Mission the blocker Task blocks that is in Backlog with the "Parked by PM" Label to its Team's
 * pickup state, taking the Label off in the same update, and leaves any other alone. It starts no Run: pickup does. The
 * same authority as `parkTask`.
 */
export const unparkTasks = (name: string, request: UnparkTasksRequest) => UnparkTasksStep.step(name, request)

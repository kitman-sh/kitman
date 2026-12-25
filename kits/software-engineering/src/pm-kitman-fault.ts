import {
  action,
  blockOnFeedback,
  confirmKitmanBug,
  fileKitmanBug,
  type KitmanBugFiled,
  type QuestionSettled,
  type RecordedEvent,
  sendKitmanBug,
  unparkTasks
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { clipped } from './pm-reason'

/** A parked Task whose Runs Kitman itself failed. */
export type KitmanFault = {
  readonly missionId: string
  readonly taskId: string
  /** Names this fault's Steps, as its diagnosis is named. */
  readonly key: string
  readonly at: string
  readonly runIds: readonly string[]
  readonly suspectedCause: string
}

type Blocker = Pick<KitmanBugFiled, 'blockerTaskId' | 'blockerTaskKey'>

/** The PM's Questions about sending a Kitman bug, by Question id, with the blocker each Feedback is linked to. */
export type AskedKitmanBugs = Map<string, Blocker & { readonly missionId: string }>

type Entry = { readonly key: string; readonly at: string; readonly taskId: string }

const journal = ({ key, at, taskId }: Entry, kind: string, reason: string) =>
  action(`${kind}:${key}`, { v: 1, at, kind, subject: { type: 'task', id: taskId }, reason: clipped(reason) })

const sent = (feedbackId: string, { blockerTaskKey }: Blocker, by: string) =>
  `${by} as Kitman Feedback ${feedbackId}; ${blockerTaskKey} waits on its fix`

const send = (fault: KitmanFault, blocker: Blocker) => {
  const entry = { ...fault, taskId: blocker.blockerTaskId }

  return sendKitmanBug(`send_kitman_bug:${fault.key}`, {
    missionId: fault.missionId,
    blockerTaskId: blocker.blockerTaskId,
    runIds: fault.runIds
  }).pipe(
    Effect.flatMap(({ feedbackId }) => journal(entry, 'feedback_sent', sent(feedbackId, blocker, 'Sent it'))),
    Effect.catchTag('StepFailed', refused =>
      journal(entry, 'feedback_not_sent', `Not sent: Kitman refused it: ${refused.reason}`)
    )
  )
}

const ask = (fault: KitmanFault, { errorClass, ...blocker }: KitmanBugFiled, asked: AskedKitmanBugs) => {
  const { missionId, key, runIds } = fault
  const entry = { ...fault, taskId: blocker.blockerTaskId }
  const reason = `Kitman itself failed Runs ${runIds.join(', ')} (${errorClass}), and ${blocker.blockerTaskKey} blocks their Task until a fix, which Kitman can only make once it hears of the bug`

  return confirmKitmanBug(`ask_kitman_bug:${key}`, {
    missionId,
    blockerTaskId: blocker.blockerTaskId,
    runIds,
    recommendation: 'Send',
    reason: clipped(reason)
  }).pipe(
    Effect.tap(({ questionId }) => Effect.sync(() => asked.set(questionId, { ...blocker, missionId }))),
    Effect.andThen(journal(entry, 'asked', `Asked the lead to send it (irreversible), recommending "Send": ${reason}`)),
    Effect.catchTag('StepFailed', refused =>
      journal(entry, 'not_asked', `Not asked: Kitman refused its Question: ${refused.reason}`)
    )
  )
}

/**
 * Files the fault as the blocker of its parked Task, or blocks the Task with the open blocker the Mission has of it, then
 * sends the bug when the Workspace lets agents send, else asks the lead to.
 */
export const followKitmanFault = (fault: KitmanFault, asked: AskedKitmanBugs) =>
  Effect.gen(function* () {
    const { key, missionId, taskId, runIds, suspectedCause } = fault

    const filed = yield* fileKitmanBug(`file_kitman_bug:${key}`, { missionId, taskId, runIds, suspectedCause }).pipe(
      Effect.catchTag('StepFailed', refused =>
        Effect.as(
          journal(fault, 'blocker_not_filed', `No blocker filed: Kitman refused it: ${refused.reason}`),
          undefined
        )
      )
    )

    if (filed === undefined) return

    yield* journal(
      fault,
      'blocker_filed',
      filed.created
        ? `Filed ${filed.blockerTaskKey}, "Kitman bug: ${filed.errorClass}", which blocks it`
        : `Blocked it with the existing blocker ${filed.blockerTaskKey}, "Kitman bug: ${filed.errorClass}"`
    )

    if (filed.sending === 'agent') yield* send(fault, filed)

    if (filed.sending === 'person') yield* ask(fault, filed, asked)
  })

/** Links the Feedback the lead's Send produced to its blocker, once; any other end leaves the blocker and its Tasks. */
export const followKitmanBugAnswer = (settled: QuestionSettled, at: string, asked: AskedKitmanBugs) =>
  Effect.gen(function* () {
    const blocker = asked.get(settled.questionId)

    if (blocker === undefined) return

    asked.delete(settled.questionId)

    const { missionId, blockerTaskId, blockerTaskKey } = blocker
    const entry = { key: `answer:${settled.questionId}`, at, taskId: blockerTaskId }
    const feedbackId = settled.status === 'canceled' ? undefined : settled.feedbackId

    if (feedbackId === undefined)
      return yield* journal(
        entry,
        'feedback_not_sent',
        `Not sent: ${settled.status === 'canceled' ? 'its Question was canceled' : `the lead chose "${settled.answer}"`}; ${blockerTaskKey} and the Tasks it blocks stay until a person acts`
      )

    yield* blockOnFeedback(`block_on_feedback:${settled.questionId}`, { missionId, blockerTaskId, feedbackId }).pipe(
      Effect.andThen(journal(entry, 'feedback_sent', sent(feedbackId, blocker, 'The lead sent it'))),
      Effect.catchTag('StepFailed', refused =>
        journal(
          entry,
          'feedback_not_linked',
          `Kitman refused to link Kitman Feedback ${feedbackId} to ${blockerTaskKey}: ${refused.reason}`
        )
      )
    )
  })

const FeedbackFixed = Schema.Struct({ blockerTaskId: Schema.String, fixReleaseTag: Schema.String })

const decodeFeedbackFixed = Schema.decodeUnknownOption(FeedbackFixed)

/** Unparks to pickup each Task the fixed blocker blocks; pickup builds them, and a repeat finds none parked. */
export const rebuildAfterFix = (missionId: string, event: RecordedEvent) =>
  Effect.gen(function* () {
    const fixed = Option.getOrUndefined(decodeFeedbackFixed(event.data))

    if (fixed === undefined) return

    const { blockerTaskId, fixReleaseTag } = fixed

    const entryOf = (taskId: string) => ({ key: `${event.sequence}:${taskId}`, at: event.occurredAt, taskId })

    const moved = yield* unparkTasks(`unpark:${event.sequence}`, { missionId, blockerTaskId }).pipe(
      Effect.catchTag('StepFailed', refused =>
        Effect.as(
          journal(
            entryOf(blockerTaskId),
            'not_unparked',
            `Kitman refused to unpark the Tasks it blocks, though ${fixReleaseTag} fixes it: ${refused.reason}`
          ),
          undefined
        )
      )
    )

    if (moved === undefined) return

    for (const { taskId, stateId } of moved.unparked)
      yield* journal(
        entryOf(taskId),
        'rebuilt_after_fix',
        `Unparked to pickup state ${stateId}, as the running Kitman contains ${fixReleaseTag}, which fixes its blocker ${blockerTaskId}`
      )

    for (const taskId of moved.withoutPickup)
      yield* journal(
        entryOf(taskId),
        'not_unparked',
        `Still parked, though ${fixReleaseTag} fixes its blocker ${blockerTaskId}: its Team has no pickup state`
      )
  })

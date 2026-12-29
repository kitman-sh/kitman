import {
  blockOnFeedback,
  confirmKitmanBug,
  fileKitmanBug,
  type KitmanBugFiled,
  type QuestionSettled,
  type RecordedEvent,
  sendKitmanBug,
  unparkTasks
} from '@kitman-sh/sdk/loop'
import type { PmCause, PmFact } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { pmAction, refusedCause } from './pm-action'
import { clipped } from './pm-reason'

/** A Task whose Runs Kitman itself failed. */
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

const journal = ({ key, at, taskId }: Entry, kind: string, fact: PmFact) =>
  pmAction(`${kind}:${key}`, { at, kind, subject: { type: 'task', id: taskId }, fact })

const notSent = (entry: Entry, blockerTaskId: string, cause: PmCause) =>
  journal(entry, 'feedback_not_sent', { kind: 'bug_not_sent', blockerTaskId, cause })

const send = (fault: KitmanFault, { blockerTaskId }: Blocker) => {
  const entry = { ...fault, taskId: blockerTaskId }

  return sendKitmanBug(`send_kitman_bug:${fault.key}`, {
    missionId: fault.missionId,
    blockerTaskId,
    runIds: fault.runIds
  }).pipe(
    Effect.flatMap(({ feedbackId }) =>
      journal(entry, 'feedback_sent', { kind: 'bug_sent', blockerTaskId, feedbackId })
    ),
    Effect.catchTag('StepFailed', refused => notSent(entry, blockerTaskId, refusedCause(refused.reason)))
  )
}

const ask = (fault: KitmanFault, { errorClass, ...blocker }: KitmanBugFiled, asked: AskedKitmanBugs) => {
  const { missionId, key, runIds } = fault
  const { blockerTaskId } = blocker
  const entry = { ...fault, taskId: blockerTaskId }
  const recommendation = 'Send'
  const reason = `Kitman itself failed Runs ${runIds.join(', ')} (${errorClass}), and ${blocker.blockerTaskKey} blocks their Task until a fix, which Kitman can only make once it hears of the bug`

  return confirmKitmanBug(`ask_kitman_bug:${key}`, {
    missionId,
    blockerTaskId,
    runIds,
    recommendation,
    reason: clipped(reason)
  }).pipe(
    Effect.tap(({ questionId }) => Effect.sync(() => asked.set(questionId, { ...blocker, missionId }))),
    Effect.flatMap(({ questionId }) =>
      journal(entry, 'asked', {
        kind: 'bug_asked',
        blockerTaskId,
        questionId,
        runIds: [...runIds],
        errorClass,
        recommendation
      })
    ),
    Effect.catchTag('StepFailed', refused =>
      journal(entry, 'not_asked', { kind: 'bug_not_asked', blockerTaskId, cause: refusedCause(refused.reason) })
    )
  )
}

/** Files the fault as the blocker of its Task, or blocks the Task with the open blocker the Mission has of it. */
export const fileKitmanFault = (fault: KitmanFault) =>
  Effect.gen(function* () {
    const { key, missionId, taskId, runIds, suspectedCause } = fault

    const filing = yield* fileKitmanBug(`file_kitman_bug:${key}`, { missionId, taskId, runIds, suspectedCause }).pipe(
      Effect.map(filed => ({ _tag: 'Filed' as const, filed })),
      Effect.catchTag('StepFailed', ({ code, reason }) =>
        Effect.succeed(
          code === 'task_closed' ? { _tag: 'TaskClosed' as const, reason } : { _tag: 'Refused' as const, reason }
        )
      )
    )

    if (filing._tag === 'TaskClosed') {
      yield* journal(fault, 'not_needed', { kind: 'task_not_needed', taskId, cause: { kind: 'task-closed' } })

      return filing
    }

    if (filing._tag === 'Refused') {
      yield* journal(fault, 'blocker_not_filed', {
        kind: 'blocker_not_filed',
        taskId,
        cause: refusedCause(filing.reason)
      })

      return filing
    }

    const { filed } = filing

    const { blockerTaskId, created, errorClass } = filed

    yield* journal(fault, 'blocker_filed', { kind: 'blocker_filed', taskId, blockerTaskId, created, errorClass })

    return filing
  })

/** Sends the filed bug when the Workspace lets agents send, else asks the lead to, or says why nobody can. */
export const reportKitmanBug = (fault: KitmanFault, filed: KitmanBugFiled, asked: AskedKitmanBugs) => {
  const unsent = (kind: 'no-evidence' | 'feedback-off') =>
    notSent({ ...fault, taskId: filed.blockerTaskId }, filed.blockerTaskId, { kind })

  switch (filed.sending) {
    case 'agent':
      return send(fault, filed)
    case 'person':
      return ask(fault, filed, asked)
    case 'no_evidence':
      return unsent('no-evidence')
    case 'off':
      return unsent('feedback-off')
    case 'handled':
      return Effect.void
  }
}

/** Links the Feedback the lead's Send produced to its blocker, once; any other end leaves the blocker and its Tasks. */
export const followKitmanBugAnswer = (settled: QuestionSettled, at: string, asked: AskedKitmanBugs) =>
  Effect.gen(function* () {
    const blocker = asked.get(settled.questionId)

    if (blocker === undefined) return

    asked.delete(settled.questionId)

    const { missionId, blockerTaskId } = blocker
    const { questionId } = settled
    const entry = { key: `answer:${questionId}`, at, taskId: blockerTaskId }
    const feedbackId = settled.status === 'canceled' ? undefined : settled.feedbackId

    if (feedbackId === undefined)
      return yield* notSent(entry, blockerTaskId, { kind: settled.status === 'canceled' ? 'unanswered' : 'declined' })

    yield* blockOnFeedback(`block_on_feedback:${questionId}`, { missionId, blockerTaskId, feedbackId }).pipe(
      Effect.andThen(journal(entry, 'feedback_sent', { kind: 'bug_sent', blockerTaskId, feedbackId, questionId })),
      Effect.catchTag('StepFailed', refused =>
        journal(entry, 'feedback_not_linked', {
          kind: 'bug_not_linked',
          blockerTaskId,
          feedbackId,
          cause: refusedCause(refused.reason)
        })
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

    const { blockerTaskId, fixReleaseTag: tag } = fixed

    const entryOf = (taskId: string) => ({ key: `${event.sequence}:${taskId}`, at: event.occurredAt, taskId })

    const moved = yield* unparkTasks(`unpark:${event.sequence}`, { missionId, blockerTaskId }).pipe(
      Effect.catchTag('StepFailed', refused =>
        Effect.as(
          journal(entryOf(blockerTaskId), 'not_unparked', {
            kind: 'task_not_unparked',
            blockerTaskId,
            tag,
            cause: refusedCause(refused.reason)
          }),
          undefined
        )
      )
    )

    if (moved === undefined) return

    for (const { taskId, stateId } of moved.unparked)
      yield* journal(entryOf(taskId), 'rebuilt_after_fix', {
        kind: 'task_unparked',
        taskId,
        toStateId: stateId,
        blockerTaskId,
        tag
      })

    for (const taskId of moved.withoutPickup)
      yield* journal(entryOf(taskId), 'not_unparked', {
        kind: 'task_not_unparked',
        taskId,
        blockerTaskId,
        tag,
        cause: { kind: 'no-pickup-state' }
      })
  })

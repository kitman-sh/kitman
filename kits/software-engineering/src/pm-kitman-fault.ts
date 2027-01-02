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
import { action, refusedCause } from './pm-action'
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
  action(`${kind}:${key}`, { v: 1, at, kind, subject: { type: 'task', id: taskId }, fact })

const notSent = ({ blockerTaskId }: Pick<Blocker, 'blockerTaskId'>, cause: PmCause): PmFact => ({
  kind: 'feedback_not_sent',
  blockerTaskId,
  cause
})

const send = (fault: KitmanFault, blocker: Blocker) => {
  const entry = { ...fault, taskId: blocker.blockerTaskId }

  return sendKitmanBug(`send_kitman_bug:${fault.key}`, {
    missionId: fault.missionId,
    blockerTaskId: blocker.blockerTaskId,
    runIds: fault.runIds
  }).pipe(
    Effect.flatMap(({ feedbackId }) =>
      journal(entry, 'feedback_sent', { kind: 'feedback_sent', blockerTaskId: blocker.blockerTaskId, feedbackId })
    ),
    Effect.catchTag('StepFailed', refused =>
      journal(entry, 'feedback_not_sent', notSent(blocker, refusedCause(refused)))
    )
  )
}

const ask = (fault: KitmanFault, { errorClass, ...blocker }: KitmanBugFiled, asked: AskedKitmanBugs) => {
  const { missionId, key, runIds } = fault
  const { blockerTaskId } = blocker
  const recommendation = 'Send'
  const entry = { ...fault, taskId: blockerTaskId }
  const reason = `Kitman itself failed Runs ${runIds.join(', ')} (${errorClass}), and ${blocker.blockerTaskKey} blocks their Task until a fix, which Kitman can only make once it hears of the bug`

  return confirmKitmanBug(`ask_kitman_bug:${key}`, {
    missionId,
    blockerTaskId,
    runIds,
    recommendation,
    reason: clipped(reason)
  }).pipe(
    Effect.tap(({ questionId }) => Effect.sync(() => asked.set(questionId, { ...blocker, missionId }))),
    Effect.andThen(({ questionId }) =>
      journal(entry, 'asked', { kind: 'kitman_bug_asked', blockerTaskId, questionId, errorClass, recommendation })
    ),
    Effect.catchTag('StepFailed', refused =>
      journal(entry, 'not_asked', { kind: 'kitman_bug_not_asked', blockerTaskId, detail: clipped(refused.reason) })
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
      yield* journal(fault, 'not_needed', {
        kind: 'task_left',
        taskId,
        cause: { kind: 'task-closed' },
        detail: clipped(filing.reason)
      })

      return filing
    }

    if (filing._tag === 'Refused') {
      yield* journal(fault, 'blocker_not_filed', { kind: 'blocker_not_filed', taskId, cause: refusedCause(filing) })

      return filing
    }

    const { filed } = filing

    yield* journal(fault, 'blocker_filed', {
      kind: 'blocker_filed',
      blockerTaskId: filed.blockerTaskId,
      taskId,
      errorClass: filed.errorClass,
      created: filed.created
    })

    return filing
  })

/** Sends the filed bug when the Workspace lets agents send, else asks the lead to, or says why nobody can. */
export const reportKitmanBug = (fault: KitmanFault, filed: KitmanBugFiled, asked: AskedKitmanBugs) => {
  const unsent = (cause: PmCause) =>
    journal({ ...fault, taskId: filed.blockerTaskId }, 'feedback_not_sent', notSent(filed, cause))

  switch (filed.sending) {
    case 'agent':
      return send(fault, filed)
    case 'person':
      return ask(fault, filed, asked)
    case 'no_evidence':
      return unsent({ kind: 'no-evidence' })
    case 'off':
      return unsent({ kind: 'feedback-off' })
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
    const entry = { key: `answer:${settled.questionId}`, at, taskId: blockerTaskId }
    const feedbackId = settled.status === 'no_longer_needed' ? undefined : settled.feedbackId

    if (feedbackId === undefined)
      return yield* journal(
        entry,
        'feedback_not_sent',
        notSent(blocker, { kind: settled.status === 'no_longer_needed' ? 'question-canceled' : 'declined' })
      )

    yield* blockOnFeedback(`block_on_feedback:${settled.questionId}`, { missionId, blockerTaskId, feedbackId }).pipe(
      Effect.andThen(
        journal(entry, 'feedback_sent', {
          kind: 'feedback_sent',
          blockerTaskId,
          feedbackId,
          cause: { kind: 'answer', questionId: settled.questionId }
        })
      ),
      Effect.catchTag('StepFailed', refused =>
        journal(entry, 'feedback_not_linked', {
          kind: 'feedback_not_linked',
          blockerTaskId,
          feedbackId,
          cause: refusedCause(refused)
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

    const { blockerTaskId, fixReleaseTag } = fixed

    const about = { blockerTaskId, tag: fixReleaseTag }

    const entryOf = (taskId: string) => ({ key: `${event.sequence}:${taskId}`, at: event.occurredAt, taskId })

    const moved = yield* unparkTasks(`unpark:${event.sequence}`, { missionId, blockerTaskId }).pipe(
      Effect.catchTag('StepFailed', refused =>
        Effect.as(
          journal(entryOf(blockerTaskId), 'not_unparked', {
            kind: 'not_unparked',
            ...about,
            cause: refusedCause(refused)
          }),
          undefined
        )
      )
    )

    if (moved === undefined) return

    for (const { taskId, stateId } of moved.unparked)
      yield* journal(entryOf(taskId), 'rebuilt_after_fix', { kind: 'unparked', ...about, taskId, toStateId: stateId })

    for (const taskId of moved.withoutPickup)
      yield* journal(entryOf(taskId), 'not_unparked', {
        kind: 'not_unparked',
        ...about,
        taskId,
        cause: { kind: 'no-pickup-state' }
      })
  })

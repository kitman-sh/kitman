import { awaitingApproval, forgeReviewOutcome, notificationPreferenceOf } from '@kitman/core'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { changeRequests, organizations, runEventWaits, runs, tasks } from '@kitman/db'
import { Notifications, TaskProgress, type NotificationPayload } from '@kitman/tasks/application'
import { TaskId, UserId, type NotificationKind } from '@kitman/tasks/domain'
import { and, desc, eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { epicsTargeted, landedBy } from './delivery-target'
import { approvalCause, awaitsPersonApproval, waitedChangeRequest } from './event-waits'
import { runManifest } from './loop-catalog'
import { eligibleRunnerOnline } from './run-displays'
import type { Transaction } from './program-journal'
import { workspaceNotificationPreferences } from './workspace-preferences'

type RunRow = typeof runs.$inferSelect

/** The human responsible for a Run's decisions and handoff: its requester, which Child Runs inherit. */
export const deliveryOwnerOf = (run: Pick<RunRow, 'triggerJson'>) => {
  const requestedBy = run.triggerJson.metadata.requestedByUserId

  return RuntimeType.isString(requestedBy) ? requestedBy : undefined
}

const loopTitleOf = (tx: Transaction, run: RunRow) =>
  Effect.map(runManifest(tx, run), manifest =>
    RuntimeType.isJsonObject(manifest) && RuntimeType.isString(manifest.title) ? manifest.title : run.loopId
  )

type RunNotice = 'question_waiting' | 'run_failed' | 'review_ready' | 'no_runner' | 'run_finished' | 'drift_unresolved'

/**
 * Tells a Run's Delivery Owner about a cause, and for a Question the Task's assignee too, inside the transaction that
 * records it. Once per recipient, Run, kind and cause; nothing when the Workspace switched the kind's group off.
 */
export const notify = (
  tx: Transaction,
  input: {
    readonly run: RunRow
    readonly kind: RunNotice
    readonly cause: string
    readonly shown?: string
    /** The person whose action caused it; they are not told. */
    readonly byUserId?: string
    /** The ChangeRequest it is about; for `review_ready`, the newest one the Run opened when left out. */
    readonly changeRequestId?: string
  }
) =>
  Effect.gen(function* () {
    const { run } = input
    const owner = deliveryOwnerOf(run)

    const [workspace] = yield* tx
      .select({ metadata: organizations.metadata })
      .from(organizations)
      .where(eq(organizations.id, run.workspaceId))
      .limit(1)

    if (!workspaceNotificationPreferences(workspace?.metadata)[notificationPreferenceOf(input.kind)]) return

    const [task] =
      run.taskId === null
        ? []
        : yield* tx
            .select({ taskKey: tasks.taskKey, title: tasks.title, assigneeId: tasks.assigneeId })
            .from(tasks)
            .where(eq(tasks.id, run.taskId))
            .limit(1)

    const [changeRequest] =
      input.kind === 'review_ready'
        ? yield* tx
            .select({ url: changeRequests.url })
            .from(changeRequests)
            .where(
              input.changeRequestId === undefined
                ? eq(changeRequests.createdByActorId, `run:${run.id}`)
                : eq(changeRequests.id, input.changeRequestId)
            )
            .orderBy(desc(changeRequests.createdAt))
            .limit(1)
        : []

    const payload: NotificationPayload = {
      loopTitle: yield* loopTitleOf(tx, run),
      ...(task === undefined ? undefined : { taskKey: task.taskKey, taskTitle: task.title }),
      cause: input.shown ?? input.cause,
      ...(changeRequest === undefined ? undefined : { changeRequestUrl: changeRequest.url })
    }

    const about = {
      workspaceId: run.workspaceId,
      subject: { kind: 'run' as const, id: run.id },
      cause: input.cause,
      payload,
      ...(input.byUserId === undefined ? undefined : { actor: { type: 'human' as const, id: input.byUserId } }),
      ...(owner === undefined ? undefined : { deliveryOwner: UserId.make(owner) })
    }

    const notifications = yield* Notifications

    if (input.kind === 'question_waiting')
      return yield* notifications.notify({
        ...about,
        kind: input.kind,
        ...(task?.assigneeId == null ? undefined : { assignee: UserId.make(task.assigneeId) })
      })

    yield* notifications.notify({ ...about, kind: input.kind })
  })

/** Resolves the Run's Notifications of these kinds, or only those with `cause`; they leave the Inbox. */
export const resolveRun = (runId: string, kinds: readonly NotificationKind[], cause?: string) =>
  Effect.flatMap(Notifications, notifications =>
    notifications.resolve({
      subject: { kind: 'run', id: runId },
      kinds,
      ...(cause === undefined ? undefined : { cause })
    })
  )

export const resolveTask = (taskId: string, kinds: readonly NotificationKind[]) =>
  Effect.flatMap(Notifications, notifications =>
    notifications.resolve({ subject: { kind: 'task', id: taskId }, kinds })
  )

/** The Task the Run works on for itself: none when a Child Run works on its parent's. */
const ownTaskOf = (tx: Transaction, run: RunRow) =>
  Effect.gen(function* () {
    if (run.taskId === null) return undefined

    if (run.parentRunId === null) return TaskId.make(run.taskId)

    const [parent] = yield* tx.select({ taskId: runs.taskId }).from(runs).where(eq(runs.id, run.parentRunId)).limit(1)

    return parent?.taskId === run.taskId ? undefined : TaskId.make(run.taskId)
  })

/** Tells the Run's Task's subscribers how the Run is going, once per `cause`. */
const notifyProgress = (
  tx: Transaction,
  input: {
    readonly run: RunRow
    readonly taskId: TaskId
    readonly cause: string
    readonly shown: string
    readonly byUserId?: string
  }
) =>
  Effect.gen(function* () {
    yield* (yield* Notifications).aboutTask({
      taskId: input.taskId,
      kind: 'run_progress',
      cause: `${input.run.id}:${input.cause}`,
      payload: { loopTitle: yield* loopTitleOf(tx, input.run), cause: input.shown },
      ...(input.byUserId === undefined ? undefined : { actor: { type: 'human' as const, id: input.byUserId } })
    })
  })

/** The milestones a Run's write-back gives its Task; the code host reports the ChangeRequest ones. */
export type RunWriteBackMilestone = 'started' | 'failed' | 'blocked'

/**
 * Gives the Run's own Task a milestone of the Run's, and tells its subscribers when the Run starts. The person who
 * started the Run is not told.
 */
export const runMilestone = (tx: Transaction, run: RunRow, milestone: RunWriteBackMilestone) =>
  Effect.gen(function* () {
    const taskId = yield* ownTaskOf(tx, run)

    if (taskId === undefined) return
    yield* (yield* TaskProgress).applyMilestone({ taskId, milestone, source: { kind: 'run', id: run.id } })

    const owner = deliveryOwnerOf(run)

    if (milestone === 'started')
      yield* notifyProgress(tx, {
        run,
        taskId,
        cause: milestone,
        shown: milestone,
        ...(owner === undefined ? undefined : { byUserId: owner })
      })
  })

/** Moves the Run's own Task for a completed Run, and tells its subscribers how the Run finished. */
const settledProgress = (tx: Transaction, run: RunRow, byUserId: string | undefined) =>
  Effect.gen(function* () {
    const taskId = yield* ownTaskOf(tx, run)

    if (taskId === undefined || !['completed', 'failed', 'canceled', 'expired'].includes(run.status)) return

    if (run.status === 'completed')
      yield* (yield* TaskProgress).applyMilestone({
        taskId,
        milestone: 'completed',
        source: { kind: 'run', id: run.id }
      })

    yield* notifyProgress(tx, {
      run,
      taskId,
      cause: `${run.status}:${run.resourceVersion}`,
      shown: run.status,
      ...(byUserId === undefined ? undefined : { byUserId })
    })
  })

/**
 * Tells a top-level Run's Delivery Owner how it settled, and resolves what the Run no longer waits on; a Child Run
 * reports to its parent instead. The Run's own Task hears how it finished.
 */
export const notifySettled = (tx: Transaction, run: RunRow, byUserId?: string) =>
  Effect.gen(function* () {
    yield* settledProgress(tx, run, byUserId)
    yield* resolveApprovalWaits(tx, run.id)

    yield* resolveRun(
      run.id,
      run.status === 'completed' ? ['question_waiting', 'no_runner', 'run_failed'] : ['question_waiting', 'no_runner']
    )

    if (run.parentRunId !== null) return

    // A retried Run settles again; each settling is its own cause.
    const settled = {
      cause: `${run.status}:${run.resourceVersion}`,
      shown: run.status,
      ...(byUserId === undefined ? undefined : { byUserId })
    }

    switch (run.status) {
      case 'completed': {
        const [reviewable] = yield* tx
          .select({ id: changeRequests.id })
          .from(changeRequests)
          .where(
            and(eq(changeRequests.createdByActorId, `run:${run.id}`), inArray(changeRequests.status, ['draft', 'open']))
          )
          .limit(1)

        return yield* notify(tx, { run, kind: reviewable === undefined ? 'run_finished' : 'review_ready', ...settled })
      }

      case 'failed':
      case 'canceled':
      case 'expired':
        return yield* notify(tx, { run, kind: 'run_failed', ...settled })
      default:
        return
    }
  })

/** Asks the Run's Delivery Owner to approve the head its wait names. */
export const notifyAwaitingApproval = (
  tx: Transaction,
  run: RunRow,
  wait: { readonly deferredName: string; readonly filterJson: JsonValue | null }
) => {
  const { changeRequestId } = waitedChangeRequest(wait.filterJson)

  return notify(tx, {
    run,
    kind: 'review_ready',
    cause: approvalCause(wait.deferredName),
    shown: awaitingApproval,
    ...(changeRequestId === undefined ? undefined : { changeRequestId })
  })
}

/** Resolves the approvals a Run's waits asked its Delivery Owner for, once it no longer waits on them. */
const resolveApprovalWaits = (tx: Transaction, runId: string) =>
  Effect.gen(function* () {
    const waits = yield* tx
      .select({
        deferredName: runEventWaits.deferredName,
        eventType: runEventWaits.eventType,
        filterJson: runEventWaits.filterJson
      })
      .from(runEventWaits)
      .where(and(eq(runEventWaits.runId, runId), eq(runEventWaits.eventType, 'change_request.approval')))

    for (const wait of waits.filter(awaitsPersonApproval))
      yield* resolveRun(runId, ['review_ready'], approvalCause(wait.deferredName))
  })

/** Tells the Delivery Owner when a Run just became claimable and no eligible Runner is online to claim it. */
export const notifyIfNoRunner = (tx: Transaction, run: RunRow, now: Date) =>
  Effect.gen(function* () {
    if (run.parentRunId !== null) return

    if (yield* eligibleRunnerOnline(tx, run, now)) return

    yield* notify(tx, { run, kind: 'no_runner', cause: `claimable:${run.resourceVersion}`, shown: 'no Runner' })
  })

/** Resolves the review a merged or closed ChangeRequest a Run opened was waiting on. */
export const resolveReview = (changeRequest: { readonly status: string; readonly createdByActorId: string }) =>
  (changeRequest.status === 'merged' || changeRequest.status === 'closed') &&
  changeRequest.createdByActorId.startsWith('run:')
    ? resolveRun(changeRequest.createdByActorId.slice('run:'.length), ['review_ready'])
    : Effect.void

type ObservedChangeRequest = {
  readonly id: string
  readonly workspaceId: string
  readonly repoBindingId: string | null
  readonly targetBranch: string | null
  readonly status: string
  readonly providerMetadataJson: { readonly reviewState?: string }
  readonly createdByActorId: string
}

type ChangeRequestTransition = 'opened' | 'approved' | 'changes_requested' | 'merged' | 'closed'

const reviewOf = (
  changeRequest: Pick<ObservedChangeRequest, 'providerMetadataJson'> | undefined
): 'approved' | 'changes_requested' | undefined => forgeReviewOutcome(changeRequest?.providerMetadataJson.reviewState)

const isOpen = (changeRequest: Pick<ObservedChangeRequest, 'status'> | undefined) =>
  changeRequest?.status === 'open' || changeRequest?.status === 'draft'

const transitionsOf = (
  before: Pick<ObservedChangeRequest, 'status' | 'providerMetadataJson'> | undefined,
  after: ObservedChangeRequest
): readonly ChangeRequestTransition[] => {
  const review = reviewOf(after)

  return [
    ...(isOpen(after) && !isOpen(before) ? (['opened'] as const) : []),
    ...(review !== undefined && review !== reviewOf(before) ? [review] : []),
    ...(['merged', 'closed'] as const).filter(status => after.status === status && before?.status !== status)
  ]
}

/**
 * Applies what one observation of a ChangeRequest changed, inside the transaction that records it: its Task's
 * milestones, the review it ends, and news for the Task's subscribers. `before` is absent for a new ChangeRequest.
 */
export const observedChangeRequest = (input: {
  readonly tx: Pick<Transaction, 'select'>
  readonly before?: Pick<ObservedChangeRequest, 'status' | 'providerMetadataJson'>
  readonly after: ObservedChangeRequest
  /** The Tasks it delivers: each gets its milestones and notifications; none changes no Task. */
  readonly taskIds: readonly string[]
  readonly observationId: string
  readonly byUserId?: string
}) =>
  Effect.gen(function* () {
    const { after } = input
    const source = { kind: 'change_request' as const, id: after.id }

    yield* resolveReview(after)

    const transitions = transitionsOf(input.before, after)

    const epics =
      transitions.length === 0
        ? new Set<string>()
        : yield* epicsTargeted(input.tx, after.workspaceId, input.taskIds, after.targetBranch)

    const landed = transitions.includes('merged')
      ? yield* landedBy(input.tx, after.workspaceId, input.taskIds, after)
      : new Set<string>()

    for (const transition of transitions)
      for (const taskId of input.taskIds.map(id => TaskId.make(id))) {
        if (transition === 'opened' && !epics.has(taskId))
          yield* (yield* TaskProgress).applyMilestone({ taskId, milestone: 'change_request_opened', source })

        if (transition === 'merged' && landed.has(taskId))
          yield* (yield* TaskProgress).applyMilestone({ taskId, milestone: 'merged', source })

        yield* (yield* Notifications).aboutTask({
          taskId,
          kind: 'change_request_update',
          cause: `${input.observationId}:${transition}`,
          payload: { cause: transition },
          ...(input.byUserId === undefined ? undefined : { actor: { type: 'human' as const, id: input.byUserId } })
        })
      }
  })

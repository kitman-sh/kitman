import {
  awaitingApproval,
  changeDiscarded,
  deliveryEvents,
  workLeftOpen,
  forgeReviewOutcome,
  NotificationFilesLength,
  NotificationProjectSubject,
  notificationPreferenceOf,
  pushEventOf
} from '@kitman/core'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  changeRequests,
  changeRequestTasks,
  events,
  notifications as notificationRecords,
  organizations,
  missions,
  runEventWaits,
  runs,
  runVerifications,
  tasks,
  teams
} from '@kitman/db'
import { readableMission, readableRun, readableTeam } from '@kitman/db/team-reader'
import { Notifications, TaskProgress, type NotificationPayload } from '@kitman/tasks/application'
import { TaskId, UserId, type NotificationKind } from '@kitman/tasks/domain'
import { and, desc, eq, inArray, isNull, like, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as ChangeRequestTasks from './change-request-tasks'
import { epicsTargeted, landedBy } from './delivery-target'
import { approvalCause, awaitsPersonApproval, waitedChangeRequest } from './event-waits'
import { runManifest } from './loop-catalog'
import { openApprovalQuestionIn, settleApprovalQuestionsIn } from './approval-questions'
import { fromPmIn } from './pm-questions'
import { currentDate } from '@kitman/core/time'
import { revertLandedIn } from './program-run/reverts'
import { settleChangeRequestFindingsIn } from './review-findings'
import { eligibleRunnerOnline } from './run-displays'
import { missingParts } from './runs-below'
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

type RunNotice =
  | 'question_waiting'
  | 'question_rating'
  | 'run_failed'
  | 'review_ready'
  | 'no_runner'
  | 'run_finished'
  | 'drift_unresolved'

/** Those of `userIds` who may read the Run, as the Inbox shows its Notifications to them alone. */
export const readersOf = (tx: Transaction, runId: string, userIds: readonly string[]) =>
  Effect.map(
    Effect.forEach(userIds, userId =>
      Effect.map(
        tx
          .select({ id: runs.id })
          .from(runs)
          .where(and(eq(runs.id, runId), readableRun({ person: userId })))
          .limit(1),
        found => (found.length === 0 ? [] : [UserId.make(userId)])
      )
    ),
    readers => readers.flat()
  )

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
    /** The one person a Question, or the rating of one, is addressed to, told in place of the Delivery Owner and the Task's assignee. */
    readonly addressee?: string
    /**
     * The people a `no_runner` concerns in place of the Delivery Owner, and a Runner the Run waits for, or to use once
     * `shown` says it is `awaitingApproval`. Its Task goes unnamed; those who may not read the Run are told about the
     * Runner instead, without naming the Run.
     */
    readonly waitsFor?: { readonly runnerId: string; readonly recipients: readonly string[] }
    /** Why a Mission's PM passed the Question on, or which Runners the Run waits for. */
    readonly reason?: string
    /** The network host the Question asks for, beside which the Run works on. */
    readonly requestedHost?: string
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
      run.taskId === null || input.waitsFor !== undefined
        ? []
        : yield* tx
            .select({ taskKey: tasks.taskKey, title: tasks.title, assigneeId: tasks.assigneeId })
            .from(tasks)
            .where(eq(tasks.id, run.taskId))
            .limit(1)

    const [changeRequest] =
      input.kind === 'review_ready' || input.changeRequestId !== undefined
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
      ...(input.reason === undefined ? undefined : { reason: input.reason }),
      ...(changeRequest === undefined ? undefined : { changeRequestUrl: changeRequest.url }),
      ...(input.requestedHost === undefined ? undefined : { requestedHost: input.requestedHost })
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
      return yield* notifications.notify(
        input.addressee === undefined
          ? {
              ...about,
              kind: input.kind,
              ...(task?.assigneeId == null ? undefined : { assignee: UserId.make(task.assigneeId) })
            }
          : { ...about, kind: input.kind, deliveryOwner: UserId.make(input.addressee) }
      )

    if (input.kind === 'question_rating')
      return input.addressee === undefined
        ? undefined
        : yield* notifications.notify({ ...about, kind: input.kind, rater: UserId.make(input.addressee) })

    if (input.kind === 'no_runner' && input.waitsFor !== undefined) {
      const { runnerId, recipients } = input.waitsFor
      const readers = yield* readersOf(tx, run.id, recipients)

      yield* notifications.notify({ ...about, kind: input.kind, recipients: readers })

      return yield* notifications.notify({
        workspaceId: run.workspaceId,
        subject: { kind: 'runner', id: runnerId },
        cause: input.cause,
        payload: {
          ...(input.shown === awaitingApproval ? { cause: awaitingApproval } : undefined),
          ...(input.reason === undefined ? undefined : { reason: input.reason })
        },
        kind: input.kind,
        recipients: recipients.map(userId => UserId.make(userId)).filter(userId => !readers.includes(userId))
      })
    }

    const fromPm = pushEventOf(input.kind) !== undefined && (yield* fromPmIn(tx, run))

    yield* notifications.notify({ ...about, kind: input.kind, ...(fromPm ? { fromPm: true } : undefined) })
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

const deployWaitPrefix = 'deploy:'

/** The `cause` of the `no_runner` that says deploy `verificationId` waits. */
export const deployWaitCause = (verificationId: string) => `${deployWaitPrefix}${verificationId}`

const deployApprovalPrefix = 'deploy-approval:'

/** The `cause` of the `no_runner` that says deploy `verificationId` waits for an approval its recipient cannot see. */
export const deployApprovalCause = (verificationId: string) => `${deployApprovalPrefix}${verificationId}`

const resolveRunnerWait = (cause: string) =>
  Effect.flatMap(Notifications, notifications =>
    notifications.resolve({ subject: { kind: 'runner' }, kinds: ['no_runner'], cause })
  )

/** Resolves what everyone was told about deploy `verificationId` of the Run waiting, once a Runner has it. */
export const resolveDeployWait = (runId: string, verificationId: string) => {
  const cause = deployWaitCause(verificationId)

  return Effect.andThen(resolveRun(runId, ['no_runner'], cause), resolveRunnerWait(cause))
}

/** Resolves what those who may not read its Run were told about deploy `verificationId` waiting for approval. */
export const resolveDeployApprovalWait = (verificationId: string) =>
  resolveRunnerWait(deployApprovalCause(verificationId))

/** Resolves what those who may not read the settled Run were told about its deploys waiting. */
const resolveRunnerWaits = (tx: Transaction, runId: string) =>
  Effect.gen(function* () {
    const waits = yield* tx
      .selectDistinct({ cause: notificationRecords.cause })
      .from(notificationRecords)
      .where(
        and(
          eq(notificationRecords.subjectKind, 'runner'),
          eq(notificationRecords.kind, 'no_runner'),
          isNull(notificationRecords.resolvedAt),
          or(
            ...[deployWaitPrefix, deployApprovalPrefix].map(prefix =>
              inArray(
                notificationRecords.cause,
                tx
                  .select({ cause: sql<string>`${prefix}::text || ${runVerifications.id}` })
                  .from(runVerifications)
                  .where(eq(runVerifications.runId, runId))
              )
            )
          )
        )
      )

    yield* Effect.forEach(waits, ({ cause }) => resolveRunnerWait(cause), { discard: true })
  })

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

const stringsOf = (value: JsonValue | undefined) =>
  Array.isArray(value) && value.every(RuntimeType.isString) ? value : undefined

/**
 * Tells the Project's lead about a conflict a Run could not settle, when a delivery Event Kitman recorded started it and
 * its Output names `conflicts`, as a held Land's does. The item is the Project's, which the lead must be able to read;
 * the files, the Run and the ChangeRequest are named only to a lead who may read the Run's Team.
 */
const notifyDeliveryConflict = (tx: Transaction, run: RunRow) =>
  Effect.gen(function* () {
    if (!deliveryEvents.includes(run.triggerJson.event) || !RuntimeType.isJsonObject(run.outputJson)) return

    const conflicts = stringsOf(run.outputJson.conflicts)

    if (conflicts === undefined) return

    const [event] = yield* tx
      .select({ sourceKind: events.sourceKind, data: events.payloadJson })
      .from(events)
      .where(and(eq(events.id, run.triggerJson.eventId), eq(events.workspaceId, run.workspaceId)))
      .limit(1)

    const data = event?.sourceKind === 'domain' && RuntimeType.isJsonObject(event.data) ? event.data : undefined

    if (
      !RuntimeType.isString(data?.projectId) ||
      !RuntimeType.isString(data.branch) ||
      !RuntimeType.isString(data.base) ||
      !RuntimeType.isString(data.repository)
    )
      return

    const [project] = yield* tx
      .select({ name: missions.name, leadId: missions.leadId })
      .from(missions)
      .where(and(eq(missions.id, data.projectId), eq(missions.workspaceId, run.workspaceId)))
      .limit(1)

    if (project?.leadId === null || project?.leadId === undefined) return

    const { leadId } = project

    const lead = { person: leadId }

    const [readable] = yield* tx
      .select({ id: missions.id })
      .from(missions)
      .where(and(eq(missions.id, data.projectId), readableMission(missions.id, lead)))
      .limit(1)

    if (readable === undefined) return

    const [workspace] = yield* tx
      .select({ metadata: organizations.metadata })
      .from(organizations)
      .where(eq(organizations.id, run.workspaceId))
      .limit(1)

    if (!workspaceNotificationPreferences(workspace?.metadata)[notificationPreferenceOf('delivery_conflicted')]) return

    const [team] =
      run.teamId === null
        ? [{ id: null }]
        : yield* tx
            .select({ id: teams.id })
            .from(teams)
            .where(and(eq(teams.id, run.teamId), readableTeam(teams.id, lead)))
            .limit(1)

    const output = run.outputJson.changeRequest

    const named = RuntimeType.isString(data.changeRequestId)
      ? data.changeRequestId
      : RuntimeType.isJsonObject(output) && RuntimeType.isString(output.id)
        ? output.id
        : undefined

    // The link is the ChangeRequest Kitman holds from the branch into its base, never one an Output names.
    const [delivering] =
      team === undefined || named === undefined
        ? []
        : yield* tx
            .select({ url: changeRequests.url })
            .from(changeRequests)
            .where(
              and(
                eq(changeRequests.id, named),
                eq(changeRequests.workspaceId, run.workspaceId),
                eq(changeRequests.repoBindingId, data.repository),
                eq(changeRequests.sourceBranch, data.branch),
                eq(changeRequests.targetBranch, data.base)
              )
            )
            .limit(1)

    const files = conflicts.slice(0, NotificationFilesLength)

    yield* (yield* Notifications).notify({
      kind: 'delivery_conflicted',
      workspaceId: run.workspaceId,
      subject: { kind: NotificationProjectSubject.literal, id: data.projectId },
      cause: `conflicts:${run.id}`,
      payload: {
        loopTitle: yield* loopTitleOf(tx, run),
        projectId: data.projectId,
        projectName: project.name,
        branch: data.branch,
        base: data.base,
        ...(team === undefined
          ? undefined
          : {
              runId: run.id,
              files,
              ...(conflicts.length > files.length ? { moreFiles: conflicts.length - files.length } : undefined),
              ...(delivering === undefined || delivering.url.length > 2048
                ? undefined
                : { changeRequestUrl: delivering.url })
            })
      },
      lead: UserId.make(leadId)
    })
  })

/** Whether the completed Run reads partial, as its Run page shows it. */
export const readsPartial = (tx: Transaction, run: RunRow) =>
  Effect.map(
    tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.id, run.id), missingParts(undefined)))
      .limit(1),
    found => found.length > 0
  )

const leftOpenCause = (changeRequestId: string) => `${workLeftOpen}:${changeRequestId}`

/** The newest open ChangeRequest the Run opened, works on through its Input, or delivers its Task. */
export const openChangeRequestOf = (tx: Transaction, run: RunRow) =>
  Effect.gen(function* () {
    const named = RuntimeType.isJsonObject(run.inputJson) ? run.inputJson.changeRequestId : undefined

    const [open] = yield* tx
      .select({ id: changeRequests.id })
      .from(changeRequests)
      .leftJoin(
        changeRequestTasks,
        and(eq(changeRequestTasks.changeRequestId, changeRequests.id), ChangeRequestTasks.linked)
      )
      .where(
        and(
          eq(changeRequests.workspaceId, run.workspaceId),
          inArray(changeRequests.status, ['draft', 'open']),
          or(
            eq(changeRequests.createdByActorId, `run:${run.id}`),
            RuntimeType.isString(named) ? eq(changeRequests.id, named) : undefined,
            run.taskId === null ? undefined : eq(changeRequestTasks.taskId, run.taskId)
          )
        )
      )
      .orderBy(desc(changeRequests.createdAt))
      .limit(1)

    return open?.id
  })

/** Whether the Run dropped its change, which its Delivery Owner was told in place of it finishing. */
const discardedChange = (tx: Transaction, runId: string) =>
  Effect.map(
    tx
      .select({ id: notificationRecords.id })
      .from(notificationRecords)
      .where(
        and(
          eq(notificationRecords.subjectKind, 'run'),
          eq(notificationRecords.subjectId, runId),
          eq(notificationRecords.kind, 'run_finished'),
          eq(notificationRecords.cause, changeDiscarded)
        )
      )
      .limit(1),
    ([told]) => told !== undefined
  )

/**
 * Tells a top-level Run's Delivery Owner how it settled, and resolves what the Run no longer waits on; a Child Run
 * reports to its parent instead. The Run's own Task hears how it finished.
 */
export const notifySettled = (tx: Transaction, run: RunRow, byUserId?: string) =>
  Effect.gen(function* () {
    yield* settledProgress(tx, run, byUserId)
    yield* resolveApprovalWaits(tx, run.id)
    yield* resolveRunnerWaits(tx, run.id)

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
        yield* notifyDeliveryConflict(tx, run)

        // Whatever Loop it ran, a Run that left work on an open ChangeRequest leaves its Delivery Owner the next move.
        const leftOpen = (yield* readsPartial(tx, run)) ? yield* openChangeRequestOf(tx, run) : undefined

        if (leftOpen !== undefined)
          return yield* notify(tx, {
            run,
            kind: 'review_ready',
            ...settled,
            cause: leftOpenCause(leftOpen),
            shown: workLeftOpen,
            changeRequestId: leftOpen
          })

        if (yield* discardedChange(tx, run.id)) return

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

/**
 * Asks the Run's Delivery Owner to approve the head its wait names. A Run the PM started asks with a human-only
 * Question instead, since the PM's work pushes only Questions.
 */
export const notifyAwaitingApproval = (
  tx: Transaction,
  run: RunRow,
  wait: { readonly deferredName: string; readonly filterJson: JsonValue | null }
) =>
  Effect.gen(function* () {
    const { changeRequestId, head } = waitedChangeRequest(wait.filterJson)

    const asked =
      changeRequestId !== undefined && (yield* fromPmIn(tx, run))
        ? yield* openApprovalQuestionIn(tx, run, {
            deferredName: wait.deferredName,
            changeRequestId,
            ...(head === undefined ? undefined : { head })
          })
        : undefined

    if (asked !== undefined)
      return yield* notify(tx, {
        run,
        kind: 'question_waiting',
        cause: asked.waitId,
        shown: asked.stepKey,
        changeRequestId: asked.changeRequestId,
        ...(asked.addressee === undefined ? undefined : { addressee: asked.addressee })
      })

    return yield* notify(tx, {
      run,
      kind: 'review_ready',
      cause: approvalCause(wait.deferredName),
      shown: awaitingApproval,
      ...(changeRequestId === undefined ? undefined : { changeRequestId })
    })
  })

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

/** Resolves unresolved work-left items, for these ChangeRequests or, with `ofTask`, for any ChangeRequest of that Task's Runs. */
const resolveLeftOpen = (
  tx: Transaction,
  input: { readonly workspaceId: string; readonly changeRequestIds?: readonly string[]; readonly ofTask?: string }
) =>
  Effect.gen(function* () {
    const causes = input.changeRequestIds?.map(leftOpenCause)

    if (causes?.length === 0) return

    const left = yield* tx
      .selectDistinct({ runId: notificationRecords.subjectId, cause: notificationRecords.cause })
      .from(notificationRecords)
      .where(
        and(
          eq(notificationRecords.workspaceId, input.workspaceId),
          eq(notificationRecords.subjectKind, 'run'),
          eq(notificationRecords.kind, 'review_ready'),
          isNull(notificationRecords.resolvedAt),
          causes === undefined
            ? like(notificationRecords.cause, `${workLeftOpen}:%`)
            : inArray(notificationRecords.cause, causes),
          input.ofTask === undefined
            ? undefined
            : inArray(
                notificationRecords.subjectId,
                tx.select({ id: runs.id }).from(runs).where(eq(runs.taskId, input.ofTask))
              )
        )
      )

    for (const { runId, cause } of left) yield* resolveRun(runId, ['review_ready'], cause)
  })

/** Someone took on the work a Run left: a top-level Run starts on its Task or on its ChangeRequest. */
export const resolveTakenOn = (
  tx: Transaction,
  run: Pick<RunRow, 'workspaceId' | 'parentRunId' | 'taskId' | 'inputJson'>
) => {
  if (run.parentRunId !== null) return Effect.void

  const named = RuntimeType.isJsonObject(run.inputJson) ? run.inputJson.changeRequestId : undefined

  return Effect.all(
    [
      RuntimeType.isString(named)
        ? resolveLeftOpen(tx, { workspaceId: run.workspaceId, changeRequestIds: [named] })
        : Effect.void,
      run.taskId === null
        ? Effect.void
        : resolveLeftOpen(tx, {
            workspaceId: run.workspaceId,
            ofTask: run.taskId
          })
    ],
    { discard: true }
  )
}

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
  readonly tx: Transaction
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

    if (transitions.includes('merged') || transitions.includes('closed'))
      yield* resolveLeftOpen(input.tx, { workspaceId: after.workspaceId, changeRequestIds: [after.id] })

    if (transitions.includes('merged'))
      yield* settleChangeRequestFindingsIn(input.tx, {
        changeRequestId: after.id,
        outcome: 'merged',
        source: input.observationId,
        now: yield* currentDate
      })
    else if (transitions.includes('closed'))
      yield* settleChangeRequestFindingsIn(input.tx, {
        changeRequestId: after.id,
        outcome: 'closed',
        source: input.observationId,
        now: yield* currentDate
      })

    // A forge approval wakes the Run itself; a request for changes settles it only from a person Kitman knows.
    for (const outcome of transitions.filter(
      (transition): transition is 'approved' | 'changes_requested' =>
        transition === 'approved' || (transition === 'changes_requested' && input.byUserId !== undefined)
    ))
      yield* settleApprovalQuestionsIn(input.tx, {
        changeRequestId: after.id,
        outcome,
        cause: `${input.observationId}:${outcome}`,
        ...(input.byUserId === undefined ? undefined : { byUserId: input.byUserId })
      })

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

    if (after.status === 'merged') yield* revertLandedIn(input.tx, after)
  })

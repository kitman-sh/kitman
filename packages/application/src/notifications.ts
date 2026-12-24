import {
  awaitingApproval,
  canonicalSha256,
  decodeJournalExit,
  deliveryEvents,
  workLeftOpen,
  forgeReviewOutcome,
  NotificationFilesLength,
  NotificationProjectSubject,
  notificationPreferenceOf
} from '@kitman/core'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  changeRequests,
  changeRequestTasks,
  events,
  externalEffects,
  notifications as notificationRecords,
  organizations,
  missions,
  runEventWaits,
  runJournalActivities,
  runs,
  tasks,
  teams
} from '@kitman/db'
import { readableMission, readableTeam } from '@kitman/db/team-reader'
import { Notifications, TaskProgress, type NotificationPayload } from '@kitman/tasks/application'
import { TaskId, UserId, type NotificationKind } from '@kitman/tasks/domain'
import { and, asc, desc, eq, inArray, isNotNull, isNull, like, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as ChangeRequestTasks from './change-request-tasks'
import { epicsTargeted, landedBy } from './delivery-target'
import { approvalCause, awaitsPersonApproval, waitedChangeRequest } from './event-waits'
import { runManifest } from './loop-catalog'
import { revertLandedIn } from './program-run/reverts'
import { eligibleRunnerOnline } from './run-displays'
import { unsettledStatuses } from './program-run/shared'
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

    yield* heldMergesLanded(tx, run, taskId)

    // A merge still held is unreleased at its gate, so no Run completes its Task.
    if (run.status === 'completed' && !(yield* mergeStillHeld(tx, taskId)))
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
const readsPartial = (tx: Transaction, run: RunRow) =>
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
const openChangeRequestOf = (tx: Transaction, run: RunRow) =>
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
  readonly mergeRevision?: string | null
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

/** Merge attempts that may have made the merge: one refused, or abandoned to a person, is in neither. */
const mergingStates = ['prepared', 'executing', 'unknown', 'reconciling', 'confirmed_applied'] as const

/**
 * The Run whose attempt made the forge's merge, when no Run reported its own, of the attempts by Runs on `taskIds`: the
 * earliest the forge confirmed at this merge revision, else the earliest still under way, as the forge takes the first
 * merge it is sent and refuses those after it.
 */
const mergerInLedger = (
  tx: Transaction,
  changeRequest: Pick<ObservedChangeRequest, 'id' | 'workspaceId' | 'mergeRevision'>,
  taskIds: readonly string[]
) =>
  Effect.gen(function* () {
    const target = (key: string) => sql`${externalEffects.providerTargetJson}->>${key}`

    const attempts = yield* tx
      .select({
        runId: externalEffects.runId,
        state: externalEffects.state,
        responseDigest: sql<string | null>`${externalEffects.outcomeJson}->>'responseDigest'`
      })
      .from(externalEffects)
      .innerJoin(
        changeRequests,
        and(
          eq(changeRequests.id, changeRequest.id),
          eq(target('providerPath'), changeRequests.provider),
          eq(target('providerHostRef'), changeRequests.host),
          eq(target('repositoryOrProjectId'), changeRequests.providerRepositoryId),
          eq(target('parentResourceId'), changeRequests.externalId)
        )
      )
      .innerJoin(runs, and(eq(runs.id, externalEffects.runId), inArray(runs.taskId, [...taskIds])))
      .where(
        and(
          eq(externalEffects.workspaceId, changeRequest.workspaceId),
          eq(externalEffects.operationFamily, 'merge_change_request'),
          inArray(externalEffects.state, mergingStates)
        )
      )
      .orderBy(asc(externalEffects.createdAt), asc(externalEffects.id))

    // A merge attempt records the revision it merged at, as `{ id }`; a refused one records why.
    const revision = changeRequest.mergeRevision ?? undefined

    const confirmed =
      revision === undefined
        ? new Set<string>()
        : new Set([revision, revision.toLowerCase()].map(id => canonicalSha256({ id })))

    return (
      attempts.find(attempt => attempt.state === 'confirmed_applied' && confirmed.has(attempt.responseDigest ?? '')) ??
      attempts.find(attempt => attempt.state !== 'confirmed_applied')
    )?.runId
  })

/** The topmost Run on `runId`'s Task at or above it, which holds a merge `runId` made. */
export const mergeHolderOf = (tx: Transaction, workspaceId: string, runId: string) =>
  Effect.gen(function* () {
    const runOf = (id: string) =>
      tx
        .select({ id: runs.id, taskId: runs.taskId, parentRunId: runs.parentRunId })
        .from(runs)
        .where(and(eq(runs.id, id), eq(runs.workspaceId, workspaceId)))
        .limit(1)

    const [merger] = yield* runOf(runId)
    const taskId = merger?.taskId ?? null

    if (merger === undefined || taskId === null) return undefined

    let holder = merger
    const seen = new Set([holder.id])

    while (holder.parentRunId !== null && !seen.has(holder.parentRunId)) {
      const [parent] = yield* runOf(holder.parentRunId)

      if (parent === undefined || parent.taskId !== taskId) break
      seen.add(parent.id)
      holder = parent
    }

    return { runId: holder.id, taskId }
  })

type MergeHold = { readonly runId: string; readonly taskId: string }

/**
 * The hold on a merge `mergedByRunId` made, or the ledger says a Run on a landed Task made: its holder, while that Run is
 * unsettled. A Run that reports its own merge has locked its holder first, as a parent Run comes before its child.
 */
const mergeHoldOf = (
  tx: Transaction,
  changeRequest: Pick<ObservedChangeRequest, 'id' | 'workspaceId' | 'mergeRevision'>,
  mergedByRunId: string | undefined,
  landed: ReadonlySet<string>
) =>
  Effect.gen(function* () {
    const mergerId = mergedByRunId ?? (yield* mergerInLedger(tx, changeRequest, [...landed]))
    const hold = mergerId === undefined ? undefined : yield* mergeHolderOf(tx, changeRequest.workspaceId, mergerId)

    if (hold === undefined) return undefined

    // A Run settles with its row locked, so it either settled already or sees this hold when it does.
    const [locked] = yield* tx.select({ status: runs.status }).from(runs).where(eq(runs.id, hold.runId)).for('share')

    return locked !== undefined && unsettledStatuses.includes(locked.status) ? (hold satisfies MergeHold) : undefined
  })

const holdingRow = (changeRequestId: string, taskId: string) =>
  and(eq(changeRequestTasks.changeRequestId, changeRequestId), eq(changeRequestTasks.taskId, taskId))

/** Whether a merge of the Task, held for a Run, has not moved it yet. */
const mergeStillHeld = (tx: Transaction, taskId: string) =>
  Effect.map(
    tx
      .select({ id: changeRequests.id })
      .from(changeRequestTasks)
      .innerJoin(changeRequests, eq(changeRequests.id, changeRequestTasks.changeRequestId))
      .where(
        and(
          eq(changeRequestTasks.taskId, taskId),
          isNotNull(changeRequestTasks.mergeHeldByRunId),
          ChangeRequestTasks.linked,
          eq(changeRequests.status, 'merged'),
          isNull(changeRequests.revertedAt)
        )
      )
      .limit(1),
    rows => rows.length > 0
  )

/** A Step visit of Release's gate, such as `step/gate` or `step/gate#2`. */
const gateVisit = /^step\/(?:.+\/)?gate(?:#(\d+))?$/u

/** Whether a journaled Step visit ended in its Step's error, or passed; an interrupted one did neither. */
const visitOutcome = (exitJson: JsonValue) =>
  Effect.map(Effect.option(decodeJournalExit(exitJson)), decoded => {
    if (Option.isNone(decoded) || !Exit.isSuccess(decoded.value)) return undefined

    return RuntimeType.isJsonObject(decoded.value.value) && 'error' in decoded.value.value ? 'failed' : 'passed'
  })

type GateResult = { readonly at: number; readonly visit: number; readonly failed: boolean }

/** What a Release Run's Input says it gates: none gates its branch head. */
const ReleaseGating = Schema.Struct({
  revision: Schema.optional(Schema.String),
  drafted: Schema.optional(Schema.Struct({ revision: Schema.optional(Schema.String) }))
})

const gatedRevisionOf = (input: JsonValue | null) => {
  const gating = Option.getOrUndefined(Schema.decodeUnknownOption(ReleaseGating)(input))

  return gating?.revision ?? gating?.drafted?.revision
}

/**
 * Reads the Releases below `holder` once, and says of a held merge whether the last gate any Release of it ran failed:
 * one of its Task and repository, at its merge revision or its branch head. A Release started again does not clear
 * that failure until its own gate passes.
 */
const gatesBelow = (tx: Transaction, holder: RunRow) =>
  Effect.gen(function* () {
    const below = new Set<string>()
    let level = [holder.id]

    while (level.length > 0) {
      const children = yield* tx
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.workspaceId, holder.workspaceId), inArray(runs.parentRunId, level)))

      level = children.map(child => child.id).filter(id => !below.has(id))

      for (const id of level) below.add(id)
    }

    const releases =
      below.size === 0
        ? []
        : yield* tx
            .select({
              id: runs.id,
              taskId: runs.taskId,
              repoBindingId: runs.repoBindingId,
              inputJson: runs.inputJson,
              outputJson: runs.outputJson,
              updatedAt: runs.updatedAt
            })
            .from(runs)
            .where(and(inArray(runs.id, [...below]), eq(runs.role, 'release')))

    const visits =
      releases.length === 0
        ? []
        : yield* tx
            .select({
              runId: runJournalActivities.runId,
              name: runJournalActivities.name,
              exitJson: runJournalActivities.exitJson,
              createdAt: runJournalActivities.createdAt
            })
            .from(runJournalActivities)
            .where(
              and(
                inArray(
                  runJournalActivities.runId,
                  releases.map(release => release.id)
                ),
                like(runJournalActivities.name, 'step/%gate%')
              )
            )

    const results = new Map<string, GateResult[]>()

    for (const visit of visits) {
      const count = gateVisit.exec(visit.name)
      const outcome = count === null ? undefined : yield* visitOutcome(visit.exitJson)

      if (outcome !== undefined)
        results.set(visit.runId, [
          ...(results.get(visit.runId) ?? []),
          { at: visit.createdAt.getTime(), visit: Number(count?.[1] ?? 1), failed: outcome === 'failed' }
        ])
    }

    // A Release from before its gate asked ends gate_failed.
    for (const release of releases)
      if (RuntimeType.isJsonObject(release.outputJson) && release.outputJson.status === 'gate_failed')
        results.set(release.id, [
          ...(results.get(release.id) ?? []),
          { at: release.updatedAt.getTime(), visit: Number.MAX_SAFE_INTEGER, failed: true }
        ])

    return (held: {
      readonly taskId: string
      readonly repoBindingId: string | null
      readonly mergeRevision: string | null
    }) => {
      const last = releases
        .filter(release => {
          const gated = gatedRevisionOf(release.inputJson)

          return (
            release.taskId === held.taskId &&
            (held.repoBindingId === null || release.repoBindingId === held.repoBindingId) &&
            (gated === undefined ||
              held.mergeRevision === null ||
              gated.toLowerCase() === held.mergeRevision.toLowerCase())
          )
        })
        .flatMap(release => results.get(release.id) ?? [])
        .reduce<GateResult | undefined>(
          (latest, result) =>
            latest === undefined || result.at > latest.at || (result.at === latest.at && result.visit > latest.visit)
              ? result
              : latest,
          undefined
        )

      return last?.failed === true
    }
  })

/**
 * Moves the Task for each merge `run` held, now it settled, before its `completed` as when the merge moved it at
 * once; a merge whose Release last failed its gate stays held until a full Release ships it.
 */
const heldMergesLanded = (tx: Transaction, run: RunRow, taskId: TaskId) =>
  Effect.gen(function* () {
    const held = yield* tx
      .select({
        id: changeRequests.id,
        workspaceId: changeRequests.workspaceId,
        repoBindingId: changeRequests.repoBindingId,
        targetBranch: changeRequests.targetBranch,
        mergeRevision: changeRequests.mergeRevision
      })
      .from(changeRequestTasks)
      .innerJoin(changeRequests, eq(changeRequests.id, changeRequestTasks.changeRequestId))
      .where(
        and(
          eq(changeRequestTasks.mergeHeldByRunId, run.id),
          eq(changeRequestTasks.taskId, taskId),
          ChangeRequestTasks.linked,
          eq(changeRequests.status, 'merged'),
          isNull(changeRequests.revertedAt)
        )
      )

    if (held.length === 0) return

    const unreleasedAtGate = yield* gatesBelow(tx, run)

    for (const changeRequest of held) {
      if (unreleasedAtGate({ taskId, ...changeRequest })) continue

      // Only a hold still on a linked row moves the Task, as an unlink may have committed since the read.
      const cleared = yield* tx
        .update(changeRequestTasks)
        .set({ mergeHeldByRunId: null })
        .where(
          and(
            holdingRow(changeRequest.id, taskId),
            eq(changeRequestTasks.mergeHeldByRunId, run.id),
            ChangeRequestTasks.linked
          )
        )
        .returning({ taskId: changeRequestTasks.taskId })

      if (cleared.length > 0 && (yield* landedBy(tx, run.workspaceId, [taskId], changeRequest)).has(taskId))
        yield* (yield* TaskProgress).applyMilestone({
          taskId,
          milestone: 'merged',
          source: { kind: 'change_request', id: changeRequest.id }
        })
    }
  })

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
  /** The Run that merged it, when that Run reports its own merge. */
  readonly mergedByRunId?: string
}) =>
  Effect.gen(function* () {
    const { after } = input
    const source = { kind: 'change_request' as const, id: after.id }

    yield* resolveReview(after)

    const transitions = transitionsOf(input.before, after)

    if (transitions.includes('merged') || transitions.includes('closed'))
      yield* resolveLeftOpen(input.tx, { workspaceId: after.workspaceId, changeRequestIds: [after.id] })

    const epics =
      transitions.length === 0
        ? new Set<string>()
        : yield* epicsTargeted(input.tx, after.workspaceId, input.taskIds, after.targetBranch)

    const landed = transitions.includes('merged')
      ? yield* landedBy(input.tx, after.workspaceId, input.taskIds, after)
      : new Set<string>()

    const hold = landed.size === 0 ? undefined : yield* mergeHoldOf(input.tx, after, input.mergedByRunId, landed)

    for (const transition of transitions)
      for (const taskId of input.taskIds.map(id => TaskId.make(id))) {
        if (transition === 'opened' && !epics.has(taskId))
          yield* (yield* TaskProgress).applyMilestone({ taskId, milestone: 'change_request_opened', source })

        if (transition === 'merged' && landed.has(taskId)) {
          // `before` may be read before an earlier merge record committed; the link's hold is current.
          const [link] = yield* input.tx
            .select({ mergeHeldByRunId: changeRequestTasks.mergeHeldByRunId })
            .from(changeRequestTasks)
            .where(holdingRow(after.id, taskId))
            .for('update')

          const heldAlready = link !== undefined && link.mergeHeldByRunId !== null

          if (heldAlready) {
            // The merge moves the Task only as its holder says.
          } else if (hold?.taskId === taskId)
            yield* input.tx
              .update(changeRequestTasks)
              .set({ mergeHeldByRunId: hold.runId })
              .where(holdingRow(after.id, taskId))
          else yield* (yield* TaskProgress).applyMilestone({ taskId, milestone: 'merged', source })
        }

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

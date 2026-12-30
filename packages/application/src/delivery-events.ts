import {
  canonicalSha256,
  deliveryConflictedEvent,
  deliveryMissingEvent,
  forgeReportsConflict,
  type ChangeRequestProviderMetadata,
  type Event
} from '@kitman/core'
import {
  changeRequests,
  changeRequestTasks,
  events,
  milestones,
  missions,
  repoBindings,
  runs,
  tasks,
  teamDeliverySettings
} from '@kitman/db'
import { readableMission } from '@kitman/db/team-reader'
import { and, eq, inArray, isNull, notInArray, or, sql } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import { occurrenceFromRow, storeEventIn } from './event.service'
import type { Transaction } from './program-journal'
import { allRead, readersOf } from './release-trigger'

type ChangeRequestRow = typeof changeRequests.$inferSelect

type Repository = { readonly id: string; readonly defaultTargetBranch: string }

/** Where a target branch's work is held and the branch it delivers into, as the delivery Events name them. */
export type TargetBranchScope = {
  readonly base: string
  readonly projectId: string
  readonly milestoneId?: string
}

/**
 * Whether the Task works in `repositoryId`, as Run admission chooses its repository: the Task's own, else its Team's
 * default, else one its Runs or ChangeRequests used, else, before any Run chose one, its Team's first own repository.
 */
export const taskWorksIn = (workspaceId: string | AnyPgColumn, repositoryId: string | AnyPgColumn) => {
  const usedByRun = sql`EXISTS (SELECT 1 FROM ${runs} WHERE ${runs.taskId} = ${tasks.id} AND ${runs.repoBindingId} = ${repositoryId})`
  const ranAnywhere = sql`EXISTS (SELECT 1 FROM ${runs} WHERE ${runs.taskId} = ${tasks.id} AND ${runs.repoBindingId} IS NOT NULL)`

  const delivered = sql`EXISTS (SELECT 1 FROM ${changeRequestTasks} INNER JOIN ${changeRequests} ON ${changeRequests.id} = ${changeRequestTasks.changeRequestId} WHERE ${changeRequestTasks.taskId} = ${tasks.id} AND ${changeRequestTasks.unlinkedAt} IS NULL AND ${changeRequests.repoBindingId} = ${repositoryId})`

  const teamsFirst = sql`(SELECT ${repoBindings.id} FROM ${repoBindings} WHERE ${repoBindings.workspaceId} = ${workspaceId} AND ${repoBindings.status} = 'active' AND ${repoBindings.teamId} = ${tasks.teamId} ORDER BY ${repoBindings.id} LIMIT 1)`

  return or(
    eq(tasks.repoBindingId, repositoryId),
    and(isNull(tasks.repoBindingId), eq(teamDeliverySettings.defaultRepoBindingId, repositoryId)),
    and(
      isNull(tasks.repoBindingId),
      isNull(teamDeliverySettings.defaultRepoBindingId),
      or(usedByRun, delivered, and(sql`NOT ${ranAnywhere}`, sql`${teamsFirst} = ${repositoryId}`))
    )
  )
}

/**
 * The Project, and Milestone when it is a Milestone's, whose target branch `branch` is in `repository`, and the branch
 * it delivers into. Each layer is read on its own, with work of its own in the repository, among the open Projects every
 * reader of `teamId` may read. With `base`, only those delivering into it count; then those of `taskIds`, the Tasks the
 * ChangeRequest delivers, when any is; none for the default branch, a branch none names, or one several still name.
 */
const targetBranchScope = (
  tx: Transaction,
  scope: {
    readonly workspaceId: string
    readonly teamId: string | null
    readonly repository: Repository
    readonly branch: string
    readonly base?: string
    readonly taskIds?: readonly string[]
  }
) =>
  Effect.gen(function* () {
    const { workspaceId, repository, branch } = scope
    const defaultBranch = repository.defaultTargetBranch

    if (branch === defaultBranch) return undefined

    const readers = scope.teamId === null ? [{ person: undefined }] : yield* readersOf(tx, scope.teamId)

    const openMission = and(
      eq(missions.workspaceId, workspaceId),
      notInArray(missions.status, ['completed', 'canceled']),
      allRead(readers, reader => readableMission(missions.id, reader))
    )

    const projectRows = yield* tx
      .selectDistinct({ projectId: missions.id })
      .from(missions)
      .innerJoin(tasks, and(eq(tasks.missionId, missions.id), eq(tasks.workspaceId, workspaceId)))
      .leftJoin(teamDeliverySettings, eq(teamDeliverySettings.teamId, tasks.teamId))
      .where(and(openMission, eq(missions.targetBranch, branch), taskWorksIn(workspaceId, repository.id)))

    const milestoneRows = yield* tx
      .selectDistinct({ projectId: missions.id, milestoneId: milestones.id, project: missions.targetBranch })
      .from(milestones)
      .innerJoin(missions, eq(missions.id, milestones.missionId))
      .innerJoin(tasks, and(eq(tasks.milestoneId, milestones.id), eq(tasks.workspaceId, workspaceId)))
      .leftJoin(teamDeliverySettings, eq(teamDeliverySettings.teamId, tasks.teamId))
      .where(and(openMission, eq(milestones.targetBranch, branch), taskWorksIn(workspaceId, repository.id)))

    const candidates: readonly TargetBranchScope[] = [
      ...projectRows.map(row => ({ base: defaultBranch, projectId: row.projectId })),
      ...milestoneRows.map(row => ({
        base: row.project ?? defaultBranch,
        projectId: row.projectId,
        milestoneId: row.milestoneId
      }))
    ].filter(candidate => candidate.base !== branch && (scope.base === undefined || candidate.base === scope.base))

    const causes =
      scope.taskIds === undefined || scope.taskIds.length === 0 || candidates.length < 2
        ? []
        : yield* tx
            .select({ projectId: tasks.missionId, milestoneId: tasks.milestoneId })
            .from(tasks)
            .where(and(eq(tasks.workspaceId, workspaceId), inArray(tasks.id, [...scope.taskIds])))

    const caused = candidates.filter(candidate =>
      causes.some(task =>
        candidate.milestoneId === undefined
          ? task.projectId === candidate.projectId
          : task.milestoneId === candidate.milestoneId
      )
    )

    const [only, ...others] = caused.length > 0 ? caused : candidates

    return others.length === 0 ? only : undefined
  })

const repositoryOf = (tx: Transaction, changeRequest: ChangeRequestRow) =>
  Effect.map(
    tx
      .select({ id: repoBindings.id, defaultTargetBranch: repoBindings.defaultTargetBranch })
      .from(repoBindings)
      .where(
        and(eq(repoBindings.id, changeRequest.repoBindingId), eq(repoBindings.workspaceId, changeRequest.workspaceId))
      )
      .limit(1),
    ([repository]) => repository
  )

/** The target branch a merged ChangeRequest went into and the branch it delivers into, which the forge is asked about. */
export const mergedDeliveryOf = (tx: Transaction, merged: ChangeRequestRow, taskIds: readonly string[]) =>
  Effect.gen(function* () {
    if (merged.status !== 'merged') return undefined

    const repository = yield* repositoryOf(tx, merged)

    if (repository === undefined) return undefined

    const scope = yield* targetBranchScope(tx, {
      workspaceId: merged.workspaceId,
      teamId: merged.teamId,
      repository,
      branch: merged.targetBranch,
      taskIds
    })

    return scope === undefined ? undefined : { repository: repository.id, branch: merged.targetBranch, ...scope }
  })

type Delivery = NonNullable<Effect.Success<ReturnType<typeof mergedDeliveryOf>>>

const missingKey = (changeRequestId: string) => canonicalSha256({ changeRequestId })

const conflictedKey = (changeRequestId: string, head: string) =>
  canonicalSha256({ changeRequestId, head: head.toLowerCase() })

const eventId = (eventType: string, key: string) => `${eventType.replace('.', '-')}:${key}`

const deliveryEvent = (
  changeRequest: ChangeRequestRow,
  eventType: string,
  key: string,
  data: { readonly [field: string]: string },
  at: string
): Event => {
  const id = eventId(eventType, key)
  const producer = { kind: 'change_request', id: changeRequest.id }

  return {
    contractVersion: 'run.v1',
    id,
    workspaceId: changeRequest.workspaceId,
    ...(changeRequest.teamId === null ? undefined : { teamId: changeRequest.teamId }),
    sourceKind: 'domain',
    eventType,
    source: { kind: 'domain', producer, transactionId: id, eventId: id, aggregate: producer },
    auth: { mode: 'transactional_outbox', producer, transactionId: id },
    subject: { kind: 'change_request', id: changeRequest.id },
    correlation: { changeRequestId: changeRequest.id },
    occurredAt: at,
    receivedAt: at,
    ordering: { key: `branch:${data.repository}:${data.branch}`, guarantee: 'arrival', gapPolicy: 'process_arrival' },
    payload: {
      schema: {
        kind: 'typebox_ref',
        name: eventType,
        version: '1',
        sha256: canonicalSha256({ eventType, version: '1' })
      },
      data,
      digest: canonicalSha256(data)
    },
    // Keyed on what happened, not on the scope it names, so a redelivery after the scope changed restates the first.
    deduplication: {
      scope: `change_request:${changeRequest.id}:${eventType}`,
      keyDigest: key,
      basis: 'transaction_event'
    },
    createdAt: at
  }
}

const storedEvent = (tx: Transaction, workspaceId: string, id: string) =>
  Effect.map(
    tx
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.id, id), eq(events.workspaceId, workspaceId)))
      .limit(1),
    ([row]) => row !== undefined
  )

/** Records the Event once; one recorded before stands as it was, so its scope is what it first named. */
const recordOnce = (tx: Transaction, event: Event) =>
  Effect.gen(function* () {
    if (yield* storedEvent(tx, event.workspaceId, event.id)) return []

    return [yield* storeEventIn(tx, event)]
  })

/** Whether Kitman holds an open ChangeRequest from `branch` into `base` in the repository itself, not from a fork. */
const openDeliveryHeld = (tx: Transaction, workspaceId: string, delivery: Delivery) =>
  Effect.map(
    tx
      .select({ id: changeRequests.id })
      .from(changeRequests)
      .where(
        and(
          eq(changeRequests.workspaceId, workspaceId),
          eq(changeRequests.repoBindingId, delivery.repository),
          eq(changeRequests.sourceBranch, delivery.branch),
          eq(changeRequests.targetBranch, delivery.base),
          eq(changeRequests.status, 'open'),
          sql`coalesce((${changeRequests.providerMetadataJson} ->> 'forked')::boolean, false) = false`
        )
      )
      .limit(1),
    rows => rows.length > 0
  )

/** What the forge said, read before the transaction, of open ChangeRequests from a target branch into its base. */
export type ForgeDelivery = { readonly branch: string; readonly base: string; readonly open: boolean }

/**
 * Records the delivery Events one forge delivery about a ChangeRequest implies, in the transaction that records the
 * delivery, and gives back those it recorded. `delivery.missing` for a merge into a Milestone's or a Project's target
 * branch from which no ChangeRequest is open into its base, as the forge said in `forge` and else as Kitman holds it;
 * `delivery.conflicted` for the forge saying the open ChangeRequest from such a branch into its base conflicts at the
 * head it now has. A ChangeRequest that is only behind implies none.
 */
export const recordDeliveryEventsIn = (
  tx: Transaction,
  observed: {
    readonly changeRequest: ChangeRequestRow
    /** The mergeability and head the delivery itself reported. */
    readonly reported: ChangeRequestProviderMetadata
    readonly taskIds: readonly string[]
    readonly forge?: ForgeDelivery | undefined
    readonly at: string
  }
) =>
  Effect.gen(function* () {
    const { changeRequest, reported, taskIds, at } = observed

    if (changeRequest.status === 'merged') {
      const key = missingKey(changeRequest.id)

      if (yield* storedEvent(tx, changeRequest.workspaceId, eventId(deliveryMissingEvent, key))) return []

      const delivery = yield* mergedDeliveryOf(tx, changeRequest, taskIds)

      if (delivery === undefined) return []

      const { forge } = observed

      const open =
        forge !== undefined && forge.branch === delivery.branch && forge.base === delivery.base
          ? forge.open
          : yield* openDeliveryHeld(tx, changeRequest.workspaceId, delivery)

      return open ? [] : yield* recordOnce(tx, deliveryEvent(changeRequest, deliveryMissingEvent, key, delivery, at))
    }

    const head = reported.headCommitSha?.toLowerCase()

    if (
      changeRequest.status !== 'open' ||
      !forgeReportsConflict(reported) ||
      head === undefined ||
      head !== changeRequest.providerMetadataJson.headCommitSha?.toLowerCase() ||
      reported.forked === true ||
      changeRequest.providerMetadataJson.forked === true
    )
      return []

    const repository = yield* repositoryOf(tx, changeRequest)

    if (repository === undefined) return []

    const scope = yield* targetBranchScope(tx, {
      workspaceId: changeRequest.workspaceId,
      teamId: changeRequest.teamId,
      repository,
      branch: changeRequest.sourceBranch,
      base: changeRequest.targetBranch,
      taskIds
    })

    if (scope === undefined) return []

    return yield* recordOnce(
      tx,
      deliveryEvent(
        changeRequest,
        deliveryConflictedEvent,
        conflictedKey(changeRequest.id, head),
        {
          repository: repository.id,
          branch: changeRequest.sourceBranch,
          ...scope,
          changeRequestId: changeRequest.id,
          head
        },
        at
      )
    )
  })

/**
 * The delivery Events a delivery about `changeRequest` at `head` may have recorded, for a redelivery to take in again
 * when taking them in failed after they were recorded.
 */
export const recordedDeliveryEvents = (tx: Transaction, changeRequest: ChangeRequestRow, head: string | undefined) =>
  Effect.gen(function* () {
    const ids = [
      eventId(deliveryMissingEvent, missingKey(changeRequest.id)),
      ...(head === undefined ? [] : [eventId(deliveryConflictedEvent, conflictedKey(changeRequest.id, head))])
    ]

    const rows = yield* tx
      .select()
      .from(events)
      .where(and(eq(events.workspaceId, changeRequest.workspaceId), inArray(events.id, ids)))

    return rows.map(occurrenceFromRow)
  })

import { canonicalSha256, type Event, releaseDueEvent, releasesOn, type ResolvedReleaseTrigger } from '@kitman/core'
import { mergeTurnResource } from '@kitman/core/resource-claim'
import { currentDate, toDate } from '@kitman/core/time'
import { changeRequests, releaseDrainMerges, repoBindings, resourceClaims, runs, tasks } from '@kitman/db'
import { and, arrayContains, asc, desc, eq, exists, inArray, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import { inRepository } from './change-request-ready'
import { tasksOf } from './change-request-tasks'
import type { Transaction } from './program-journal'
import {
  drainMaxWaitMinutesIn,
  missionBranchTriggerIn,
  releasedRevisionsIn,
  releaseTriggerOfTaskIn
} from './release-trigger'
import { contextReleaseTrigger } from './run-context'

type ChangeRequestRow = typeof changeRequests.$inferSelect

type Merge = Pick<ChangeRequestRow, 'id' | 'workspaceId' | 'teamId' | 'repoBindingId' | 'sourceBranch'>

const activeStatuses = ['pending', 'running', 'blocked'] as const

/** The Loop whose Run lands its ChangeRequest from start to end; a Build calls it to land its own. */
const conductorLoop = 'conductor'

/** A Run granted merging, for itself or, as a Build is, for a Loop it calls. */
const mayMerge = arrayContains(runs.grantedCapabilities, ['merge_change_request'])

const callers = alias(runs, 'callers')

/** The Mission a Run was started for, itself or, for a Conductor that Land called, the Run that called it. */
const landedMissionId = sql<
  string | null
>`coalesce(${runs.contextJson}->'mission'->>'id', ${callers.contextJson}->'mission'->>'id')`

/**
 * The release trigger a merge falls under: the landing Run's own choice when it made one, as Conductor reads it, else
 * the one its Task's Mission, the Team or the Workspace sets. A Run landing a Mission's branch is given the trigger the
 * Mission's work resolves to, as the merge has no Task to read it from, so that keeps the layer that set it.
 */
const releaseTriggerOfMergeIn = (tx: Transaction, merge: Merge) =>
  Effect.gen(function* () {
    const landers = yield* tx
      .select({ context: runs.contextJson, missionId: landedMissionId })
      .from(runs)
      .leftJoin(callers, eq(callers.id, runs.parentRunId))
      .where(
        and(
          eq(runs.workspaceId, merge.workspaceId),
          mayMerge,
          sql`${runs.inputJson}->>'changeRequestId' = ${merge.id}`,
          sql`${runs.contextJson}->'releaseTrigger'->>'layer' = 'run'`
        )
      )
      .orderBy(desc(runs.createdAt))
      .limit(1)

    const own = contextReleaseTrigger(landers[0]?.context ?? null)
    const missionId = landers[0]?.missionId ?? undefined
    const [taskId] = yield* tasksOf(tx, merge.id)

    const passedOn =
      taskId !== undefined || missionId === undefined
        ? undefined
        : yield* missionBranchTriggerIn(tx, {
            workspaceId: merge.workspaceId,
            projectId: missionId,
            repoBindingId: merge.repoBindingId,
            branch: merge.sourceBranch
          })

    if (passedOn !== undefined && passedOn.trigger.trigger === own?.trigger) return passedOn

    const [task] =
      taskId === undefined
        ? []
        : yield* tx
            .select({ teamId: tasks.teamId, missionId: tasks.missionId })
            .from(tasks)
            .where(eq(tasks.id, taskId))
            .limit(1)

    const scope = {
      workspaceId: merge.workspaceId,
      teamId: task?.teamId ?? merge.teamId ?? undefined,
      projectId: task?.missionId ?? undefined
    }

    return { ...scope, trigger: own ?? (yield* releaseTriggerOfTaskIn(tx, scope)) }
  })

/** Has a ChangeRequest's merge into its repository's default branch wait for a Release, under a `drain` trigger. */
export const drainMergeIn = (tx: Transaction, merged: Merge & Pick<ChangeRequestRow, 'targetBranch'>) =>
  Effect.gen(function* () {
    const [repository] = yield* tx
      .select({ defaultBranch: repoBindings.defaultTargetBranch })
      .from(repoBindings)
      .where(eq(repoBindings.id, merged.repoBindingId))
      .limit(1)

    if (repository?.defaultBranch !== merged.targetBranch) return

    const { trigger, ...scope } = yield* releaseTriggerOfMergeIn(tx, merged)

    if (releasesOn(trigger) !== 'drain') return

    const now = yield* currentDate
    const maxWaitMinutes = yield* drainMaxWaitMinutesIn(tx, scope, trigger.layer)

    yield* tx
      .insert(releaseDrainMerges)
      .values({
        changeRequestId: merged.id,
        repoBindingId: merged.repoBindingId,
        dueAt: toDate(now.getTime() + maxWaitMinutes * 60_000),
        createdAt: now
      })
      .onConflictDoNothing()
  })

/**
 * Whether a Run in the repository releases it, and whether one is landing work on `branch`: a Conductor of a
 * ChangeRequest into it, or any Run holding its merge turn. A Release holds the repository's release claim, so another
 * started now would only wait behind it.
 */
const workIn = (
  tx: Transaction,
  repository: { readonly workspaceId: string; readonly id: string; readonly branch: string }
) =>
  Effect.gen(function* () {
    const active = and(eq(runs.workspaceId, repository.workspaceId), inArray(runs.status, [...activeStatuses]))

    const into = tx
      .select({ id: changeRequests.id })
      .from(changeRequests)
      .where(
        and(
          eq(changeRequests.workspaceId, repository.workspaceId),
          eq(changeRequests.repoBindingId, repository.id),
          eq(changeRequests.targetBranch, repository.branch)
        )
      )

    const releasing = and(eq(runs.role, 'release'), inRepository(repository.id))

    const conducting = and(eq(runs.loopId, conductorLoop), inArray(sql`${runs.inputJson}->>'changeRequestId'`, into))

    const holdsMergeTurn = exists(
      tx
        .select({ runId: resourceClaims.runId })
        .from(resourceClaims)
        .where(
          and(
            eq(resourceClaims.workspaceId, repository.workspaceId),
            eq(resourceClaims.resource, mergeTurnResource(repository.id, repository.branch)),
            eq(resourceClaims.runId, runs.id)
          )
        )
    )

    const working = yield* tx
      .selectDistinct({ releasing: sql<boolean>`${runs.role} IS NOT DISTINCT FROM 'release'` })
      .from(runs)
      .where(and(active, or(releasing, conducting, holdsMergeTurn)))

    return { releasing: working.some(run => run.releasing), landing: working.some(run => !run.releasing) }
  })

const drainedEvent = (
  repository: { readonly workspaceId: string; readonly id: string },
  release: {
    readonly teamId: string | undefined
    readonly releaseWhen: ResolvedReleaseTrigger
    readonly changeRequestIds: readonly string[]
  },
  at: Date
): Event => {
  const key = canonicalSha256(release.changeRequestIds.toSorted())
  const id = `release-drain:${repository.id}:${key}`
  const producer = { kind: 'repository', id: repository.id }
  const time = at.toISOString()

  const data = {
    drain: true,
    repoBindingId: repository.id,
    releaseWhen: release.releaseWhen,
    changeRequestIds: [...release.changeRequestIds]
  }

  return {
    contractVersion: 'run.v1',
    id,
    workspaceId: repository.workspaceId,
    ...(release.teamId === undefined ? undefined : { teamId: release.teamId }),
    sourceKind: 'domain',
    eventType: releaseDueEvent,
    source: { kind: 'domain', producer, transactionId: id, eventId: id, aggregate: producer },
    auth: { mode: 'transactional_outbox', producer, transactionId: id },
    subject: producer,
    correlation: {},
    occurredAt: time,
    receivedAt: time,
    ordering: { key: `repository:${repository.id}`, guarantee: 'arrival', gapPolicy: 'process_arrival' },
    payload: {
      schema: {
        kind: 'typebox_ref',
        name: releaseDueEvent,
        version: '1',
        sha256: canonicalSha256({ eventType: releaseDueEvent, version: '1' })
      },
      data,
      digest: canonicalSha256(data)
    },
    deduplication: { scope: `release_drain:${repository.id}`, keyDigest: key, basis: 'transaction_event' },
    createdAt: time
  }
}

/**
 * The `release.due` a repository's waiting merges make, once nothing lands on its default branch any more or the first
 * of them is due, and takes them off the wait. None while a Release runs there, however long they have waited; and none
 * for a merge a Release already holds, or whose trigger is no longer `drain`.
 */
export const drainedReleaseIn = (tx: Transaction, repoBindingId: string, now: Date) =>
  Effect.gen(function* () {
    const waiting = yield* tx
      .select({ dueAt: releaseDrainMerges.dueAt, changeRequest: changeRequests })
      .from(releaseDrainMerges)
      .innerJoin(changeRequests, eq(changeRequests.id, releaseDrainMerges.changeRequestId))
      .where(eq(releaseDrainMerges.repoBindingId, repoBindingId))
      .orderBy(asc(releaseDrainMerges.createdAt), asc(releaseDrainMerges.changeRequestId))
      .for('update', { of: releaseDrainMerges, skipLocked: true })

    const [repository] = yield* tx
      .select({
        id: repoBindings.id,
        workspaceId: repoBindings.workspaceId,
        teamId: repoBindings.teamId,
        branch: repoBindings.defaultTargetBranch
      })
      .from(repoBindings)
      .where(eq(repoBindings.id, repoBindingId))
      .limit(1)

    if (repository === undefined || waiting.length === 0) return undefined

    const work = yield* workIn(tx, repository)

    if (work.releasing || (work.landing && waiting.every(merge => merge.dueAt > now))) return undefined

    yield* tx.delete(releaseDrainMerges).where(
      inArray(
        releaseDrainMerges.changeRequestId,
        waiting.map(merge => merge.changeRequest.id)
      )
    )

    const released = yield* releasedRevisionsIn(
      tx,
      repoBindingId,
      waiting.flatMap(({ changeRequest }) => changeRequest.mergeRevision ?? [])
    )

    const unreleased = waiting.flatMap(({ changeRequest }) =>
      changeRequest.mergeRevision !== null && released.has(changeRequest.mergeRevision) ? [] : [changeRequest]
    )

    const drained = (yield* Effect.forEach(unreleased, changeRequest =>
      Effect.map(releaseTriggerOfMergeIn(tx, changeRequest), scope => ({ ...scope, changeRequestId: changeRequest.id }))
    )).filter(merge => releasesOn(merge.trigger) === 'drain')

    // One Release holds every Team's merges; the repository's own Team runs it when it merged any of them.
    const from = drained.find(merge => merge.teamId === (repository.teamId ?? undefined)) ?? drained[0]

    if (from === undefined) return undefined

    return drainedEvent(
      repository,
      {
        teamId: from.teamId ?? repository.teamId ?? undefined,
        releaseWhen: from.trigger,
        changeRequestIds: drained.map(merge => merge.changeRequestId)
      },
      now
    )
  })

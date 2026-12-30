import { ReadProjectCapability } from '@kitman/core'
import { currentDate, toDate } from '@kitman/core/time'
import {
  events,
  feedbackBlockers,
  feedbackDrafts,
  kitmanFeedback,
  labels,
  milestones,
  missions,
  missionUpdates,
  pmRuns,
  releases,
  runs,
  taskLabels,
  taskRelations,
  tasks,
  taskThreadEntries
} from '@kitman/db'
import { TeamReader, teamReadByEveryReaderOfRun } from '@kitman/db/team-reader'
import { parkedByPmLabel, TaskId, type TaskDeliveryStatus } from '@kitman/tasks/domain'
import { makeTaskDeliveryRepository, medianLeadTimeOf } from '@kitman/tasks/infrastructure'
import { and, asc, desc, eq, exists, gte, inArray, isNull, notInArray, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import { ApplicationNotFoundError } from '../errors'
import { inTasksDb } from '../gate-standing'
import { missionStatusChangedEvent } from '../mission-events'
import { pmEventKeys } from '../mission-event-names'
import type { Transaction } from '../program-journal'
import { readUntilBeforeMove } from './catch-up'
import { readerOf, visibleMissions } from './missions'
import { closedCategories, isClosedTask } from './park-task'
import { type ProgramLease, type StoreContext, requireGranted } from './shared'
import { deadlineAskedIn, unappliedMoveIn } from './target-date'

export type MissionStanding = {
  readonly at: string
  readonly status: string
  readonly targetDate?: string
  readonly openTasks: number
  readonly parked: readonly { readonly id: string; readonly key: string }[]
  readonly needingPerson?: readonly { readonly id: string; readonly key: string; readonly reason: string }[]
  /** Median milliseconds from pickup to completion; `teams` is read only when the Mission's own Tasks give none. */
  readonly leadTimes: { readonly mission?: number; readonly teams?: number }
  readonly reported?: { readonly updateId: string; readonly health: (typeof missionUpdates.$inferSelect)['health'] }
  /** When the Loop version the Run was moved from last read Events. */
  readonly handledUntil?: string
  /** A PM asked about its present target date. */
  readonly deadlineAsked?: true
  /** The Question answered with a new target date that no PM Run carried out yet. */
  readonly unappliedMove?: string
}

export type MissionWork = {
  readonly tasks: readonly {
    readonly id: string
    readonly key: string
    readonly title: string
    readonly stateCategory: string
    readonly delivery?: TaskDeliveryStatus
    readonly releaseTags: readonly string[]
    readonly parked?: { readonly note?: string }
    /** Not every reader of the calling Run may read its Team, so its key, title, tags and note are left out. */
    readonly withheld?: true
  }[]
  readonly milestones: readonly { readonly id: string; readonly name: string }[]
}

export interface MissionStandingStore {
  /**
   * Checks the lease and `read_mission`, and reads the facts of the Mission's health over all its Tasks, with the latest
   * Update a PM Run drafted for it. A Mission the Run's Delivery Owner may not see is not found.
   */
  readonly missionStanding: (lease: ProgramLease, missionId: string) => Effect.Effect<MissionStanding, Error>
  /**
   * Checks as `missionStanding`, and reads every Task of the Mission with how it was delivered, whoever may see its
   * changes, and its Milestones. A Release of a Team not every reader of the Run may read gives no tag.
   */
  readonly missionWork: (lease: ProgramLease, missionId: string) => Effect.Effect<MissionWork, Error>
}

const missionFor = (tx: Transaction, lease: ProgramLease, missionId: string) =>
  Effect.gen(function* () {
    const run = yield* requireGranted(tx, lease, ReadProjectCapability.literal)
    const reader = yield* readerOf(tx, run)

    const [mission] = reader.member
      ? yield* visibleMissions(tx, run.workspaceId, reader.person, eq(missions.id, missionId))
      : []

    if (mission === undefined) return yield* new ApplicationNotFoundError(`Mission ${missionId} not found`)

    return { run, reader, mission }
  })

// Drizzle leaves a one-table select's columns unqualified, which inside a subquery would name that subquery's own.
const taskColumn = (column: string) => sql`${tasks}.${sql.identifier(column)}`

const tasksOf = (tx: Transaction, runId: string, missionId: string) =>
  tx
    .select({
      id: tasks.id,
      key: tasks.taskKey,
      title: tasks.title,
      teamId: tasks.teamId,
      stateCategory: tasks.stateCategory,
      parked: sql<boolean>`EXISTS (SELECT 1 FROM ${taskLabels} AS carried JOIN ${labels} AS mark ON mark.id = carried.label_id WHERE carried.task_id = ${taskColumn('id')} AND lower(mark.name) = ${parkedByPmLabel.toLowerCase()})`,
      shared: sql<boolean>`${teamReadByEveryReaderOfRun(taskColumn('team_id'), runId)}`
    })
    .from(tasks)
    .where(eq(tasks.missionId, missionId))
    .orderBy(asc(tasks.createdAt), asc(tasks.id))

/** When the Mission first became active: the first Event that says so, else when it was made. */
const activeSince = (tx: Transaction, workspaceId: string, missionId: string) =>
  Effect.gen(function* () {
    const [activated] = yield* tx
      .select({ at: events.occurredAt })
      .from(events)
      .where(
        and(
          eq(events.workspaceId, workspaceId),
          eq(events.dedupeScope, pmEventKeys(missionStatusChangedEvent, missionId, '').scope),
          sql`${events.payloadJson} ->> 'to' = 'active'`
        )
      )
      .orderBy(asc(events.occurredAt))
      .limit(1)

    if (activated !== undefined) return activated.at

    const [created] = yield* tx.select({ at: missions.createdAt }).from(missions).where(eq(missions.id, missionId))

    return created?.at
  })

/** The latest Update, posted or not, that a PM Run or a Child Run of one drafted for the Mission. */
const reportedOf = (tx: Transaction, missionId: string) =>
  Effect.map(
    tx
      .select({ updateId: missionUpdates.id, health: missionUpdates.health })
      .from(missionUpdates)
      .innerJoin(runs, eq(runs.id, missionUpdates.draftedByRunId))
      .innerJoin(pmRuns, or(eq(pmRuns.runId, runs.id), eq(pmRuns.runId, runs.parentRunId)))
      .where(eq(missionUpdates.missionId, missionId))
      .orderBy(desc(sql`coalesce(${missionUpdates.draftedAt}, ${missionUpdates.postedAt})`), desc(missionUpdates.id))
      .limit(1),
    ([latest]) => latest
  )

/** The note a PM Run, or a Child Run of one, last parked each Task with; any agent may mark a comment of its own so. */
const parkedNotes = (tx: Transaction, taskIds: readonly string[]) =>
  Effect.gen(function* () {
    if (taskIds.length === 0) return new Map<string, string>()

    const notes = yield* tx
      .selectDistinctOn([taskThreadEntries.taskId], {
        taskId: taskThreadEntries.taskId,
        note: taskThreadEntries.content
      })
      .from(taskThreadEntries)
      .where(
        and(
          inArray(taskThreadEntries.taskId, [...taskIds]),
          eq(taskThreadEntries.actorType, 'agent'),
          exists(
            tx
              .select({ id: runs.id })
              .from(runs)
              .innerJoin(pmRuns, or(eq(pmRuns.runId, runs.id), eq(pmRuns.runId, runs.parentRunId)))
              .where(sql`'run:' || ${runs.id} = ${taskThreadEntries.actorId}`)
          ),
          sql`${taskThreadEntries.metadataJson} ->> 'parked' = 'true'`
        )
      )
      .orderBy(taskThreadEntries.taskId, desc(taskThreadEntries.createdAt), desc(taskThreadEntries.id))

    return new Map(notes.map(({ taskId, note }) => [taskId, note]))
  })

/** The tags among these Releases' that everyone who may read the Run may read, by Release. */
const sharedTags = (tx: Transaction, runId: string, releaseIds: readonly string[]) =>
  releaseIds.length === 0
    ? Effect.succeed(new Map<string, string>())
    : Effect.map(
        tx
          .select({ id: releases.id, tag: releases.tag })
          .from(releases)
          .where(and(inArray(releases.id, [...releaseIds]), teamReadByEveryReaderOfRun(releases.teamId, runId))),
        rows => new Map(rows.map(({ id, tag }) => [id, tag]))
      )

const blockerTask = alias(tasks, 'blocker_task')

/**
 * Open Tasks in the Mission blocked by an open Kitman-bug blocker whose Feedback could not be delivered, so a person
 * must decide whether to build them again.
 */
const needingPersonOf = (tx: Transaction, runId: string, missionId: string) =>
  Effect.gen(function* () {
    const rows = yield* tx
      .selectDistinctOn([tasks.id], {
        id: tasks.id,
        key: tasks.taskKey,
        shared: sql<boolean>`${teamReadByEveryReaderOfRun(tasks.teamId, runId)}`,
        blockerShared: sql<boolean>`${teamReadByEveryReaderOfRun(blockerTask.teamId, runId)}`,
        forwardError: kitmanFeedback.forwardError
      })
      .from(tasks)
      .innerJoin(taskRelations, and(eq(taskRelations.relatedTaskId, tasks.id), eq(taskRelations.kind, 'blocks')))
      .innerJoin(blockerTask, eq(blockerTask.id, taskRelations.taskId))
      .innerJoin(feedbackBlockers, eq(feedbackBlockers.blockerTaskId, blockerTask.id))
      .leftJoin(feedbackDrafts, eq(feedbackDrafts.id, feedbackBlockers.draftId))
      .innerJoin(
        kitmanFeedback,
        eq(kitmanFeedback.id, sql`coalesce(${feedbackBlockers.feedbackId}, ${feedbackDrafts.sentFeedbackId})`)
      )
      .where(
        and(
          eq(tasks.missionId, missionId),
          notInArray(tasks.stateCategory, [...closedCategories]),
          notInArray(blockerTask.stateCategory, [...closedCategories]),
          isNull(feedbackBlockers.fixedAt),
          eq(kitmanFeedback.forwardState, 'failed')
        )
      )
      .orderBy(tasks.id, asc(feedbackBlockers.createdAt), asc(feedbackBlockers.id))

    return rows.map(({ id, key, shared, blockerShared, forwardError }) => ({
      id,
      key: shared ? key : id,
      reason: blockerShared && forwardError !== null ? forwardError : 'Its Kitman Feedback could not be delivered'
    }))
  })

export const missionStandingStore = ({ db }: StoreContext): MissionStandingStore => ({
  missionStanding: (lease, missionId) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run, mission } = yield* missionFor(tx, lease, missionId)
        const found = yield* tasksOf(tx, run.id, missionId)
        const open = found.filter(task => !isClosedTask(task))
        const needingPerson = yield* needingPersonOf(tx, run.id, missionId)
        const at = yield* currentDate
        const ownLeadTime = yield* medianLeadTimeOf(eq(tasks.missionId, missionId), at).pipe(inTasksDb(tx))
        const since = ownLeadTime === undefined ? yield* activeSince(tx, run.workspaceId, missionId) : undefined

        const teamsLeadTime =
          since === undefined || open.length === 0
            ? undefined
            : yield* medianLeadTimeOf(
                and(inArray(tasks.teamId, [...new Set(open.map(task => task.teamId))]), gte(tasks.completedAt, since)),
                at
              ).pipe(inTasksDb(tx))

        const reported = yield* reportedOf(tx, missionId)
        const readUntil = yield* readUntilBeforeMove(tx, run)
        const { targetDate } = mission
        const deadlineAsked = targetDate !== null && (yield* deadlineAskedIn(tx, missionId, targetDate))
        const unappliedMove = yield* unappliedMoveIn(tx, missionId)

        return {
          at: at.toISOString(),
          status: mission.status,
          ...(mission.targetDate === null ? undefined : { targetDate: mission.targetDate }),
          openTasks: open.length,
          parked: found.flatMap(({ id, key, parked, shared }) => (parked ? [{ id, key: shared ? key : id }] : [])),
          ...(needingPerson.length === 0 ? undefined : { needingPerson }),
          leadTimes: {
            ...(ownLeadTime === undefined ? undefined : { mission: Math.round(ownLeadTime) }),
            ...(teamsLeadTime === undefined ? undefined : { teams: Math.round(teamsLeadTime) })
          },
          ...(reported === undefined ? undefined : { reported }),
          ...(readUntil === undefined ? undefined : { handledUntil: toDate(readUntil).toISOString() }),
          ...(deadlineAsked ? { deadlineAsked } : undefined),
          ...(unappliedMove === undefined ? undefined : { unappliedMove })
        }
      })
    ),
  missionWork: (lease, missionId) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* missionFor(tx, lease, missionId)
        const found = yield* tasksOf(tx, run.id, missionId)

        // Read for every Team: a change its Delivery Owner may not see would else read as unreleased, or as none.
        const deliveries = yield* Effect.flatMap(makeTaskDeliveryRepository, repository =>
          repository.of(found.map(task => TaskId.make(task.id)))
        ).pipe(Effect.provideService(TeamReader, undefined), inTasksDb(tx))

        const releasesOf = (taskId: string) =>
          (deliveries.get(TaskId.make(taskId))?.changeRequests ?? []).flatMap(change => change.release?.id ?? [])

        const tags = yield* sharedTags(
          tx,
          run.id,
          found.flatMap(task => (task.shared ? releasesOf(task.id) : []))
        )

        const notes = yield* parkedNotes(
          tx,
          found.flatMap(task => (task.parked && task.shared ? [task.id] : []))
        )

        return {
          tasks: found.map(({ id, key, title, stateCategory, parked, shared }) => {
            const delivery = deliveries.get(TaskId.make(id))
            const note = notes.get(id)

            return {
              id,
              ...(shared ? { key, title } : { key: id, title: id, withheld: true as const }),
              stateCategory,
              ...(delivery === undefined ? undefined : { delivery: delivery.status }),
              releaseTags: shared ? [...new Set(releasesOf(id).flatMap(releaseId => tags.get(releaseId) ?? []))] : [],
              ...(parked ? { parked: note === undefined ? {} : { note } } : undefined)
            }
          }),
          milestones: yield* tx
            .select({ id: milestones.id, name: milestones.name })
            .from(milestones)
            .where(eq(milestones.missionId, missionId))
            .orderBy(asc(milestones.position))
        }
      })
    )
})

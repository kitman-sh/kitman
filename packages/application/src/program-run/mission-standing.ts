import { ReadProjectCapability } from '@kitman/core'
import { currentDate, toDate } from '@kitman/core/time'
import {
  events,
  labels,
  milestones,
  missions,
  missionUpdates,
  pmRuns,
  runs,
  taskLabels,
  tasks,
  taskThreadEntries
} from '@kitman/db'
import { TeamReader, teamReadByEveryReaderOfRun } from '@kitman/db/team-reader'
import { parkedByPmLabel, TaskId, type TaskDeliveryStatus } from '@kitman/tasks/domain'
import { makeTaskDeliveryRepository, medianLeadTimeOf } from '@kitman/tasks/infrastructure'
import { and, asc, desc, eq, gte, inArray, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationNotFoundError } from '../errors'
import { inTasksDb } from '../gate-standing'
import { missionStatusChangedEvent } from '../mission-events'
import { pmEventKeys } from '../mission-event-names'
import type { Transaction } from '../program-journal'
import { readUntilBeforeMove } from './catch-up'
import { readerOf, visibleMissions } from './missions'
import { isClosedTask } from './park-task'
import { type ProgramLease, type StoreContext, requireGranted } from './shared'

export type MissionStanding = {
  readonly at: string
  readonly status: string
  readonly targetDate?: string
  readonly openTasks: number
  readonly parked: readonly { readonly id: string; readonly key: string }[]
  /** Median milliseconds from pickup to completion; `teams` is read only when the Mission's own Tasks give none. */
  readonly leadTimes: { readonly mission?: number; readonly teams?: number }
  readonly reported?: { readonly updateId: string; readonly health: (typeof missionUpdates.$inferSelect)['health'] }
  /** When the Loop version the Run was moved from last read Events. */
  readonly handledUntil?: string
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
  /** Checks as `missionStanding`, and reads every Task of the Mission with how it was delivered, and its Milestones. */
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

/** The note each Task was last parked with. */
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
          sql`${taskThreadEntries.metadataJson} ->> 'parked' = 'true'`
        )
      )
      .orderBy(taskThreadEntries.taskId, desc(taskThreadEntries.createdAt), desc(taskThreadEntries.id))

    return new Map(notes.map(({ taskId, note }) => [taskId, note]))
  })

export const missionStandingStore = ({ db }: StoreContext): MissionStandingStore => ({
  missionStanding: (lease, missionId) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run, mission } = yield* missionFor(tx, lease, missionId)
        const found = yield* tasksOf(tx, run.id, missionId)
        const open = found.filter(task => !isClosedTask(task))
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

        return {
          at: at.toISOString(),
          status: mission.status,
          ...(mission.targetDate === null ? undefined : { targetDate: mission.targetDate }),
          openTasks: open.length,
          parked: found.flatMap(({ id, key, parked, shared }) => (parked ? [{ id, key: shared ? key : id }] : [])),
          leadTimes: {
            ...(ownLeadTime === undefined ? undefined : { mission: Math.round(ownLeadTime) }),
            ...(teamsLeadTime === undefined ? undefined : { teams: Math.round(teamsLeadTime) })
          },
          ...(reported === undefined ? undefined : { reported }),
          ...(readUntil === undefined ? undefined : { handledUntil: toDate(readUntil).toISOString() })
        }
      })
    ),
  missionWork: (lease, missionId) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run, reader } = yield* missionFor(tx, lease, missionId)
        const found = yield* tasksOf(tx, run.id, missionId)

        const deliveries = yield* Effect.flatMap(makeTaskDeliveryRepository, repository =>
          repository.of(found.map(task => TaskId.make(task.id)))
        ).pipe(Effect.provideService(TeamReader, { person: reader.person }), inTasksDb(tx))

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
              releaseTags: shared
                ? [...new Set((delivery?.changeRequests ?? []).flatMap(change => change.release?.tag ?? []))]
                : [],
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

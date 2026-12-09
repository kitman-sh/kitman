import type { ActorType } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { changeRequests, changeRequestTasks, tasks, teams } from '@kitman/db'
import { announceTaskDelivery } from '@kitman/tasks/infrastructure'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError } from './errors'
import { settleChangeRequestsIn } from './mission-events'
import type { Transaction } from './program-journal'
import { settleTaskReleasesIn } from './task-releases'

/** A link that stands: an unlinked one is only a suppression. */
export const linked = isNull(changeRequestTasks.unlinkedAt)

/** The Tasks each ChangeRequest delivers, in the order they were linked. */
export const linkedTaskIds = (db: Transaction, changeRequestIds: readonly string[]) =>
  Effect.gen(function* () {
    const rows =
      changeRequestIds.length === 0
        ? []
        : yield* db
            .select({ changeRequestId: changeRequestTasks.changeRequestId, taskId: changeRequestTasks.taskId })
            .from(changeRequestTasks)
            .where(and(inArray(changeRequestTasks.changeRequestId, [...changeRequestIds]), linked))
            .orderBy(changeRequestTasks.createdAt, changeRequestTasks.taskId)

    return (changeRequestId: string): readonly string[] =>
      rows.filter(row => row.changeRequestId === changeRequestId).map(row => row.taskId)
  })

/** The Tasks one ChangeRequest delivers. */
export const tasksOf = (db: Transaction, changeRequestId: string) =>
  Effect.map(linkedTaskIds(db, [changeRequestId]), of => of(changeRequestId))

type Link = {
  readonly changeRequestId: string
  /** The ChangeRequest's Team; none when no Team owns its repository. */
  readonly teamId: string | null
  readonly taskId: string
  readonly workspaceId: string
  readonly actor: { readonly type: ActorType; readonly id: string }
}

/**
 * Whether a ChangeRequest and a Task may be linked: within one Team, or across Teams the whole Workspace sees (or no
 * Team, which is the Workspace's). A link
 * writes each side's titles and reviews into the other's, so a private Team's work never links outside it.
 */
const linkable = (db: Transaction, link: Link) =>
  Effect.gen(function* () {
    const [task] = yield* db.select({ teamId: tasks.teamId }).from(tasks).where(eq(tasks.id, link.taskId))

    if (task === undefined) return false

    if (link.teamId === task.teamId) return true

    // A side no Team owns is the whole Workspace's.
    const owners = [link.teamId, task.teamId].filter(teamId => teamId !== null)

    const seen = yield* db
      .select({ id: teams.id, visibility: teams.visibility })
      .from(teams)
      .where(inArray(teams.id, owners))

    return owners.every(teamId => seen.some(team => team.id === teamId && team.visibility === 'workspace'))
  })

/** A merged ChangeRequest's links are part of its Tasks' deliveries. */
const announceLink = (db: Transaction, changeRequestId: string, taskId: string) =>
  Effect.gen(function* () {
    const [changeRequest] = yield* db
      .select({ workspaceId: changeRequests.workspaceId, status: changeRequests.status })
      .from(changeRequests)
      .where(eq(changeRequests.id, changeRequestId))

    if (changeRequest?.status !== 'merged') return

    yield* settleTaskReleasesIn(db, [taskId])
    yield* announceTaskDelivery(db, changeRequest.workspaceId)
    yield* settleChangeRequestsIn(db, changeRequest.workspaceId, [changeRequestId])
  })

/**
 * Links a Task a signal names. A Task unlinked before stays unlinked: its row is the suppression, and a private
 * Team's Task links only its own Team's ChangeRequests. Returns whether it linked one now.
 */
export const linkBySignal = (db: Transaction, link: Link) =>
  Effect.gen(function* () {
    if (!(yield* linkable(db, link))) return false
    const now = yield* currentDate

    const inserted = yield* db
      .insert(changeRequestTasks)
      .values({
        changeRequestId: link.changeRequestId,
        taskId: link.taskId,
        workspaceId: link.workspaceId,
        linkedByActorType: link.actor.type,
        linkedByActorId: link.actor.id,
        createdAt: now,
        updatedAt: now
      })
      .onConflictDoNothing()
      .returning({ taskId: changeRequestTasks.taskId })

    if (inserted.length > 0) yield* announceLink(db, link.changeRequestId, link.taskId)

    return inserted.length > 0
  })

/** Links a Task by hand, lifting its suppression. Returns whether it was not linked before. */
export const linkByHand = (db: Transaction, link: Link) =>
  Effect.gen(function* () {
    if (!(yield* linkable(db, link)))
      return yield* new ApplicationError(
        'private_team_link',
        "A private Team's ChangeRequests and Tasks link only within that Team"
      )

    const now = yield* currentDate

    const [before] = yield* db
      .select({ unlinkedAt: changeRequestTasks.unlinkedAt })
      .from(changeRequestTasks)
      .where(
        and(eq(changeRequestTasks.changeRequestId, link.changeRequestId), eq(changeRequestTasks.taskId, link.taskId))
      )
      .for('update')

    yield* db
      .insert(changeRequestTasks)
      .values({
        changeRequestId: link.changeRequestId,
        taskId: link.taskId,
        workspaceId: link.workspaceId,
        linkedByActorType: link.actor.type,
        linkedByActorId: link.actor.id,
        createdAt: now,
        updatedAt: now
      })
      .onConflictDoUpdate({
        target: [changeRequestTasks.changeRequestId, changeRequestTasks.taskId],
        set: {
          unlinkedAt: null,
          linkedByActorType: link.actor.type,
          linkedByActorId: link.actor.id,
          updatedAt: now
        }
      })

    const linkedNow = before === undefined || before.unlinkedAt !== null

    if (linkedNow) yield* announceLink(db, link.changeRequestId, link.taskId)

    return linkedNow
  })

/** Unlinks a Task, keeping the row so no signal links it again. Returns whether it was linked. */
export const unlink = (db: Transaction, changeRequestId: string, taskId: string) =>
  Effect.gen(function* () {
    const now = yield* currentDate

    const updated = yield* db
      .update(changeRequestTasks)
      .set({ unlinkedAt: now, updatedAt: now })
      .where(
        and(eq(changeRequestTasks.changeRequestId, changeRequestId), eq(changeRequestTasks.taskId, taskId), linked)
      )
      .returning({ taskId: changeRequestTasks.taskId })

    if (updated.length > 0) yield* announceLink(db, changeRequestId, taskId)

    return updated.length > 0
  })

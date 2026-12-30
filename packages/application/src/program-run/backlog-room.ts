import { NoPriority } from '@kitman/core/run-queue'
import { runs, taskHistory, taskRelations, tasks, workflowStates, workUnits } from '@kitman/db'
import { and, eq, inArray, like, notExists, notInArray, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import type { Transaction } from '../program-journal'
import { ableRunners, acceptingReplicasOf, onlineRunnersOf } from '../runner-fit'
import { queuedForSlot } from './shared'

/** A Task as the claim order ranks it, by its Team and stored priority. */
export type RankedTask = { readonly teamId: string; readonly priority: number }

/** The Task events that change its workflow state. */
export const stateChanges = ['TaskStateChanged', 'TaskMovedTeam']

/** The stored priority as a claim orders it: none comes last. */
export const claimedPriority = (priority: number) => (priority === 0 ? NoPriority : priority)

const laterMove = alias(taskHistory, 'later_move')

const blocker = alias(tasks, 'blocker')

/**
 * The open Tasks of the Workspace that want a Runner slot at `now`: a Run of theirs holds one or queues for one, or a Run
 * moved them to a pickup state and theirs has not started. One that waits on a person, a forge or an Event wants none.
 */
const tasksWantingSlots = (tx: Transaction, workspaceId: string, now: Date) => {
  const working = sql`${tasks.id} IN (
    SELECT run.task_id FROM ${workUnits} AS unit JOIN ${runs} AS run ON run.id = unit.run_id
    WHERE unit.workspace_id = ${workspaceId} AND unit.status = 'active' AND run.status = 'running'
      AND (unit.lease_expires_at > ${now.toISOString()}::timestamp OR ${queuedForSlot('unit', 'run', now)})
  )`

  const inPickup = inArray(
    tasks.stateId,
    tx.select({ id: workflowStates.id }).from(workflowStates).where(eq(workflowStates.agentPickup, true))
  )

  const movedByRun = sql`EXISTS (${tx
    .select({ id: taskHistory.id })
    .from(taskHistory)
    .where(
      and(
        eq(taskHistory.taskId, tasks.id),
        inArray(taskHistory.event, stateChanges),
        like(taskHistory.actorId, 'run:%'),
        notExists(
          tx
            .select({ id: laterMove.id })
            .from(laterMove)
            .where(
              and(
                eq(laterMove.taskId, tasks.id),
                inArray(laterMove.event, stateChanges),
                sql`${laterMove.sequence} > ${taskHistory.sequence}`
              )
            )
        )
      )
    )})`

  const blocked = tx
    .select({ id: taskRelations.id })
    .from(taskRelations)
    .innerJoin(blocker, eq(blocker.id, taskRelations.taskId))
    .where(
      and(
        eq(taskRelations.kind, 'blocks'),
        eq(taskRelations.relatedTaskId, tasks.id),
        sql`${blocker.stateCategory} <> 'completed'`
      )
    )

  const everRan = tx.select({ id: runs.id }).from(runs).where(eq(runs.taskId, tasks.id))

  return tx
    .select({ teamId: tasks.teamId, priority: tasks.priority })
    .from(tasks)
    .where(
      and(
        eq(tasks.workspaceId, workspaceId),
        notInArray(tasks.stateCategory, ['completed', 'canceled', 'duplicate']),
        or(working, and(inPickup, movedByRun, notExists(blocked), notExists(everRan)))
      )
    )
}

/**
 * Takes room for a Task on the Runners that serve its Team, and says whether there was any: fewer Tasks that a claim
 * takes no later want one of their io slots than they have. So a more urgent Task always reaches the queue, and less
 * urgent ones wait in the Backlog. Runners with no slot, or none online, still leave room for one Task, whose Run then
 * shows why it waits.
 */
export const backlogRoom = (
  tx: Transaction,
  input: {
    readonly workspaceId: string
    readonly teamIds: readonly string[]
    readonly requestedByUserId: string | null
    readonly now: Date
  }
) =>
  Effect.gen(function* () {
    const { workspaceId, requestedByUserId, now } = input
    const wanting: RankedTask[] = [...(yield* tasksWantingSlots(tx, workspaceId, now))]
    const teamIds = [...new Set([...input.teamIds, ...wanting.map(task => task.teamId)])]
    const online = yield* onlineRunnersOf(tx, { workspaceId, teamIds, now })

    const runnersOf = new Map(
      teamIds.map(teamId => [
        teamId,
        new Set(
          ableRunners(
            online,
            { teamId, requestedByUserId, heldFor: null, heldIn: null },
            { kind: 'orchestration', openNetwork: false }
          ).map(runner => runner.id)
        )
      ])
    )

    const replicasOf = yield* acceptingReplicasOf(
      tx,
      online.map(runner => runner.id),
      now
    )

    const slotsOf = (teamId: string) =>
      [...(runnersOf.get(teamId) ?? [])]
        .flatMap(runnerId => replicasOf.get(runnerId) ?? [])
        .reduce((sum, replica) => sum + (replica.pools.io.slots ?? Number.POSITIVE_INFINITY), 0)

    const shareRunners = (one: string, other: string) =>
      one === other || [...(runnersOf.get(one) ?? [])].some(runnerId => runnersOf.get(other)?.has(runnerId) === true)

    return (task: RankedTask) => {
      const ahead = wanting.filter(
        other =>
          claimedPriority(other.priority) <= claimedPriority(task.priority) && shareRunners(task.teamId, other.teamId)
      )

      if (ahead.length >= Math.max(1, slotsOf(task.teamId))) return false

      wanting.push(task)

      return true
    }
  })

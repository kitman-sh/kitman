import { kitmanActorIds, type RunActorRef } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { waitingOnFrom, waitingOnWords } from '@kitman/core/waiting-on'
import { changeRequests, runs, taskRelations, tasks } from '@kitman/db'
import { openBlockers } from '@kitman/db/task-blockers'
import { buildLoopId } from '@kitman/tasks/domain'
import { and, desc, eq, exists, inArray, isNull, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'
import { programDigest } from './program-run/admission'
import { unsettledStatuses } from './program-run/shared'
import { pauseIn, unpauseIn } from './run-pause'
import { changeRequestOfRun } from './task-closes-builds'

/** Who pauses a Build for its Task's new blocker, so the Task's unblocking lifts only that pause. */
export const blockerHold: RunActorRef = { actorType: 'agent', actorId: kitmanActorIds.taskBlockers }

/** A Task some Task blocks. */
export type Dependant = { readonly taskId: string; readonly taskKey: string; readonly teamId: string }

const madeChangeRequest = (tx: Transaction) =>
  exists(tx.select({ id: changeRequests.id }).from(changeRequests).where(changeRequestOfRun))

/**
 * The unsettled top-level Builds of these Tasks, locked newest first as stopping a closed Task's Builds locks them. The
 * lock re-reads a row another transaction changed, so callers filter on what they change after it.
 */
const lockedBuildsOf = (tx: Transaction, taskIds: readonly string[]) =>
  tx
    .select({ run: runs, madeChangeRequest: sql<boolean>`${madeChangeRequest(tx)}` })
    .from(runs)
    .where(
      and(
        inArray(runs.taskId, [...taskIds]),
        eq(runs.loopId, buildLoopId),
        isNull(runs.parentRunId),
        inArray(runs.status, unsettledStatuses)
      )
    )
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .for('no key update', { of: runs })

/**
 * The blockers a person overrode to start the Build, as its trigger recorded them: by key, or by id where the person
 * could not read the blocker. They do not hold that Build.
 */
export const blockersOverridden = (build: typeof runs.$inferSelect): ReadonlySet<string> => {
  const overridden = build.triggerJson.metadata?.['blockersOverridden']
  const blockers = RuntimeType.isJsonObject(overridden) ? overridden['blockers'] : undefined

  return new Set(Array.isArray(blockers) ? blockers.filter(RuntimeType.isString) : [])
}

/** Whether an open blocker of the Build's Task holds it, past those it was started over. */
const holds = (build: typeof runs.$inferSelect, blocker: { readonly id: string; readonly key: string }) => {
  const overridden = blockersOverridden(build)

  return !overridden.has(blocker.id) && !overridden.has(blocker.key)
}

/** Why the Build paused, naming only the blockers that hold it and every reader of the Build may see. */
const pausedReason = (tx: Transaction, dependant: Dependant, build: typeof runs.$inferSelect) =>
  Effect.map(
    openBlockers(tx, [dependant.taskId], { team: build.teamId ?? dependant.teamId }),
    open =>
      `Paused because ${dependant.taskKey} is waiting on ${waitingOnWords(waitingOnFrom(open.filter(blocker => holds(build, blocker))))}. It resumes once those are done; resume it sooner to go on regardless.`
  )

/**
 * Pauses each Task's top-level Builds that have opened no ChangeRequest yet, while `blockerId` still blocks it: work
 * built before what it needs would build on the wrong base. One with a ChangeRequest goes on, for its reviewers to judge.
 * Every Build is locked before any is paused, as the Row lock order needs.
 */
export const pauseBlockedBuildsIn = (tx: Transaction, dependants: readonly Dependant[], blockerId: string) =>
  Effect.gen(function* () {
    if (dependants.length === 0) return

    const going = (yield* lockedBuildsOf(
      tx,
      dependants.map(dependant => dependant.taskId)
    )).filter(
      ({ run, madeChangeRequest }) => !madeChangeRequest && run.pausedAt === null && programDigest(run) !== null
    )

    if (going.length === 0) return

    // After the lock, so a release that ran meanwhile is seen.
    const open = (yield* openBlockers(
      tx,
      dependants.map(dependant => dependant.taskId)
    )).filter(blocker => blocker.id === blockerId)

    const dependantOf = new Map(dependants.map(dependant => [dependant.taskId, dependant]))

    yield* Effect.forEach(
      going,
      ({ run }) => {
        const dependant = run.taskId === null ? undefined : dependantOf.get(run.taskId)
        const held = open.some(blocker => blocker.dependantId === run.taskId && holds(run, blocker))

        if (dependant === undefined || !held) return Effect.void

        return Effect.flatMap(pausedReason(tx, dependant, run), reason => pauseIn(tx, run.id, blockerHold, reason))
      },
      { discard: true }
    )
  })

/** Resumes the Builds a blocker paused on each of these Tasks that no open blocker holds now. */
export const resumeUnblockedBuildsIn = (tx: Transaction, taskIds: readonly string[]) =>
  Effect.gen(function* () {
    if (taskIds.length === 0) return

    const paused = (yield* lockedBuildsOf(tx, taskIds)).filter(
      ({ run }) => run.pausedAt !== null && run.pausedByJson?.actorId === blockerHold.actorId
    )

    if (paused.length === 0) return

    // After the lock, so a pause that committed meanwhile is resumed, and a blocker added meanwhile keeps it.
    const open = yield* openBlockers(tx, taskIds)

    yield* Effect.forEach(
      paused.filter(
        ({ run }) =>
          run.taskId !== null && !open.some(blocker => blocker.dependantId === run.taskId && holds(run, blocker))
      ),
      ({ run }) => unpauseIn(tx, run, blockerHold, 'Its Task is no longer blocked'),
      { discard: true }
    )
  })

/** The Tasks `blocker` blocks. */
export const blockedByIn = (tx: Transaction, blocker: string) =>
  tx
    .select({ taskId: tasks.id, taskKey: tasks.taskKey, teamId: tasks.teamId })
    .from(taskRelations)
    .innerJoin(tasks, eq(tasks.id, taskRelations.relatedTaskId))
    .where(and(eq(taskRelations.taskId, blocker), eq(taskRelations.kind, 'blocks')))

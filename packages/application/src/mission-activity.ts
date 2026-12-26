import { safeFailureSummary } from '@kitman/core'
import { missionUpdates, runs, taskHistory, tasks, workflowStates } from '@kitman/db'
import { teamReadByEveryReaderOfRun } from '@kitman/db/team-reader'
import { and, asc, desc, eq, gt, isNotNull, ne, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { actsForOf, readableOf, readableMissionFor, transcriptOf, type Readable } from './cited-proposals'
import type { Transaction } from './program-journal'

const runLimit = 50

const changeLimit = 200

/** `TaskPrioritySet` reads "Priority set". */
const changeWords = (event: string) => {
  const words = event.replace(/^Task/u, '').replace(/([a-z])([A-Z])/gu, '$1 $2')

  return `${words.slice(0, 1)}${words.slice(1).toLowerCase()}`
}

/**
 * A Project's Runs and Task changes since its latest posted Update, other than `run` itself, as the person `run` acts
 * for: a Run's Transcript entries only where `readableAs` admits its repositories.
 */
export const missionActivityForRun = (
  db: Transaction,
  input: {
    readonly run: Pick<typeof runs.$inferSelect, 'id' | 'workspaceId' | 'triggerJson'>
    readonly projectId: string
    readonly readableAs: (userId: string, workspaceId: string) => Readable
    /** Only what every reader of `run` may read, as a PM's Update may post with no person reviewing it. */
    readonly sharedOnly?: boolean
  }
) =>
  Effect.gen(function* () {
    const actsFor = yield* actsForOf(input.run)
    const workspaceId = input.run.workspaceId

    const project = yield* readableMissionFor(db, workspaceId, input.projectId, actsFor)

    const [latest] = yield* db
      .select({ health: missionUpdates.health, postedAt: missionUpdates.postedAt })
      .from(missionUpdates)
      .where(and(eq(missionUpdates.missionId, project.id), isNotNull(missionUpdates.postedAt)))
      .orderBy(desc(missionUpdates.postedAt), desc(missionUpdates.id))
      .limit(1)

    const since = latest?.postedAt ?? undefined

    const shared = (teamId: typeof tasks.teamId | typeof runs.teamId) =>
      input.sharedOnly === true ? teamReadByEveryReaderOfRun(teamId, input.run.id) : undefined

    // ponytail: the newest 50 Runs and 200 Task changes; page through them if a Project moves faster than that.
    const found = yield* db
      .select({
        id: runs.id,
        loopId: runs.loopId,
        status: runs.status,
        teamId: runs.teamId,
        summary: runs.failureSummary,
        taskKey: tasks.taskKey,
        taskTitle: tasks.title
      })
      .from(runs)
      .innerJoin(tasks, eq(tasks.id, runs.taskId))
      .where(
        and(
          eq(runs.workspaceId, workspaceId),
          eq(tasks.missionId, project.id),
          ne(runs.id, input.run.id),
          shared(tasks.teamId),
          shared(runs.teamId),
          since === undefined ? undefined : gt(runs.updatedAt, since)
        )
      )
      .orderBy(desc(runs.updatedAt))
      .limit(runLimit)

    const admitted = yield* readableOf(
      found.map(run => run.teamId),
      input.readableAs(actsFor, workspaceId)
    )

    const read = yield* Effect.forEach(found.toReversed(), run =>
      Effect.map(admitted.has(run.teamId) ? transcriptOf(db, run.id) : Effect.succeed([]), entries => ({
        runId: run.id,
        loopId: run.loopId,
        status: run.status,
        taskKey: run.taskKey,
        taskTitle: run.taskTitle,
        ...(run.summary === null ? undefined : { summary: safeFailureSummary(run.summary) }),
        entries
      }))
    )

    const changes = yield* db
      .select({
        event: taskHistory.event,
        occurredAt: taskHistory.occurredAt,
        taskKey: tasks.taskKey,
        title: tasks.title,
        stateName: sql<string | null>`(
          SELECT ${workflowStates.name} FROM ${workflowStates}
          WHERE ${workflowStates.id} = ${taskHistory.payloadJson} ->> 'toStateId' AND ${workflowStates.teamId} = ${tasks.teamId}
        )`
      })
      .from(taskHistory)
      .innerJoin(tasks, eq(tasks.id, taskHistory.taskId))
      .where(
        and(
          eq(tasks.workspaceId, workspaceId),
          eq(tasks.missionId, project.id),
          shared(tasks.teamId),
          since === undefined ? undefined : gt(taskHistory.occurredAt, since)
        )
      )
      .orderBy(asc(taskHistory.occurredAt), asc(taskHistory.sequence))
      .limit(changeLimit)

    return {
      mission: project,
      ...(latest === undefined ? undefined : { health: latest.health }),
      ...(since === undefined ? undefined : { since: since.toISOString() }),
      runs: read,
      taskChanges: changes.map(change => ({
        taskKey: change.taskKey,
        title: change.title,
        change: change.stateName === null ? changeWords(change.event) : `Moved to ${change.stateName}`,
        at: change.occurredAt.toISOString()
      }))
    }
  })

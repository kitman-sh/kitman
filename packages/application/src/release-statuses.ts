import { createId, projectRepositoryStatus, type RepositoryReleaseStatus } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { changeRequests, changeRequestTasks, missions, repoBindings, tasks } from '@kitman/db'
import { readableMission, TeamReader } from '@kitman/db/team-reader'
import { and, asc, eq, isNull, notInArray, or, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { linked } from './change-request-tasks'
import type { Transaction } from './program-journal'
import { waitingChanges, type ReleaseReader } from './release-records'
import { releaseNowDue, releaseNowTeams } from './release-trigger'

const readConcurrency = 4

const readable = (reader: ReleaseReader, column: typeof repoBindings.teamId | typeof tasks.teamId) =>
  reader.hiddenTeamIds.size === 0 ? undefined : or(isNull(column), notInArray(column, [...reader.hiddenTeamIds]))

/** The Missions the reader may see whose Tasks, of Teams they may see, the `waiting` ChangeRequests deliver, by name. */
const missionsWaiting = (db: Transaction, reader: ReleaseReader, waiting: SQL | undefined) =>
  Effect.gen(function* () {
    return yield* db
      .selectDistinct({ id: missions.id, name: missions.name })
      .from(changeRequests)
      .innerJoin(changeRequestTasks, and(eq(changeRequestTasks.changeRequestId, changeRequests.id), linked))
      .innerJoin(tasks, eq(tasks.id, changeRequestTasks.taskId))
      .innerJoin(missions, eq(missions.id, tasks.missionId))
      .where(
        and(
          waiting,
          eq(missions.workspaceId, reader.workspaceId),
          notInArray(tasks.stateCategory, ['canceled', 'duplicate']),
          readable(reader, tasks.teamId),
          readableMission(missions.id, yield* TeamReader)
        )
      )
      .orderBy(asc(missions.name), asc(missions.id))
  })

/** Whether Release now would ship work of the Mission from the repository, for a reader who may see all it names. */
const releasable = (db: Transaction, reader: ReleaseReader, repoBindingId: string, missionId: string) =>
  Effect.gen(function* () {
    const [due] = yield* releaseNowDue(db, {
      workspaceId: reader.workspaceId,
      projectId: missionId,
      repoBindingIds: [repoBindingId],
      at: yield* currentDate,
      key: createId()
    })

    return (
      due?.teamId !== undefined &&
      due.tasks.length > 0 &&
      [due.teamId, ...due.tasks.map(task => due.taskTeams.get(task.id))].every(
        id => id === undefined || !reader.hiddenTeamIds.has(id)
      )
    )
  })

/** Those of `waiting` that Release now would ship work of from the repository, for a reader who may see it. */
const releasableMissions = <Mission extends { readonly id: string }>(
  db: Transaction,
  reader: ReleaseReader,
  repoBindingId: string,
  waiting: readonly Mission[]
) =>
  Effect.gen(function* () {
    const releaseTeams = yield* releaseNowTeams(
      db,
      { workspaceId: reader.workspaceId, repoBindingId },
      waiting.map(mission => mission.id)
    )

    return yield* Effect.filter(waiting, ({ id }) => {
      if (!releaseTeams.has(id)) return Effect.succeed(false)
      const teamId = releaseTeams.get(id)

      // A Release names only Tasks that every reader of its Team may see.
      return teamId === undefined
        ? releasable(db, reader, repoBindingId, id)
        : Effect.succeed(!reader.hiddenTeamIds.has(teamId))
    })
  })

/**
 * Every repository the reader may see, by name, with its latest Release, what merged since, the Missions whose work
 * that is, and its projected status, which offers Release now for those Missions to a reader who `mayRelease`.
 */
export const listReleaseStatuses = (
  db: Transaction,
  reader: ReleaseReader,
  { mayRelease }: { readonly mayRelease: boolean }
) =>
  Effect.gen(function* () {
    const bindings = yield* db
      .select({
        id: repoBindings.id,
        workspaceId: repoBindings.workspaceId,
        owner: repoBindings.owner,
        name: repoBindings.name,
        defaultTargetBranch: repoBindings.defaultTargetBranch,
        status: repoBindings.status
      })
      .from(repoBindings)
      .where(and(eq(repoBindings.workspaceId, reader.workspaceId), readable(reader, repoBindings.teamId)))
      .orderBy(asc(repoBindings.owner), asc(repoBindings.name), asc(repoBindings.id))

    const standings = yield* Effect.forEach(
      bindings,
      binding =>
        Effect.gen(function* () {
          const changes = yield* waitingChanges(db, reader, binding)

          const waiting = changes.count === 0 ? [] : yield* missionsWaiting(db, reader, changes.waiting)

          return {
            binding,
            changes,
            missions: waiting,
            releasable:
              mayRelease && binding.status === 'active'
                ? yield* releasableMissions(db, reader, binding.id, waiting)
                : []
          }
        }),
      { concurrency: readConcurrency }
    )

    return {
      items: standings.map(({ binding, changes, missions: waiting, releasable: offered }): RepositoryReleaseStatus => {
        const { latest, latestHidden, count } = changes

        return {
          repoBindingId: binding.id,
          repository: `${binding.owner}/${binding.name}`,
          ...(latest === undefined || latestHidden
            ? undefined
            : {
                latestRelease: {
                  id: latest.id,
                  tag: latest.tag,
                  version: latest.version,
                  publishedAt: latest.publishedAt.toISOString()
                }
              }),
          latestReleaseHidden: latestHidden,
          changeRequests: changes.changeRequests,
          truncated: count > changes.changeRequests.length,
          missions: waiting,
          projectedStatus: projectRepositoryStatus({
            repoBindingId: binding.id,
            latestRelease:
              latest === undefined
                ? undefined
                : { createdAt: latest.createdAt.toISOString(), publishedAt: latest.publishedAt.toISOString() },
            changesWaiting: count,
            firstWaitingAt: changes.firstWaitingAt?.toISOString(),
            releasable: offered
          })
        }
      })
    }
  })

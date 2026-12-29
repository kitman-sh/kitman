import { createId } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { changeRequests, changeRequestTasks, missions, releaseCommits, releases, taskReleases, tasks } from '@kitman/db'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'
import { taskReleaseChangedIn } from './catalog-measures'

type MakingRelease = Pick<typeof releases.$inferSelect, 'id' | 'runId' | 'tag' | 'publishedAt'>

const newer = (left: MakingRelease, right: MakingRelease) =>
  left.publishedAt.getTime() !== right.publishedAt.getTime() ? left.publishedAt > right.publishedAt : left.id > right.id

/**
 * The full Release that made each of `taskIds` released, the newest of its changes' first full Releases, for those every
 * merged, unreverted ChangeRequest of which a full Release of its repository contains.
 */
const makingReleases = (tx: Transaction, taskIds: readonly string[]) =>
  Effect.gen(function* () {
    const changes = yield* tx
      .select({
        taskId: changeRequestTasks.taskId,
        repoBindingId: changeRequests.repoBindingId,
        mergeRevision: changeRequests.mergeRevision
      })
      .from(changeRequestTasks)
      .innerJoin(changeRequests, eq(changeRequests.id, changeRequestTasks.changeRequestId))
      .where(
        and(
          inArray(changeRequestTasks.taskId, [...taskIds]),
          isNull(changeRequestTasks.unlinkedAt),
          eq(changeRequests.status, 'merged'),
          isNull(changeRequests.revertedAt)
        )
      )

    const revisions = [
      ...new Set(changes.flatMap(change => (change.mergeRevision === null ? [] : [change.mergeRevision])))
    ]

    const containing =
      revisions.length === 0
        ? []
        : yield* tx
            .select({
              revision: releaseCommits.revision,
              repoBindingId: releases.repoBindingId,
              id: releases.id,
              runId: releases.runId,
              tag: releases.tag,
              publishedAt: releases.publishedAt
            })
            .from(releaseCommits)
            .innerJoin(releases, eq(releases.id, releaseCommits.releaseId))
            .where(and(inArray(releaseCommits.revision, revisions), eq(releases.prerelease, false)))

    const firstFullRelease = (change: (typeof changes)[number]) =>
      containing
        .filter(release => release.revision === change.mergeRevision && release.repoBindingId === change.repoBindingId)
        .reduce<MakingRelease | undefined>(
          (first, release) => (first === undefined || newer(first, release) ? release : first),
          undefined
        )

    const making = new Map<string, MakingRelease | undefined>()

    for (const change of changes) {
      if (making.has(change.taskId) && making.get(change.taskId) === undefined) continue
      const first = firstFullRelease(change)
      const known = making.get(change.taskId)

      making.set(change.taskId, first === undefined || known === undefined || newer(first, known) ? first : known)
    }

    return new Map(
      [...making].flatMap(([taskId, release]) => (release === undefined ? [] : [[taskId, release] as const]))
    )
  })

/** When the forge says the Release each of these records names was published, by Release id. */
const publishedTimes = (tx: Transaction, rows: readonly { readonly releaseId: string | null }[]) =>
  Effect.gen(function* () {
    const ids = rows.flatMap(row => (row.releaseId === null ? [] : [row.releaseId]))

    if (ids.length === 0) return new Map<string, Date>()

    const found = yield* tx
      .select({ id: releases.id, publishedAt: releases.publishedAt })
      .from(releases)
      .where(inArray(releases.id, ids))

    return new Map(found.map(release => [release.id, release.publishedAt]))
  })

/**
 * Brings the release records of `taskIds` in line with their delivery status: a Task that left `released` has its
 * record marked, and one that became `released` gets a record of the full Release that made it so, in the Mission and
 * Vision it is in now.
 */
export const settleTaskReleasesIn = (tx: Transaction, taskIds: readonly string[]) =>
  Effect.gen(function* () {
    const settling = [...new Set(taskIds)]

    if (settling.length === 0) return
    const now = yield* currentDate
    const making = yield* makingReleases(tx, settling)

    const open = yield* tx
      .select()
      .from(taskReleases)
      .where(and(inArray(taskReleases.taskId, settling), isNull(taskReleases.revertedAt)))
      .for('update')

    const left = open.filter(row => !making.has(row.taskId)).map(row => row.id)

    if (left.length > 0) {
      yield* tx.update(taskReleases).set({ revertedAt: now }).where(inArray(taskReleases.id, left))
      yield* taskReleaseChangedIn(
        tx,
        open
          .filter(row => left.includes(row.id))
          .map(row => ({
            id: row.id,
            taskId: row.taskId,
            missionId: row.missionId,
            change: `reverted-${now.getTime()}`
          })),
        now
      )
    }

    // The forge's clock can run ahead of Kitman's, and a value counts only what was released by its own time.
    const releasedAtOf = (release: MakingRelease) => (release.publishedAt > now ? now : release.publishedAt)
    const publishedAtOf = yield* publishedTimes(tx, open)

    // A Release read later can show an earlier one made the Task released.
    for (const row of open) {
      const release = making.get(row.taskId)

      const recorded = {
        id: row.releaseId ?? '',
        runId: row.releaseRunId,
        tag: row.releaseTag,
        publishedAt: publishedAtOf.get(row.releaseId ?? '') ?? row.releasedAt
      }

      if (release !== undefined && release.id !== row.releaseId && newer(recorded, release)) {
        yield* tx
          .update(taskReleases)
          .set({
            releaseId: release.id,
            releaseRunId: release.runId,
            releaseTag: release.tag,
            releasedAt: releasedAtOf(release)
          })
          .where(eq(taskReleases.id, row.id))
        yield* taskReleaseChangedIn(
          tx,
          [
            {
              id: row.id,
              taskId: row.taskId,
              missionId: row.missionId,
              change: `released-${release.publishedAt.getTime()}`
            }
          ],
          now
        )
      }
    }

    const becoming = [...making.keys()].filter(taskId => !open.some(row => row.taskId === taskId))

    if (becoming.length === 0) return

    const placed = yield* tx
      .select({
        taskId: tasks.id,
        workspaceId: tasks.workspaceId,
        missionId: tasks.missionId,
        visionId: missions.visionId
      })
      .from(tasks)
      .leftJoin(missions, eq(missions.id, tasks.missionId))
      .where(inArray(tasks.id, becoming))

    if (placed.length === 0) return

    const written = yield* tx
      .insert(taskReleases)
      .values(
        placed.flatMap(task => {
          const release = making.get(task.taskId)

          return release === undefined
            ? []
            : [
                {
                  id: `task-release-${createId()}`,
                  workspaceId: task.workspaceId,
                  taskId: task.taskId,
                  missionId: task.missionId,
                  visionId: task.visionId,
                  releaseId: release.id,
                  releaseRunId: release.runId,
                  releaseTag: release.tag,
                  releasedAt: releasedAtOf(release),
                  createdAt: now
                }
              ]
        })
      )
      .onConflictDoNothing()
      .returning({ id: taskReleases.id, taskId: taskReleases.taskId, missionId: taskReleases.missionId })

    yield* taskReleaseChangedIn(
      tx,
      written.map(row => ({ ...row, change: 'written' })),
      now
    )
  })

/** The Tasks linked to a ChangeRequest `releaseId` contains. */
export const tasksInRelease = (tx: Transaction, releaseId: string) =>
  Effect.map(
    tx
      .selectDistinct({ taskId: changeRequestTasks.taskId })
      .from(releaseCommits)
      .innerJoin(releases, eq(releases.id, releaseCommits.releaseId))
      .innerJoin(
        changeRequests,
        and(
          eq(changeRequests.mergeRevision, releaseCommits.revision),
          eq(changeRequests.repoBindingId, releases.repoBindingId)
        )
      )
      .innerJoin(changeRequestTasks, eq(changeRequestTasks.changeRequestId, changeRequests.id))
      .where(eq(releaseCommits.releaseId, releaseId)),
    rows => rows.map(row => row.taskId)
  )

/** Settles the release records of the Tasks linked to `changeRequestId`, or once linked. */
export const settleChangeRequestTaskReleasesIn = (tx: Transaction, changeRequestId: string) =>
  Effect.flatMap(
    tx
      .select({ taskId: changeRequestTasks.taskId })
      .from(changeRequestTasks)
      .where(eq(changeRequestTasks.changeRequestId, changeRequestId)),
    rows =>
      settleTaskReleasesIn(
        tx,
        rows.map(row => row.taskId)
      )
  )

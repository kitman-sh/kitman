import { orderedDeployTargets, releaseSucceededStatuses, releaseUnreleasedStatuses } from '@kitman/core'
import { changeRequests, changeRequestTasks, releaseCommits, releases, repoBindings } from '@kitman/db'
import { readableTeam, TeamReader } from '@kitman/db/team-reader'
import { and, asc, desc, eq, gt, inArray, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { TaskDeliveryRepository } from '../application'
import {
  changeDeliveryStatus,
  taskDeliveryStatus,
  TaskId,
  type ChangeDelivery,
  type DeliveredRelease,
  type FailedReleaseRun,
  type TaskDelivery
} from '../domain'
import { TasksDb } from './db'
import {
  latestFullReleases,
  latestReleaseRunsByRepository,
  mergedChange,
  releaseLines,
  repositoriesWithReleases,
  runningDeployTargets,
  unrecordedVersions
} from './task-delivery-sql'

const okReleaseOutcomes = new Set([...releaseSucceededStatuses, ...releaseUnreleasedStatuses])

const isFailedReleaseRun = (status: string, outcome: string | null) =>
  status !== 'completed' || outcome === null || !okReleaseOutcomes.has(outcome)

const changeColumns = {
  id: changeRequests.id,
  number: changeRequests.externalId,
  title: changeRequests.title,
  url: changeRequests.url,
  repoBindingId: changeRequests.repoBindingId,
  teamId: changeRequests.teamId,
  branch: changeRequests.targetBranch,
  mergeRevision: changeRequests.mergeRevision,
  mergedAfter: changeRequests.mergedAfter,
  revertedAt: changeRequests.revertedAt,
  revertedByRevision: changeRequests.revertedByRevision
}

const releaseColumns = {
  id: releases.id,
  tag: releases.tag,
  version: releases.version,
  url: releases.url,
  prerelease: releases.prerelease,
  repoBindingId: releases.repoBindingId,
  publishedAt: releases.publishedAt
}

type ReleaseRow = Pick<typeof releases.$inferSelect, keyof typeof releaseColumns>

const deliveredRelease = (row: ReleaseRow): DeliveredRelease => ({
  id: row.id,
  tag: row.tag,
  version: row.version,
  ...(row.url === null ? undefined : { url: row.url })
})

const pairKey = (id: string, ref: string) => `${id}:${ref}`

type RunningRow = Effect.Success<ReturnType<typeof runningDeployTargets>>[number]

const inRepositoryOrder = (running: readonly RunningRow[]) =>
  orderedDeployTargets(
    running[0]?.order ?? [],
    running.map(row => row.target)
  ).flatMap(target => running.filter(row => row.target === target))

type LineRow = Effect.Success<ReturnType<typeof releaseLines>>[number]

/** A Release's line: itself and those it comes after, as each starts after the next, and the tag the last starts after. */
type Line = { readonly within: ReadonlySet<string>; readonly after: string | null }

const linesAmong = (rows: readonly LineRow[]) => {
  const byId = new Map(rows.map(row => [row.id, row]))
  const byTag = new Map(rows.map(row => [pairKey(row.repoBindingId, row.tag), row]))
  const lines = new Map<string, Line>()

  const releaseOf = (repoBindingId: string, tag: string) => byTag.get(pairKey(repoBindingId, tag))

  const lineOf = (releaseId: string): Line => {
    const known = lines.get(releaseId)

    if (known !== undefined) return known
    const within = new Set<string>()
    let row = byId.get(releaseId)
    let after: string | null = null

    while (row !== undefined && !within.has(row.id)) {
      within.add(row.id)
      after = row.previousTag
      row = after === null ? undefined : releaseOf(row.repoBindingId, after)
    }

    const line = { within, after }

    lines.set(releaseId, line)

    return line
  }

  return { lineOf, releaseOf }
}

/** Task deliveries over the database in context, as `TaskDeliveryRepository` reads them. */
export const makeTaskDeliveryRepository = Effect.gen(function* () {
  const db = yield* TasksDb

  return TaskDeliveryRepository.of({
    of: taskIds =>
      Effect.gen(function* () {
        if (taskIds.length === 0) return new Map()
        const reader = yield* TeamReader

        const merged = yield* db
          .select({
            taskId: changeRequestTasks.taskId,
            ...changeColumns,
            owner: repoBindings.owner,
            name: repoBindings.name
          })
          .from(changeRequestTasks)
          .innerJoin(changeRequests, eq(changeRequests.id, changeRequestTasks.changeRequestId))
          .innerJoin(repoBindings, eq(repoBindings.id, changeRequests.repoBindingId))
          .where(and(inArray(changeRequestTasks.taskId, [...taskIds]), mergedChange(reader)))
          .orderBy(
            asc(repoBindings.owner),
            asc(repoBindings.name),
            asc(changeRequests.createdAt),
            asc(changeRequests.id)
          )

        if (merged.length === 0) return new Map()
        const repositories = [...new Set(merged.map(row => row.repoBindingId))]
        const revisions = [...new Set(merged.flatMap(row => row.mergeRevision ?? []))]

        const [containing, latest, unrecorded, lines, running, reposWithReleasesRows, latestReleaseRuns] =
          yield* Effect.all(
            [
              revisions.length === 0
                ? Effect.succeed([])
                : db
                    .select({ revision: releaseCommits.revision, ...releaseColumns })
                    .from(releaseCommits)
                    .innerJoin(releases, eq(releases.id, releaseCommits.releaseId))
                    .where(
                      and(
                        inArray(releaseCommits.revision, revisions),
                        inArray(releases.repoBindingId, repositories),
                        readableTeam(releases.teamId, reader)
                      )
                    )
                    .orderBy(asc(releases.publishedAt), asc(releases.id)),
              latestFullReleases(db, reader, inArray(releases.repoBindingId, repositories)),
              unrecordedVersions(db, reader, inArray(releases.repoBindingId, repositories)),
              releaseLines(db, reader, repositories),
              runningDeployTargets(db, reader, repositories),
              repositoriesWithReleases(db, reader, repositories),
              latestReleaseRunsByRepository(db, reader, repositories)
            ],
            { concurrency: 'unbounded' }
          )

        const reposWithReleases = new Set(reposWithReleasesRows.map(row => row.repoBindingId))
        const reposWithReleaseRuns = new Set<string>()

        const candidateFailedRuns: {
          readonly runId: string
          readonly repoBindingId: string
          readonly status: string
          readonly outcome: string | null
          readonly outputTag: string | null
          readonly failedAt: Date
        }[] = []

        for (const run of latestReleaseRuns) {
          if (run.repoBindingId === null) continue

          reposWithReleaseRuns.add(run.repoBindingId)

          if (isFailedReleaseRun(run.status, run.outcome))
            candidateFailedRuns.push({
              runId: run.runId,
              repoBindingId: run.repoBindingId,
              status: run.status,
              outcome: run.outcome,
              outputTag: run.outputTag,
              failedAt: run.completedAt ?? run.createdAt
            })
        }

        const missingTagRunIds = candidateFailedRuns.flatMap(run => (run.outputTag === null ? [run.runId] : []))

        const [supersededRows, publishedTagRows] =
          candidateFailedRuns.length === 0
            ? [[], []]
            : yield* Effect.all(
                [
                  db
                    .selectDistinct({ repoBindingId: releases.repoBindingId })
                    .from(releases)
                    .where(
                      and(
                        inArray(
                          releases.repoBindingId,
                          candidateFailedRuns.map(run => run.repoBindingId)
                        ),
                        eq(releases.prerelease, false),
                        readableTeam(releases.teamId, reader),
                        or(
                          ...candidateFailedRuns.map(run =>
                            and(
                              eq(releases.repoBindingId, run.repoBindingId),
                              sql`${releases.runId} IS DISTINCT FROM ${run.runId}`,
                              gt(releases.publishedAt, run.failedAt)
                            )
                          )
                        )
                      )
                    ),
                  missingTagRunIds.length === 0
                    ? Effect.succeed([])
                    : db
                        .select({
                          runId: releases.runId,
                          repoBindingId: releases.repoBindingId,
                          tag: releases.tag
                        })
                        .from(releases)
                        .where(and(inArray(releases.runId, missingTagRunIds), readableTeam(releases.teamId, reader)))
                        .orderBy(desc(releases.publishedAt), desc(releases.id))
                ],
                { concurrency: 'unbounded' }
              )

        const supersededRepos = new Set(supersededRows.map(row => row.repoBindingId))
        const failedReleaseByRepo = new Map<string, FailedReleaseRun>()

        for (const run of candidateFailedRuns) {
          if (supersededRepos.has(run.repoBindingId)) continue

          const tag =
            run.outputTag ??
            publishedTagRows.find(row => row.runId === run.runId && row.repoBindingId === run.repoBindingId)?.tag

          failedReleaseByRepo.set(run.repoBindingId, {
            runId: run.runId,
            status: run.status,
            ...(run.outcome === null ? undefined : { outcome: run.outcome }),
            ...(tag === undefined ? undefined : { tag })
          })
        }

        const { lineOf, releaseOf } = linesAmong(lines)

        const targetsOf = new Map(
          repositories.map(id => [id, inRepositoryOrder(running.filter(row => row.repoBindingId === id))] as const)
        )

        const latestOf = new Map(latest.map(row => [row.repoBindingId, row]))
        const releasesByCommit = new Map<string, ReleaseRow[]>()

        for (const row of containing) {
          const key = pairKey(row.repoBindingId, row.revision)
          const found = releasesByCommit.get(key)

          if (found === undefined) releasesByCommit.set(key, [row])
          else found.push(row)
        }

        const changesByTask = new Map<TaskId, ChangeDelivery[]>()

        for (const row of merged) {
          const { mergeRevision, revertedAt } = row

          const listing =
            mergeRevision === null ? [] : (releasesByCommit.get(pairKey(row.repoBindingId, mergeRevision)) ?? [])

          // A revert leaves the merge in history, so the Releases cut after it list a change they do not have.
          const stillHeldAt = (publishedAt: Date) => revertedAt === null || publishedAt <= revertedAt
          const within = listing.filter(release => stillHeldAt(release.publishedAt))
          const prereleases = within.filter(release => release.prerelease).map(deliveredRelease)
          const first = within.find(release => !release.prerelease)
          const full = latestOf.get(row.repoBindingId)

          const sinceMerge = (at: Date | null | undefined) =>
            at !== null && at !== undefined && (row.mergedAfter === null || at >= row.mergedAfter)

          const mayBeUnrecorded = unrecorded.some(
            version =>
              version.repoBindingId === row.repoBindingId &&
              sinceMerge(version.knownAt) &&
              !listing.some(release => lineOf(release.id).after === version.tag)
          )

          const status = changeDeliveryStatus({
            reverted: revertedAt !== null,
            released: first !== undefined,
            unknown: sinceMerge(mergeRevision === null ? full?.latest : full?.unread) || mayBeUnrecorded,
            prereleased: prereleases.length > 0
          })

          const hasReleases = reposWithReleases.has(row.repoBindingId) || reposWithReleaseRuns.has(row.repoBindingId)

          const latestFailedRelease =
            hasReleases && (status === 'merged' || status === 'prerelease')
              ? failedReleaseByRepo.get(row.repoBindingId)
              : undefined

          const change: ChangeDelivery = {
            changeRequestId: row.id,
            number: row.number,
            title: row.title,
            url: row.url,
            repoBindingId: row.repoBindingId,
            ...(row.teamId === null ? undefined : { teamId: row.teamId }),
            repository: `${row.owner}/${row.name}`,
            branch: row.branch,
            ...(mergeRevision === null ? undefined : { mergeRevision }),
            status,
            hasReleases,
            ...(latestFailedRelease === undefined ? undefined : { latestFailedRelease }),
            prereleases,
            ...(first === undefined ? undefined : { release: deliveredRelease(first) }),
            deployTargets: (targetsOf.get(row.repoBindingId) ?? []).flatMap(({ target, tag, since }) => {
              const runs = releaseOf(row.repoBindingId, tag)

              return runs !== undefined &&
                stillHeldAt(runs.publishedAt) &&
                listing.some(release => lineOf(runs.id).within.has(release.id))
                ? [{ target, tag, since: since.toISOString() }]
                : []
            }),
            ...(revertedAt === null ? undefined : { revertedAt: revertedAt.toISOString() }),
            ...(row.revertedByRevision === null ? undefined : { revertedByRevision: row.revertedByRevision })
          }

          const taskId = TaskId.make(row.taskId)
          const changes = changesByTask.get(taskId)

          if (changes === undefined) changesByTask.set(taskId, [change])
          else changes.push(change)
        }

        return new Map(
          [...changesByTask].flatMap(([taskId, changes]): (readonly [TaskId, TaskDelivery])[] => {
            const status = taskDeliveryStatus(changes)

            return status === undefined ? [] : [[taskId, { status, changeRequests: changes }]]
          })
        )
      }).pipe(Effect.orDie)
  })
})

export const TaskDeliveryRepositoryLive = Layer.effect(TaskDeliveryRepository, makeTaskDeliveryRepository)

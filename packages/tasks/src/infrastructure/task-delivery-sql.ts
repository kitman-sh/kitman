import { releaseLoop, releaseSetLoop, RunningDeployStatuses } from '@kitman/core'
import { changeRequests, changeRequestTasks, deploys, releaseCommits, releases, repoBindings, runs } from '@kitman/db'
import { readableRun, readableTeam, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, desc, eq, inArray, isNotNull, isNull, max, notExists, sql, type SQL } from 'drizzle-orm'
import { alias, type AnyPgColumn } from 'drizzle-orm/pg-core'
import { taskDeliveryRank, type TaskDeliveryStatus } from '../domain'
import type { TasksDb } from './db'

type Reader = TeamReaderValue | undefined

/** The merged ChangeRequests the reader may see, joined to the Tasks they are linked to. */
export const mergedChange = (reader: Reader) =>
  and(
    isNull(changeRequestTasks.unlinkedAt),
    eq(changeRequests.status, 'merged'),
    readableTeam(changeRequests.teamId, reader)
  )

/** The full versions the reader may see. */
const fullRelease = (reader: Reader) => and(eq(releases.prerelease, false), readableTeam(releases.teamId, reader))

/** Each repository's latest full version, and the latest whose contents Kitman has not read, or cannot. */
export const latestFullReleases = (db: TasksDb['Service'], reader: Reader, where: SQL | undefined) =>
  db
    .select({
      repoBindingId: releases.repoBindingId,
      latest: max(releases.publishedAt).as('latest'),
      unread: sql<Date | null>`max(${releases.publishedAt}) FILTER (WHERE ${releases.state} <> 'read')`
        .mapWith(releases.publishedAt)
        .as('unread')
    })
    .from(releases)
    .where(and(where, fullRelease(reader)))
    .groupBy(releases.repoBindingId)

const recorded = alias(releases, 'recorded')

const following = alias(releases, 'following')

/** A Release the reader may see that starts after a full version Kitman never recorded. */
const startsAfterUnrecorded = (db: TasksDb['Service'], reader: Reader) =>
  and(
    isNotNull(releases.previousTag),
    readableTeam(releases.teamId, reader),
    notExists(
      db
        .select({ id: recorded.id })
        .from(recorded)
        .where(and(eq(recorded.repoBindingId, releases.repoBindingId), eq(recorded.tag, releases.previousTag)))
    )
  )

/** The full versions Releases start after that Kitman never recorded, by when a Release first showed each was out. */
export const unrecordedVersions = (db: TasksDb['Service'], reader: Reader, where: SQL | undefined) =>
  db
    .select({
      repoBindingId: releases.repoBindingId,
      tag: sql<string>`${releases.previousTag}`.as('tag'),
      knownAt: sql<Date>`min(${releases.publishedAt})`.mapWith(releases.publishedAt).as('known_at')
    })
    .from(releases)
    .where(and(where, startsAfterUnrecorded(db, reader)))
    .groupBy(releases.repoBindingId, releases.previousTag)

/** What each Deploy Target of the repositories the reader may see runs; looked up by target, as Deploys are never removed. */
export const runningDeployTargets = (db: TasksDb['Service'], reader: Reader, repoBindingIds: readonly string[]) => {
  const { id } = repoBindings

  const targets = db
    .$with('named_targets', {
      repoBindingId: sql<string>`named_repository`.as('named_repository'),
      target: sql<string>`named_target`.as('named_target')
    })
    .as(
      sql`WITH RECURSIVE named (named_repository, named_target) AS (
        SELECT ${id}, (SELECT min(${deploys.target}) FROM ${deploys} WHERE ${eq(deploys.repoBindingId, id)})
        FROM ${repoBindings} WHERE ${and(inArray(id, [...repoBindingIds]), readableTeam(repoBindings.teamId, reader))}
        UNION ALL
        SELECT named_repository, (SELECT min(${deploys.target}) FROM ${deploys}
          WHERE ${deploys.repoBindingId} = named_repository AND ${deploys.target} > named_target)
        FROM named WHERE named_target IS NOT NULL
      ) SELECT * FROM named WHERE named_target IS NOT NULL`
    )

  const running = db
    .select({ tag: deploys.tag, since: deploys.deployedAt })
    .from(deploys)
    .where(
      and(
        eq(deploys.repoBindingId, targets.repoBindingId),
        eq(deploys.target, targets.target),
        inArray(deploys.status, RunningDeployStatuses)
      )
    )
    .orderBy(desc(deploys.deployedAt), desc(deploys.id))
    .limit(1)
    .as('running')

  return db
    .with(targets)
    .select({
      repoBindingId: targets.repoBindingId,
      order: repoBindings.deployTargetsJson,
      target: targets.target,
      tag: running.tag,
      since: running.since
    })
    .from(targets)
    .innerJoin(repoBindings, eq(id, targets.repoBindingId))
    .innerJoinLateral(running, sql`true`)
}

export const settledReleaseStatuses = ['completed', 'failed', 'canceled', 'expired'] as const

/** Matches `isReleaseRunRow` in `@kitman/application/release-runs.ts` without crossing the package boundary. */
const isReleaseRunRow = sql<boolean>`(coalesce(${runs.role} = 'release', false) or ${inArray(runs.loopId, [releaseLoop, releaseSetLoop])})`

/** Repositories that have at least one Release row visible to the reader (full or prerelease). */
export const repositoriesWithReleases = (db: TasksDb['Service'], reader: Reader, repoBindingIds: readonly string[]) =>
  db
    .selectDistinct({ repoBindingId: releases.repoBindingId })
    .from(releases)
    .where(and(inArray(releases.repoBindingId, [...repoBindingIds]), readableTeam(releases.teamId, reader)))

/** Each repository's latest settled Release Run that the reader may see. */
export const latestReleaseRunsByRepository = (
  db: TasksDb['Service'],
  reader: Reader,
  repoBindingIds: readonly string[]
) =>
  db
    .selectDistinctOn([runs.repoBindingId], {
      runId: runs.id,
      repoBindingId: runs.repoBindingId,
      status: runs.status,
      outcome: sql<
        string | null
      >`case when jsonb_typeof(${runs.outputJson} -> 'status') = 'string' then ${runs.outputJson} ->> 'status' end`.as(
        'outcome'
      ),
      outputTag: sql<
        string | null
      >`case when jsonb_typeof(${runs.outputJson} -> 'tag') = 'string' then ${runs.outputJson} ->> 'tag' end`.as(
        'output_tag'
      ),
      createdAt: runs.createdAt,
      completedAt: runs.completedAt
    })
    .from(runs)
    .where(
      and(
        inArray(runs.repoBindingId, [...repoBindingIds]),
        isReleaseRunRow,
        inArray(runs.status, [...settledReleaseStatuses]),
        readableRun(reader)
      )
    )
    .orderBy(runs.repoBindingId, desc(runs.createdAt), desc(runs.id))

export const releaseLines = (db: TasksDb['Service'], reader: Reader, repoBindingIds: readonly string[]) =>
  db
    .select({
      id: releases.id,
      repoBindingId: releases.repoBindingId,
      tag: releases.tag,
      previousTag: releases.previousTag,
      publishedAt: releases.publishedAt
    })
    .from(releases)
    .where(and(inArray(releases.repoBindingId, [...repoBindingIds]), readableTeam(releases.teamId, reader)))

const ranksName = 'task_delivery_ranks'

const rankSql = (status: TaskDeliveryStatus) => sql`${taskDeliveryRank(status)}::int`

/** Whether a full version contains the change; its revision finds the few Releases that list it. */
const inFullRelease = sql`EXISTS (SELECT 1 FROM ${releaseCommits} WHERE ${releaseCommits.revision} = ${changeRequests.mergeRevision}
    AND (SELECT map FROM full_releases) ->> ${releaseCommits.releaseId} = ${changeRequests.repoBindingId})`

const mergedAfter = sql`coalesce(${changeRequests.mergedAfter}, '-infinity')`

/**
 * The CTEs a change's rank reads by name, each one row with a map. In its correlated subqueries Postgres would count
 * their cost for every change, and choose the rest of the statement's plan by it.
 *
 * - `full_releases`: by full version, its repository.
 * - `unrecorded_versions`: by repository, the versions Kitman never recorded.
 * - `after_unrecorded_versions`: by Release that comes after one of them, through the recorded Releases between, its
 *   repository and that version's tag. A Release lists only what the version it starts after lacks, so what one of these
 *   lists is not in that version.
 */
const releaseMaps = (db: TasksDb['Service'], workspaceId: string, reader: Reader) => {
  const inWorkspace = eq(releases.workspaceId, workspaceId)
  const unrecorded = unrecordedVersions(db, reader, inWorkspace).as('unrecorded')

  return sql`full_releases AS MATERIALIZED (
    SELECT jsonb_object_agg(${releases.id}, ${releases.repoBindingId}) AS map FROM ${releases}
    WHERE ${and(inWorkspace, fullRelease(reader))}
  ), unrecorded_versions AS MATERIALIZED (
    SELECT jsonb_object_agg(repo_binding_id, versions) AS map FROM (
      SELECT ${unrecorded.repoBindingId} AS repo_binding_id,
        jsonb_agg(jsonb_build_object('tag', ${unrecorded.tag}, 'known_at', ${unrecorded.knownAt})) AS versions
      FROM ${unrecorded} GROUP BY ${unrecorded.repoBindingId}) AS by_repository
  ), after_unrecorded (release_id, repo_binding_id, release_tag, tag) AS (
    SELECT ${releases.id}, ${releases.repoBindingId}, ${releases.tag}, ${releases.previousTag} FROM ${releases}
    WHERE ${and(inWorkspace, startsAfterUnrecorded(db, reader))}
    UNION
    SELECT ${following.id}, ${following.repoBindingId}, ${following.tag}, after_unrecorded.tag FROM ${releases} AS following
    JOIN after_unrecorded ON ${following.repoBindingId} = after_unrecorded.repo_binding_id
      AND ${following.previousTag} = after_unrecorded.release_tag
    WHERE ${and(eq(following.workspaceId, workspaceId), readableTeam(following.teamId, reader))}
  ), after_unrecorded_versions AS MATERIALIZED (
    SELECT jsonb_object_agg(release_id, jsonb_build_array(repo_binding_id, tag)) AS map FROM after_unrecorded
  )`
}

/**
 * Whether Kitman cannot tell that no full version contains the change, as `TaskDeliveryRepository` decides it: one
 * published since it merged may. Each subquery without the change is one map by repository, read once.
 */
const unknownSinceMerge = (db: TasksDb['Service'], workspaceId: string, reader: Reader) => {
  const latest = latestFullReleases(db, reader, eq(releases.workspaceId, workspaceId)).as('latest')

  const latestOfRepository = sql`((SELECT jsonb_object_agg(${latest.repoBindingId}, jsonb_build_object('latest', ${latest.latest}, 'unread', ${latest.unread})) FROM ${latest}) -> ${changeRequests.repoBindingId})`

  const unrecordedOfRepository = sql`((SELECT map FROM unrecorded_versions) -> ${changeRequests.repoBindingId})`

  return sql`((${latestOfRepository} ->> CASE WHEN ${isNull(changeRequests.mergeRevision)} THEN 'latest' ELSE 'unread' END)::timestamp >= ${mergedAfter}
    OR EXISTS (SELECT 1 FROM jsonb_to_recordset(${unrecordedOfRepository}) AS version(tag text, known_at timestamp)
      WHERE version.known_at >= ${mergedAfter} AND NOT EXISTS (SELECT 1 FROM ${releaseCommits}
        WHERE ${releaseCommits.revision} = ${changeRequests.mergeRevision}
          AND (SELECT map FROM after_unrecorded_versions) -> ${releaseCommits.releaseId} = jsonb_build_array(${changeRequests.repoBindingId}, version.tag))))`
}

/**
 * The Workspace's Tasks with a merged change, as one map from Task to the rank of the status `taskDeliveryStatus` gives
 * it. A statement reads it once, whatever its filter, ordering and cursor ask of it.
 */
export const taskDeliveryRanks = (db: TasksDb['Service'], workspaceId: string, reader: Reader) => {
  const change = db
    .select({
      taskId: changeRequestTasks.taskId,
      rank: sql<number>`CASE
        WHEN ${isNotNull(changeRequests.revertedAt)} THEN ${rankSql('reverted')}
        WHEN ${inFullRelease} THEN ${rankSql('released')}
        WHEN ${unknownSinceMerge(db, workspaceId, reader)} THEN ${rankSql('unknown')}
        ELSE ${rankSql('unreleased')} END`.as('rank')
    })
    .from(changeRequests)
    .innerJoin(changeRequestTasks, eq(changeRequestTasks.changeRequestId, changeRequests.id))
    .where(and(eq(changeRequests.workspaceId, workspaceId), mergedChange(reader)))
    .as('change')

  // The last of a Task's ranks stands, its lowest. Grouped by Task, the planner reads every Workspace's in order.
  return db.$with(ranksName, { ranks: sql`ranks` }).as(
    sql`WITH RECURSIVE ${releaseMaps(db, workspaceId, reader)}
      SELECT jsonb_object_agg(${change.taskId}, ${change.rank} ORDER BY ${change.rank} DESC) AS ranks FROM ${change}`
  )
}

/** The Task's status's rank in the statement's `taskDeliveryRanks`; null with no merged change. */
export const taskDeliveryRankSql = (taskId: AnyPgColumn | SQL) =>
  sql<number | null>`((SELECT ranks FROM ${sql.identifier(ranksName)}) ->> ${taskId})::int`

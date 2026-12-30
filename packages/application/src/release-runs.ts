import {
  defaultDeployTarget,
  isReleaseRun,
  releaseLoop,
  ReleaseScopeProjectIdKey,
  ReleaseScopeProjectKind,
  releaseSetLoop,
  RunningDeployStatuses,
  type DeployedByRelease
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { deploys, releaseCommits, releases, runs } from '@kitman/db'
import { readableRunAs, readableTeam, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, desc, eq, exists, gte, inArray, isNull, ne, notExists, or, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'

/** `isReleaseRun` as SQL: true or false, never null. */
export const isReleaseRunRow = sql<boolean>`(coalesce(${runs.role} = 'release', false) or ${inArray(runs.loopId, [releaseLoop, releaseSetLoop])})`

/** The Release scope kind of a Project's close, inlined so the same SQL text keys DISTINCT ON and ORDER BY. */
const releaseScopeMissionKind = sql.raw(`'${ReleaseScopeProjectKind.literal}'`)

/** The Project a Release Run's scope names, null without one. */
export const releaseScopeMissionId = sql<
  string | null
>`${runs.inputJson} -> 'releaseScope' ->> ${sql.raw(`'${ReleaseScopeProjectIdKey}'`)}`

/** A Release Run that cuts the Project's version, as the Project's close or its last Milestone's, else a candidate. */
export const cutsMissionVersion = sql`(${runs.inputJson} -> 'releaseScope' ->> 'kind' = ${releaseScopeMissionKind} or ${runs.inputJson} ->> 'candidate' = 'false')`

/** What of its Project a Release Run ships: the Project's version, or one Milestone's candidate. */
export const releaseScopeKey = sql<string>`case when ${cutsMissionVersion} then ${releaseScopeMissionKind} else 'milestone:' || coalesce(${runs.inputJson} -> 'releaseScope' ->> 'milestoneId', '') end`

/** The Release Run whose published tag a Release Run continues, null for one that cuts its own. */
export const continuedRunId = sql<string | null>`${runs.inputJson} -> 'continues' ->> 'runId'`

/** The repositories a Release Set Run releases, each with its scope and branch, in no order; null when it names none. */
export const releaseSetKey = sql<
  string | null
>`(select jsonb_agg(distinct jsonb_build_array(listed -> 'repoBindingId', listed -> 'releaseScope' -> ${sql.raw(`'${ReleaseScopeProjectIdKey}'`)}, listed -> 'releaseScope' -> 'milestoneId', listed -> 'branch'))::text from jsonb_array_elements(case when jsonb_typeof(${runs.inputJson} -> 'repositories') = 'array' then ${runs.inputJson} -> 'repositories' else '[]'::jsonb end) as listed)`

type Publication = {
  /** It published, but `readable` does not hold for that Release. */
  readonly hidden: boolean
  readonly published?: {
    readonly runId: string
    readonly tag: string
    readonly revision?: string
    readonly previousTag?: string
    readonly url?: string
  }
}

type ReleasingRun = {
  readonly id: string
  readonly repoBindingId: string | null
  readonly continuedRunId: string | null
}

/**
 * Finds what each of the Runs, else the Release it continued, published in the Run's own repository. A Release
 * `readable` does not hold for is `hidden`, so a caller never takes its Run for one that published nothing.
 */
export const publicationsOf = (
  db: Transaction,
  workspaceId: string,
  of: readonly ReleasingRun[],
  readable: SQL | undefined
) =>
  Effect.gen(function* () {
    const publishers = [
      ...new Set(of.flatMap(run => [run.id, ...(run.continuedRunId === null ? [] : [run.continuedRunId])]))
    ]

    const published =
      publishers.length === 0
        ? []
        : yield* db
            .select({
              runId: releases.runId,
              repoBindingId: releases.repoBindingId,
              tag: releases.tag,
              revision: releases.revision,
              previousTag: releases.previousTag,
              url: releases.url,
              readable: sql<boolean>`${readable ?? sql`true`}`
            })
            .from(releases)
            .where(and(eq(releases.workspaceId, workspaceId), inArray(releases.runId, publishers)))
            .orderBy(desc(releases.publishedAt), desc(releases.id))

    return (run: ReleasingRun): Publication => {
      const publishedBy = (runId: string | null) =>
        runId === null
          ? undefined
          : published.find(entry => entry.runId === runId && entry.repoBindingId === run.repoBindingId)

      const release = publishedBy(run.id) ?? publishedBy(run.continuedRunId)

      if (release === undefined || release.runId === null) return { hidden: false }

      if (!release.readable) return { hidden: true }

      return {
        hidden: false,
        published: {
          runId: release.runId,
          tag: release.tag,
          ...(release.revision === null ? undefined : { revision: release.revision }),
          ...(release.previousTag === null ? undefined : { previousTag: release.previousTag }),
          ...(release.url === null ? undefined : { url: release.url })
        }
      }
    }
  })

const releaseRunAlias = alias(runs, 'deployed_release_run')

const deployRunAlias = alias(runs, 'deployed_deploy_run')

const deployParentAlias = alias(runs, 'deployed_deploy_parent')

const laterDeployAlias = alias(deploys, 'deployed_later_rollback')

/** Whether a Release Run's own Input or Output names `revision`. */
export const releaseMentionsRevision = (run: typeof runs.$inferSelect, revision: string) => {
  const input = RuntimeType.isJsonObject(run.inputJson) ? run.inputJson : {}
  const output = RuntimeType.isJsonObject(run.outputJson) ? run.outputJson : {}
  const continues = RuntimeType.isJsonObject(input.continues) ? input.continues : undefined

  return input.revision === revision || continues?.revision === revision || output.revision === revision
}

/**
 * Finds the newest readable Release containing any of `revisions` that has deployed to any of `targets`, excluding
 * `excludeRunId` (and its direct child deploy Runs). Any Release or Deploy Run the reader may not see is skipped so
 * private Team Releases are never leaked.
 */
export const revisionDeployedBy = (
  tx: Transaction,
  query: {
    readonly workspaceId: string
    readonly repoBindingId: string
    readonly revisions: readonly string[]
    readonly targets: readonly string[]
    readonly excludeRunId?: string
    readonly after?: Date
  },
  reader: TeamReaderValue
): Effect.Effect<DeployedByRelease | undefined, Error> =>
  Effect.gen(function* () {
    const { workspaceId, repoBindingId, excludeRunId, after } = query
    const revisions = [...new Set(query.revisions.filter(revision => revision.length > 0))]
    const targets = [...new Set(query.targets.filter(target => target.length > 0))]

    if (revisions.length === 0 || targets.length === 0) return undefined

    const [row] = yield* tx
      .select({
        tag: releases.tag,
        target: deploys.target,
        releaseRunId: releases.runId,
        deployRunId: deploys.runId,
        deployParentId: deployParentAlias.id,
        deployParentRole: deployParentAlias.role,
        deployParentLoopId: deployParentAlias.loopId
      })
      .from(releases)
      .innerJoin(
        deploys,
        and(
          eq(deploys.workspaceId, workspaceId),
          eq(deploys.repoBindingId, repoBindingId),
          eq(deploys.tag, releases.tag),
          inArray(deploys.target, targets),
          inArray(deploys.status, RunningDeployStatuses),
          readableTeam(deploys.teamId, reader)
        )
      )
      .leftJoin(releaseRunAlias, eq(releaseRunAlias.id, releases.runId))
      .leftJoin(deployRunAlias, eq(deployRunAlias.id, deploys.runId))
      .leftJoin(deployParentAlias, eq(deployParentAlias.id, deployRunAlias.parentRunId))
      .where(
        and(
          eq(releases.workspaceId, workspaceId),
          eq(releases.repoBindingId, repoBindingId),
          readableTeam(releases.teamId, reader),
          or(
            inArray(releases.revision, revisions),
            exists(
              tx
                .select({ releaseId: releaseCommits.releaseId })
                .from(releaseCommits)
                .where(and(eq(releaseCommits.releaseId, releases.id), inArray(releaseCommits.revision, revisions)))
            )
          ),
          after === undefined
            ? undefined
            : and(gte(deploys.deployedAt, after), or(eq(deploys.status, 'deployed'), gte(releases.publishedAt, after))),
          excludeRunId === undefined
            ? undefined
            : and(
                or(
                  isNull(deploys.runId),
                  and(
                    ne(deploys.runId, excludeRunId),
                    sql`coalesce(${deployRunAlias.parentRunId}, '') <> ${excludeRunId}`
                  )
                ),
                sql`(${releases.runId} IS DISTINCT FROM ${excludeRunId} OR (${deploys.runId} IS NOT NULL AND ${deploys.runId} IS DISTINCT FROM ${excludeRunId} AND ${deployRunAlias.parentRunId} IS DISTINCT FROM ${excludeRunId}))`
              ),
          or(isNull(releases.runId), readableRunAs('deployed_release_run', reader)),
          or(isNull(deploys.runId), readableRunAs('deployed_deploy_run', reader)),
          or(isNull(deployRunAlias.parentRunId), readableRunAs('deployed_deploy_parent', reader)),
          notExists(
            tx
              .select({ id: laterDeployAlias.id })
              .from(laterDeployAlias)
              .where(
                and(
                  eq(laterDeployAlias.workspaceId, workspaceId),
                  eq(laterDeployAlias.repoBindingId, repoBindingId),
                  eq(laterDeployAlias.target, deploys.target),
                  eq(laterDeployAlias.status, 'rolled_back'),
                  ne(laterDeployAlias.tag, releases.tag),
                  sql`(${laterDeployAlias.deployedAt}, ${laterDeployAlias.id}) > (${deploys.deployedAt}, ${deploys.id})`,
                  readableTeam(laterDeployAlias.teamId, reader)
                )
              )
          )
        )
      )
      .orderBy(desc(deploys.deployedAt), desc(deploys.id))
      .limit(1)

    if (row === undefined) return undefined

    const releaseRunId = row.releaseRunId !== null && row.releaseRunId !== excludeRunId ? row.releaseRunId : undefined

    const parentIsRelease =
      row.deployParentId !== null &&
      row.deployParentId !== excludeRunId &&
      row.deployParentLoopId !== null &&
      isReleaseRun({ role: row.deployParentRole, loopId: row.deployParentLoopId })

    // Only report a Release Run ID; a standalone Deploy Run is not a Release Run.
    const runId = releaseRunId ?? (parentIsRelease ? row.deployParentId : undefined)

    return {
      ...(runId == null ? undefined : { runId }),
      tag: row.tag,
      target: row.target
    }
  })

/**
 * Finds the newest readable later Release containing a failed Release Run's merge revision that deployed to the same
 * Deploy Target. Returns undefined when the failed Run has no repository, revision, or target, or no such Release is
 * readable.
 */
export const failedReleaseDeployedBy = (
  tx: Transaction,
  failed: typeof runs.$inferSelect,
  reader: TeamReaderValue
): Effect.Effect<DeployedByRelease | undefined, Error> =>
  Effect.gen(function* () {
    if (!isReleaseRun(failed) || failed.repoBindingId === null) return undefined

    const input = RuntimeType.isJsonObject(failed.inputJson) ? failed.inputJson : {}
    const output = RuntimeType.isJsonObject(failed.outputJson) ? failed.outputJson : {}
    const continues = RuntimeType.isJsonObject(input.continues) ? input.continues : undefined
    const continuedId = RuntimeType.isString(continues?.runId) ? continues.runId : undefined
    const publishers = [failed.id, ...(continuedId === undefined ? [] : [continuedId])]

    const ownReleases = yield* tx
      .select({ revision: releases.revision })
      .from(releases)
      .where(
        and(
          eq(releases.workspaceId, failed.workspaceId),
          eq(releases.repoBindingId, failed.repoBindingId),
          inArray(releases.runId, publishers),
          readableTeam(releases.teamId, reader)
        )
      )

    const revisions = [
      input.revision,
      continues?.revision,
      output.revision,
      ...ownReleases.map(release => release.revision)
    ].filter(RuntimeType.isString)

    if (revisions.length === 0) return undefined

    const directChildren = tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.workspaceId, failed.workspaceId), eq(runs.parentRunId, failed.id)))

    const failedDeploys = yield* tx
      .select({ target: deploys.target })
      .from(deploys)
      .where(
        and(
          eq(deploys.workspaceId, failed.workspaceId),
          eq(deploys.repoBindingId, failed.repoBindingId),
          inArray(deploys.status, ['failed', 'rollback_failed']),
          or(eq(deploys.runId, failed.id), inArray(deploys.runId, directChildren)),
          readableTeam(deploys.teamId, reader)
        )
      )

    const targets =
      failedDeploys.length > 0
        ? failedDeploys.map(deploy => deploy.target)
        : input.deploy === false
          ? []
          : [RuntimeType.isString(input.deployTarget) ? input.deployTarget : defaultDeployTarget]

    if (targets.length === 0) return undefined

    return yield* revisionDeployedBy(
      tx,
      {
        workspaceId: failed.workspaceId,
        repoBindingId: failed.repoBindingId,
        revisions,
        targets,
        excludeRunId: failed.id,
        after: failed.createdAt
      },
      reader
    )
  })

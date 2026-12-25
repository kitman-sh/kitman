import { releaseLoop, ReleaseScopeProjectIdKey, ReleaseScopeProjectKind, releaseSetLoop } from '@kitman/core'
import { releases, runs } from '@kitman/db'
import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm'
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

import { ReleaseScopeProjectIdKey, ReleaseScopeProjectKind } from '@kitman/core'
import { releases, runs } from '@kitman/db'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'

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

type ReleasingRun = {
  readonly id: string
  readonly repoBindingId: string | null
  readonly continuedRunId: string | null
}

/** Finds what each of the Runs, else the Release it continued, published in the Run's own repository. */
export const publicationsOf = (db: Transaction, workspaceId: string, of: readonly ReleasingRun[]) =>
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
              url: releases.url
            })
            .from(releases)
            .where(and(eq(releases.workspaceId, workspaceId), inArray(releases.runId, publishers)))
            .orderBy(desc(releases.publishedAt), desc(releases.id))

    return (run: ReleasingRun) => {
      const publishedBy = (runId: string | null) =>
        runId === null
          ? undefined
          : published.find(entry => entry.runId === runId && entry.repoBindingId === run.repoBindingId)

      const release = publishedBy(run.id) ?? publishedBy(run.continuedRunId)

      if (release === undefined || release.runId === null) return undefined

      return {
        runId: release.runId,
        tag: release.tag,
        ...(release.revision === null ? undefined : { revision: release.revision }),
        ...(release.previousTag === null ? undefined : { previousTag: release.previousTag }),
        ...(release.url === null ? undefined : { url: release.url })
      }
    }
  })

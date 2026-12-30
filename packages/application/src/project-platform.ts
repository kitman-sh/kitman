import type { ProjectPlatform } from '@kitman/core/project-platform'
import { repoBindings, runs, runVerifications, stepAttempts } from '@kitman/db'
import { and, eq, inArray, isNull, or, sql, type AnyColumn, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'

/**
 * Keeps the platform a Runner read in the Repository Profile at the head of the Run's base branch: for the Run when it
 * works in that repository, and for the repository when that is its default target branch. Without a `runId`, it keeps
 * it for the repository alone.
 */
export const recordProjectPlatform = (
  db: KitmanDbValue,
  read: {
    readonly runId?: string | undefined
    readonly repoBindingId: string
    readonly platform?: ProjectPlatform | undefined
    readonly branch?: string | undefined
  }
) =>
  Effect.gen(function* () {
    const { platform, branch } = read

    if (platform === undefined || branch === undefined) return

    if (read.runId !== undefined)
      yield* db
        .update(runs)
        .set({ projectPlatform: platform })
        .where(
          and(
            eq(runs.id, read.runId),
            eq(runs.repoBindingId, read.repoBindingId),
            sql`${runs.projectPlatform} IS DISTINCT FROM ${platform}`
          )
        )

    yield* db
      .update(repoBindings)
      .set({ projectPlatform: platform })
      .where(
        and(
          eq(repoBindings.id, read.repoBindingId),
          eq(repoBindings.defaultTargetBranch, branch),
          sql`${repoBindings.projectPlatform} IS DISTINCT FROM ${platform}`
        )
      )
  })

const storedPlatform = (repoBindingId: AnyColumn) =>
  sql`(SELECT project.project_platform FROM ${repoBindings} AS project WHERE project.id = ${repoBindingId})`

/** The platform a Run goes by: its own, or its repository's while it has none. Reads `runs`. */
export const runPlatform = sql<ProjectPlatform | null>`coalesce(${runs.projectPlatform}, ${storedPlatform(runs.repoBindingId)})`

/** Whether an agent Step works in its repository; one that checks nothing out only names its Run's. */
export const worksInProject = (step: Pick<typeof stepAttempts.$inferSelect, 'repoBindingId' | 'checkout'>) =>
  step.repoBindingId !== null && step.checkout !== 'none'

/** The platform an agent Step's project needs, none unless `worksInProject`. Reads `step_attempts` and `runs`. */
export const stepPlatform = sql<ProjectPlatform | null>`CASE WHEN ${stepAttempts.repoBindingId} IS NOT NULL AND ${stepAttempts.checkout} IS DISTINCT FROM 'none' THEN ${runPlatform} END`

const readsDefaultBranchProfile = sql`EXISTS (SELECT 1 FROM ${repoBindings} AS project WHERE project.id = ${runVerifications.repoBindingId} AND project.default_target_branch = ${runVerifications.requestJson}->>'profileOf')`

/**
 * The platform of the project a verification works on, which may be another than its Run's; a read of the default
 * branch's Profile goes by the repository's, which such a read keeps current. Reads `run_verifications` and `runs`.
 */
export const verificationPlatform = sql<ProjectPlatform | null>`CASE
  WHEN ${readsDefaultBranchProfile} THEN ${storedPlatform(runVerifications.repoBindingId)}
  WHEN ${runVerifications.repoBindingId} = ${runs.repoBindingId} THEN ${runPlatform}
  ELSE ${storedPlatform(runVerifications.repoBindingId)}
END`

/** Whether `platform` is one of `platforms`, or not known yet. */
export const platformAmong = (platform: SQL, platforms: readonly ProjectPlatform[]) =>
  or(isNull(platform), platforms.length === 0 ? undefined : inArray(platform, [...platforms]))

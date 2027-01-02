import {
  classifierVisibilityPartition,
  createId,
  parseClassifierModelOutput,
  type ClassifierModelCachedStatus,
  type ClassifierModelUnknownReason
} from '@kitman/core'
import type { JsonValue } from '@kitman/core/runtime-type'
import {
  classifierModelCache,
  classifierRevisions,
  classifiers,
  runClassifications,
  runs,
  tasks,
  teams,
  type stepAttempts
} from '@kitman/db'
import { classifierStepPrefix } from '@kitman/db/runs-below'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from '../db'

type QueryTx = Pick<KitmanDbValue, 'select' | 'insert' | 'update'>

export { classifierStepPrefix }

/** Returns true when `attempt` is a background Classifier model-stage StepAttempt. */
export const isClassifierStep = (attempt: { readonly deferredName: string | null }): boolean =>
  attempt.deferredName?.startsWith(classifierStepPrefix) === true

/**
 * Computes the ADR-0076 cache visibility partition for a Run:
 * `team:<teamId>` when the Task's Team (or Run's Team) is `private`, else `workspace:<workspaceId>`.
 * A Workspace Classifier used by a private Team's Task never shares cache entries with another Team.
 */
export const resolveVisibilityPartition = (
  tx: Pick<QueryTx, 'select'>,
  run: { readonly workspaceId: string; readonly teamId: string | null; readonly taskId: string | null }
): Effect.Effect<string, Error> =>
  Effect.gen(function* () {
    const [task] =
      run.taskId === null
        ? []
        : yield* tx.select({ teamId: tasks.teamId }).from(tasks).where(eq(tasks.id, run.taskId)).limit(1)

    const candidateTeamIds = [...new Set([task?.teamId, run.teamId].filter((id): id is string => id != null))]

    if (candidateTeamIds.length === 0) return classifierVisibilityPartition({ workspaceId: run.workspaceId })

    const visibilityRows = yield* tx
      .select({ id: teams.id, visibility: teams.visibility })
      .from(teams)
      .where(inArray(teams.id, candidateTeamIds))

    const visibilityById = new Map(visibilityRows.map(row => [row.id, row.visibility]))

    for (const teamId of candidateTeamIds) {
      if (visibilityById.get(teamId) === 'private') {
        return classifierVisibilityPartition({ workspaceId: run.workspaceId, privateTeamId: teamId })
      }
    }

    return classifierVisibilityPartition({ workspaceId: run.workspaceId })
  })

/**
 * Reads the `run_classifications` row for a Step start.
 * When the Classifier declares `work.diff.excerpt` and `headSha` is known, matches
 * `(runId, classifierId, classifierRevision, headSha, baseInputHash)` (preferring non-`none` excerpt,
 * latest `at DESC`, `updatedAt DESC`) so Step-start lookups never need to call forge HTTP APIs.
 * Otherwise matches `(runId, classifierId, classifierRevision, inputHash)`.
 */
export const readRunClassificationForStep = (
  tx: Pick<QueryTx, 'select'>,
  input: {
    readonly runId: string
    readonly classifierId: string
    readonly classifierRevision: number
    readonly inputHash: string
    readonly baseInputHash?: string | undefined
    readonly headSha?: string | undefined
    readonly usesDiffExcerpt?: boolean | undefined
  }
) => {
  if (input.usesDiffExcerpt === true && input.headSha !== undefined) {
    return Effect.map(
      tx
        .select()
        .from(runClassifications)
        .where(
          and(
            eq(runClassifications.runId, input.runId),
            eq(runClassifications.classifierId, input.classifierId),
            eq(runClassifications.classifierRevision, input.classifierRevision),
            eq(runClassifications.headSha, input.headSha),
            eq(runClassifications.baseInputHash, input.baseInputHash ?? input.inputHash)
          )
        )
        .orderBy(
          sql`case when ${runClassifications.excerpt} <> 'none' then 0 else 1 end asc`,
          desc(runClassifications.at),
          desc(runClassifications.updatedAt)
        )
        .limit(1),
      ([row]) => row
    )
  }

  return Effect.map(
    tx
      .select()
      .from(runClassifications)
      .where(
        and(
          eq(runClassifications.runId, input.runId),
          eq(runClassifications.classifierId, input.classifierId),
          eq(runClassifications.classifierRevision, input.classifierRevision),
          eq(runClassifications.inputHash, input.inputHash)
        )
      )
      .limit(1),
    ([row]) => row
  )
}

const upsertCacheEntry = (
  tx: QueryTx,
  input: {
    readonly workspaceId: string
    readonly classifierId: string
    readonly classifierRevision: number
    readonly visibilityPartition: string
    readonly inputHash: string
    readonly status: ClassifierModelCachedStatus
    readonly tags: readonly string[] | null
    readonly tentativeTags: readonly string[] | null
    readonly reason: string | null
    readonly model: string | null
    readonly now: Date
  }
) =>
  tx
    .insert(classifierModelCache)
    .values({
      id: createId(),
      workspaceId: input.workspaceId,
      classifierId: input.classifierId,
      classifierRevision: input.classifierRevision,
      visibilityPartition: input.visibilityPartition,
      inputHash: input.inputHash,
      status: input.status,
      tagsJson: input.tags === null ? null : [...input.tags],
      tentativeTagsJson: input.tentativeTags === null ? null : [...input.tentativeTags],
      reason: input.reason,
      model: input.model,
      createdAt: input.now
    })
    .onConflictDoUpdate({
      target: [
        classifierModelCache.classifierId,
        classifierModelCache.classifierRevision,
        classifierModelCache.visibilityPartition,
        classifierModelCache.inputHash
      ],
      set: {
        status: input.status,
        tagsJson: input.tags === null ? null : [...input.tags],
        tentativeTagsJson: input.tentativeTags === null ? null : [...input.tentativeTags],
        reason: input.reason,
        model: input.model,
        createdAt: input.now
      }
    })

const modelNameOfAttempt = (attempt: typeof stepAttempts.$inferSelect): string | null => {
  const launch = attempt.launchJson

  if (launch === null) return null

  if (launch.ranModel !== undefined && launch.ranModel.trim().length > 0) return launch.ranModel

  if (launch.model !== undefined && launch.model.trim().length > 0) {
    return launch.harness === undefined ? launch.model : `${launch.harness}/${launch.model}`
  }

  return launch.harness ?? null
}

const loadClassifierDefinition = (tx: Pick<QueryTx, 'select'>, classifierId: string, revision: number) =>
  Effect.gen(function* () {
    const [revisionRow] = yield* tx
      .select({
        tagsJson: classifierRevisions.tagsJson,
        cardinality: classifierRevisions.cardinality
      })
      .from(classifierRevisions)
      .where(and(eq(classifierRevisions.classifierId, classifierId), eq(classifierRevisions.revision, revision)))
      .limit(1)

    if (revisionRow !== undefined) return revisionRow

    const [current] = yield* tx
      .select({
        tagsJson: classifiers.tagsJson,
        cardinality: classifiers.cardinality
      })
      .from(classifiers)
      .where(eq(classifiers.id, classifierId))
      .limit(1)

    return current
  })

export type ClassifierStepSettledOutcome =
  | { readonly status: 'completed'; readonly output: JsonValue | undefined }
  | { readonly status: 'failed' | 'canceled'; readonly reason: string; readonly rawOutput?: JsonValue }

/**
 * Records the settled outcome of a background `classifier` StepAttempt on `run_classifications`,
 * and upserts `classifier_model_cache` ONLY for valid `tags` or `unsure` outcomes.
 * Invalid Outputs and failed Steps are stored as `unknown` with `unknownReason` and any preserved
 * `tentativeTags`, and are NEVER written to `classifier_model_cache`.
 */
export const classifierStepSettledIn = (
  tx: QueryTx,
  attempt: typeof stepAttempts.$inferSelect,
  settled: ClassifierStepSettledOutcome,
  now: Date
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    if (attempt.deferredName === null || !attempt.deferredName.startsWith(classifierStepPrefix)) return

    const classificationId = attempt.deferredName.slice(classifierStepPrefix.length)

    const [row] = yield* tx
      .select()
      .from(runClassifications)
      .where(eq(runClassifications.id, classificationId))
      .for('update')
      .limit(1)

    if (row === undefined) return

    // Ignore duplicate settlements or stale in-flight attempts superseded by a newer revision/attempt.
    if (row.status !== 'pending') return

    if (row.stepAttemptId !== attempt.id) return

    const pendingGuard = and(
      eq(runClassifications.id, row.id),
      eq(runClassifications.classifierRevision, row.classifierRevision),
      eq(runClassifications.status, 'pending'),
      eq(runClassifications.stepAttemptId, attempt.id)
    )

    const model = modelNameOfAttempt(attempt) ?? row.model

    if (settled.status !== 'completed') {
      const definition =
        settled.rawOutput === undefined
          ? undefined
          : yield* loadClassifierDefinition(tx, row.classifierId, row.classifierRevision)

      const parsedInvalid =
        settled.rawOutput !== undefined && definition !== undefined
          ? parseClassifierModelOutput(
              { tags: definition.tagsJson, cardinality: definition.cardinality },
              settled.rawOutput,
              settled.reason
            )
          : undefined

      const isInvalidOutput =
        parsedInvalid?.kind === 'invalid_output' || (settled.rawOutput !== undefined && definition === undefined)

      const unknownReason: ClassifierModelUnknownReason = isInvalidOutput ? 'invalid_output' : 'step_failed'

      const tentativeTags = parsedInvalid?.kind === 'invalid_output' ? (parsedInvalid.tentativeTags ?? null) : null

      const reason = parsedInvalid?.kind === 'invalid_output' ? parsedInvalid.reason : settled.reason

      yield* tx
        .update(runClassifications)
        .set({
          status: 'unknown',
          tagsJson: null,
          unknownReason,
          reason,
          tentativeTagsJson: tentativeTags === null ? null : [...tentativeTags],
          model,
          at: now,
          updatedAt: now
        })
        .where(pendingGuard)

      return
    }

    const definition = yield* loadClassifierDefinition(tx, row.classifierId, row.classifierRevision)

    if (definition === undefined) {
      yield* tx
        .update(runClassifications)
        .set({
          status: 'unknown',
          tagsJson: null,
          unknownReason: 'step_failed',
          reason: 'Classifier definition could not be loaded for output validation.',
          tentativeTagsJson: null,
          model,
          at: now,
          updatedAt: now
        })
        .where(pendingGuard)

      return
    }

    const parsed = parseClassifierModelOutput(
      { tags: definition.tagsJson, cardinality: definition.cardinality },
      settled.output
    )

    if (parsed.kind === 'invalid_output') {
      yield* tx
        .update(runClassifications)
        .set({
          status: 'unknown',
          tagsJson: null,
          unknownReason: 'invalid_output',
          reason: parsed.reason,
          tentativeTagsJson: parsed.tentativeTags === undefined ? null : [...parsed.tentativeTags],
          model,
          at: now,
          updatedAt: now
        })
        .where(pendingGuard)

      return
    }

    const [run] = yield* tx
      .select({ workspaceId: runs.workspaceId, teamId: runs.teamId, taskId: runs.taskId })
      .from(runs)
      .where(eq(runs.id, row.runId))
      .limit(1)

    const visibilityPartition = run === undefined ? undefined : yield* resolveVisibilityPartition(tx, run)

    if (parsed.kind === 'tags') {
      const [updated] = yield* tx
        .update(runClassifications)
        .set({
          status: 'tags',
          tagsJson: [...parsed.tags],
          unknownReason: null,
          reason: parsed.reason,
          tentativeTagsJson: null,
          model,
          at: now,
          updatedAt: now
        })
        .where(pendingGuard)
        .returning({ id: runClassifications.id })

      if (updated === undefined || visibilityPartition === undefined) return

      yield* upsertCacheEntry(tx, {
        workspaceId: row.workspaceId,
        classifierId: row.classifierId,
        classifierRevision: row.classifierRevision,
        visibilityPartition,
        inputHash: row.inputHash,
        status: 'tags',
        tags: parsed.tags,
        tentativeTags: null,
        reason: parsed.reason,
        model,
        now
      })

      return
    }

    // Valid `unsure` outcome: record as `unknown` with `unknownReason: 'unsure'` and cache it.
    const [updated] = yield* tx
      .update(runClassifications)
      .set({
        status: 'unknown',
        tagsJson: null,
        unknownReason: 'unsure',
        reason: parsed.reason,
        tentativeTagsJson: parsed.tentativeTags === undefined ? null : [...parsed.tentativeTags],
        model,
        at: now,
        updatedAt: now
      })
      .where(pendingGuard)
      .returning({ id: runClassifications.id })

    if (updated === undefined || visibilityPartition === undefined) return

    yield* upsertCacheEntry(tx, {
      workspaceId: row.workspaceId,
      classifierId: row.classifierId,
      classifierRevision: row.classifierRevision,
      visibilityPartition,
      inputHash: row.inputHash,
      status: 'unsure',
      tags: null,
      tentativeTags: parsed.tentativeTags ?? null,
      reason: parsed.reason,
      model,
      now
    })
  })

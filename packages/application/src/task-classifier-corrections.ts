import {
  createId,
  sortUniqueStrings,
  validateClassifierCorrection,
  type Classifier,
  type ClassifierCorrectionResult,
  type ClassifyTaskCorrection,
  type ClassifyTaskInput
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { classifiers, taskClassifierCorrections, taskKeys, tasks } from '@kitman/db'
import { readableTeam, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { evaluateAgreementExperimentsForClassifier } from './experiment-verdicts'
import type { Transaction } from './program-journal'
import { emitClassifierAgreementSignalsIn } from './signal-producers'

type Reader = KitmanDbValue | Transaction

export interface ResolvedClassifierTask {
  readonly id: string
  readonly workspaceId: string
  readonly teamId: string
  readonly taskKey: string
  readonly priority: number
  readonly missionId: string | null
  readonly plannedPathsJson: readonly string[]
  readonly typeId: string
  readonly repoBindingId: string | null
}

/** Latest row per `(task_id, classifier_id)` from `task_classifier_corrections` (including clears). */
export interface TaskCorrectionRecord {
  readonly taskId: string
  readonly classifierId: string
  readonly classifierRevision: number
  readonly revision: number
  readonly tags: readonly string[] | null
  readonly by: string
  readonly at: string
}

/** Latest non-cleared correction for a Classifier on a Task. */
export interface ActiveTaskCorrection {
  readonly taskId: string
  readonly classifierId: string
  readonly classifierRevision: number
  readonly revision: number
  readonly tags: readonly string[]
  readonly by: string
  readonly at: string
}

const toActiveCorrection = (row: typeof taskClassifierCorrections.$inferSelect): ActiveTaskCorrection | undefined => {
  if (row.tagsJson === null || row.tagsJson.length === 0) return undefined

  return {
    taskId: row.taskId,
    classifierId: row.classifierId,
    classifierRevision: row.classifierRevision,
    revision: row.revision,
    tags: [...row.tagsJson],
    by: row.by,
    at: row.at.toISOString()
  }
}

/**
 * Resolves a Task by id, current key (case-insensitive), or historical key within `workspaceId`,
 * enforcing `readableTeam` so non-members of a private Team see `undefined` (ADR-0076).
 */
export const resolveTaskForClassifierRef = (
  db: Reader,
  workspaceId: string,
  ref: string,
  reader: TeamReaderValue | undefined
): Effect.Effect<ResolvedClassifierTask | undefined, Error> =>
  Effect.gen(function* () {
    const columns = {
      id: tasks.id,
      workspaceId: tasks.workspaceId,
      teamId: tasks.teamId,
      taskKey: tasks.taskKey,
      priority: tasks.priority,
      missionId: tasks.missionId,
      plannedPathsJson: tasks.plannedPathsJson,
      typeId: tasks.typeId,
      repoBindingId: tasks.repoBindingId
    }

    const [direct] = yield* db
      .select(columns)
      .from(tasks)
      .where(
        and(
          eq(tasks.workspaceId, workspaceId),
          sql`(${tasks.id} = ${ref} OR upper(${tasks.taskKey}) = upper(${ref}))`,
          readableTeam(tasks.teamId, reader)
        )
      )
      .limit(1)

    if (direct !== undefined) return direct

    const [historical] = yield* db
      .select(columns)
      .from(taskKeys)
      .innerJoin(tasks, eq(tasks.id, taskKeys.taskId))
      .where(
        and(
          eq(taskKeys.workspaceId, workspaceId),
          eq(tasks.workspaceId, workspaceId),
          sql`upper(${taskKeys.key}) = upper(${ref})`,
          readableTeam(tasks.teamId, reader)
        )
      )
      .limit(1)

    return historical
  })

/**
 * Reads the latest non-cleared human correction per `classifierId` for `taskId`.
 * Leaf helper: safe to call from `agent-steps.ts`, `run-classifications.ts`, and `agent-resolve.ts`.
 */
export const readLatestTaskCorrections = (
  db: Reader,
  taskId: string
): Effect.Effect<ReadonlyMap<string, ActiveTaskCorrection>, Error> =>
  Effect.gen(function* () {
    const rows = yield* db
      .selectDistinctOn([taskClassifierCorrections.classifierId])
      .from(taskClassifierCorrections)
      .where(eq(taskClassifierCorrections.taskId, taskId))
      .orderBy(taskClassifierCorrections.classifierId, desc(taskClassifierCorrections.revision))

    const map = new Map<string, ActiveTaskCorrection>()

    for (const row of rows) {
      const active = toActiveCorrection(row)

      if (active !== undefined) map.set(row.classifierId, active)
    }

    return map
  })

/** Reads full append-only correction history for a Task (optionally scoped to one Classifier). */
export const readTaskCorrectionHistory = (
  db: Reader,
  taskId: string,
  classifierId?: string
): Effect.Effect<readonly TaskCorrectionRecord[], Error> =>
  db
    .select()
    .from(taskClassifierCorrections)
    .where(
      classifierId === undefined
        ? eq(taskClassifierCorrections.taskId, taskId)
        : and(eq(taskClassifierCorrections.taskId, taskId), eq(taskClassifierCorrections.classifierId, classifierId))
    )
    .orderBy(taskClassifierCorrections.classifierId, desc(taskClassifierCorrections.revision))
    .pipe(
      Effect.map(rows =>
        rows.map(row => ({
          taskId: row.taskId,
          classifierId: row.classifierId,
          classifierRevision: row.classifierRevision,
          revision: row.revision,
          tags: row.tagsJson === null ? null : [...row.tagsJson],
          by: row.by,
          at: row.at.toISOString()
        }))
      )
    )

/** Attaches a Classifier's active correction (if any) to a `ClassifyTaskInput`. */
export const toClassifyTaskInput = (
  labels: readonly string[],
  correction: ActiveTaskCorrection | undefined
): ClassifyTaskInput => {
  if (correction === undefined) return { labels }

  const attached: ClassifyTaskCorrection = {
    tags: correction.tags,
    classifierRevision: correction.classifierRevision,
    by: correction.by,
    at: correction.at
  }

  return { labels, correction: attached }
}

const resolveEffectiveClassifierForTask = (
  tx: Reader,
  workspaceId: string,
  teamId: string,
  classifierName: string
): Effect.Effect<Pick<Classifier, 'id' | 'name' | 'cardinality' | 'tags' | 'revision'>, Error> =>
  Effect.gen(function* () {
    const [teamRow] = yield* tx
      .select({
        id: classifiers.id,
        name: classifiers.name,
        cardinality: classifiers.cardinality,
        tagsJson: classifiers.tagsJson,
        revision: classifiers.revision
      })
      .from(classifiers)
      .where(
        and(
          eq(classifiers.workspaceId, workspaceId),
          eq(classifiers.teamId, teamId),
          eq(classifiers.name, classifierName),
          isNull(classifiers.deletedAt)
        )
      )
      .limit(1)

    if (teamRow !== undefined) {
      return {
        id: teamRow.id,
        name: teamRow.name,
        cardinality: teamRow.cardinality,
        tags: [...teamRow.tagsJson],
        revision: teamRow.revision
      }
    }

    const [workspaceRow] = yield* tx
      .select({
        id: classifiers.id,
        name: classifiers.name,
        cardinality: classifiers.cardinality,
        tagsJson: classifiers.tagsJson,
        revision: classifiers.revision
      })
      .from(classifiers)
      .where(
        and(
          eq(classifiers.workspaceId, workspaceId),
          isNull(classifiers.teamId),
          eq(classifiers.name, classifierName),
          isNull(classifiers.deletedAt)
        )
      )
      .limit(1)

    if (workspaceRow === undefined)
      return yield* new ApplicationNotFoundError(`Classifier "${classifierName}" not found`)

    return {
      id: workspaceRow.id,
      name: workspaceRow.name,
      cardinality: workspaceRow.cardinality,
      tags: [...workspaceRow.tagsJson],
      revision: workspaceRow.revision
    }
  })

/**
 * Sets, replaces, or clears (`tags: null`) a human Classifier tag correction on a Task.
 * Appends a new immutable revision row per `(taskId, classifierId)` so history is always preserved.
 * Refuses tags outside the Classifier's closed tag set or >1 tag for a `one`-cardinality Classifier.
 */
export const correctTaskClassifierTags = (
  db: KitmanDbValue,
  input: {
    readonly workspaceId: string
    readonly taskId: string
    readonly teamId: string
    readonly classifierName: string
    readonly tags: readonly string[] | null
    readonly by: string
    readonly now?: Date
  }
): Effect.Effect<ClassifierCorrectionResult, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)

    const saved = yield* db.transaction(tx =>
      Effect.gen(function* () {
        const [lockedTask] = yield* tx
          .select({ id: tasks.id, workspaceId: tasks.workspaceId, teamId: tasks.teamId })
          .from(tasks)
          .where(and(eq(tasks.id, input.taskId), eq(tasks.workspaceId, input.workspaceId)))
          .limit(1)
          .for('update')

        if (lockedTask === undefined) return yield* new ApplicationNotFoundError('Task not found')

        const classifier = yield* resolveEffectiveClassifierForTask(
          tx,
          lockedTask.workspaceId,
          lockedTask.teamId,
          input.classifierName
        )

        let storedTags: string[] | null = null

        if (input.tags !== null) {
          const error = validateClassifierCorrection(classifier, input.tags)

          if (error !== undefined) return yield* new ApplicationError('classifier_correction_invalid', error)

          storedTags = sortUniqueStrings(input.tags)
        }

        const [latest] = yield* tx
          .select({ revision: taskClassifierCorrections.revision })
          .from(taskClassifierCorrections)
          .where(
            and(
              eq(taskClassifierCorrections.taskId, lockedTask.id),
              eq(taskClassifierCorrections.classifierId, classifier.id)
            )
          )
          .orderBy(desc(taskClassifierCorrections.revision))
          .limit(1)

        const nextRevision = (latest?.revision ?? 0) + 1

        const [inserted] = yield* tx
          .insert(taskClassifierCorrections)
          .values({
            id: createId(),
            workspaceId: lockedTask.workspaceId,
            taskId: lockedTask.id,
            classifierId: classifier.id,
            classifierRevision: classifier.revision,
            revision: nextRevision,
            tagsJson: storedTags,
            by: input.by,
            at: now
          })
          .returning()

        if (inserted === undefined)
          return yield* new ApplicationError('internal', 'Failed to persist Classifier correction')

        yield* emitClassifierAgreementSignalsIn(tx, {
          workspaceId: lockedTask.workspaceId,
          teamId: lockedTask.teamId,
          taskId: lockedTask.id,
          classifierId: classifier.id,
          classifierName: classifier.name,
          correctionId: inserted.id,
          tags: storedTags,
          at: now
        })

        return {
          workspaceId: lockedTask.workspaceId,
          teamId: lockedTask.teamId,
          result: {
            taskId: inserted.taskId,
            classifierId: inserted.classifierId,
            classifierName: classifier.name,
            classifierRevision: inserted.classifierRevision,
            revision: inserted.revision,
            tags: inserted.tagsJson === null ? null : [...inserted.tagsJson],
            by: inserted.by,
            at: inserted.at.toISOString()
          }
        }
      })
    )

    // Best-effort post-commit evaluation of running shadow agreement Experiments for this Classifier.
    yield* evaluateAgreementExperimentsForClassifier(db, saved.workspaceId, saved.teamId, saved.result.classifierId, {
      now
    })

    return saved.result
  })

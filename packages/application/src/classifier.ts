import {
  createId,
  effectiveClassifiers,
  validateClassifierDefinition,
  type Classifier,
  type ClassifierCardinality,
  type ClassifierDeleted,
  type ClassifierHistory,
  type ClassifierList,
  type ClassifierOwner,
  type ClassifierRevision,
  type ClassifierStage,
  type ClassifierTag
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { classifierRevisions, classifiers } from '@kitman/db'
import { and, asc, eq, isNull } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { checkClassifierDeleteAgainstRules, lockModelChoiceConfig } from './agent-rule'
import type { KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import type { Transaction } from './program-journal'

type Reader = KitmanDbValue | Transaction

const ownerOfRow = (row: { readonly workspaceId: string; readonly teamId: string | null }): ClassifierOwner => ({
  workspaceId: row.workspaceId,
  ...(row.teamId === null ? undefined : { teamId: row.teamId })
})

const ownerWhere = (owner: ClassifierOwner) =>
  and(
    eq(classifiers.workspaceId, owner.workspaceId),
    owner.teamId === undefined ? isNull(classifiers.teamId) : eq(classifiers.teamId, owner.teamId)
  )

const toClassifier = (row: typeof classifiers.$inferSelect): Classifier => ({
  id: row.id,
  owner: ownerOfRow(row),
  name: row.name,
  description: row.description,
  cardinality: row.cardinality,
  tags: [...row.tagsJson],
  stages: [...row.stagesJson],
  revision: row.revision,
  createdBy: row.createdBy,
  createdAt: row.createdAt.toISOString()
})

const toClassifierRevision = (row: typeof classifierRevisions.$inferSelect): ClassifierRevision => ({
  id: row.id,
  classifierId: row.classifierId,
  owner: ownerOfRow(row),
  name: row.name,
  revision: row.revision,
  action: row.action,
  description: row.description,
  cardinality: row.cardinality,
  tags: [...row.tagsJson],
  stages: [...row.stagesJson],
  ...(row.restoredFromRevision === null ? undefined : { restoredFromRevision: row.restoredFromRevision }),
  createdBy: row.createdBy,
  createdAt: row.createdAt.toISOString()
})

const assertValidDefinition = (definition: {
  readonly name: string
  readonly cardinality: ClassifierCardinality
  readonly tags: readonly ClassifierTag[]
  readonly stages: readonly ClassifierStage[]
}): Effect.Effect<void, ApplicationError> => {
  const error = validateClassifierDefinition(definition)

  return error === undefined ? Effect.void : Effect.fail(new ApplicationError('classifier_invalid', error))
}

/** Lists effective active Classifiers for an Owner. For a Team, Team Classifiers shadow Workspace Classifiers of the same name. */
export const listClassifiers = (db: Reader, owner: ClassifierOwner): Effect.Effect<ClassifierList, Error> =>
  Effect.gen(function* () {
    const workspaceRows = yield* db
      .select()
      .from(classifiers)
      .where(
        and(eq(classifiers.workspaceId, owner.workspaceId), isNull(classifiers.teamId), isNull(classifiers.deletedAt))
      )
      .orderBy(asc(classifiers.name))

    const teamRows =
      owner.teamId === undefined
        ? []
        : yield* db
            .select()
            .from(classifiers)
            .where(
              and(
                eq(classifiers.workspaceId, owner.workspaceId),
                eq(classifiers.teamId, owner.teamId),
                isNull(classifiers.deletedAt)
              )
            )
            .orderBy(asc(classifiers.name))

    const workspace = workspaceRows.map(toClassifier)
    const team = teamRows.map(toClassifier)

    return {
      workspaceId: owner.workspaceId,
      ...(owner.teamId === undefined ? undefined : { teamId: owner.teamId }),
      items: effectiveClassifiers({ workspace, ...(owner.teamId === undefined ? undefined : { team }) })
    }
  })

/** Shows an active Classifier by name for an Owner. For a Team, the Team's Classifier shadows the Workspace's. */
export const showClassifier = (db: Reader, owner: ClassifierOwner, name: string): Effect.Effect<Classifier, Error> =>
  Effect.gen(function* () {
    if (owner.teamId !== undefined) {
      const [teamRow] = yield* db
        .select()
        .from(classifiers)
        .where(
          and(
            eq(classifiers.workspaceId, owner.workspaceId),
            eq(classifiers.teamId, owner.teamId),
            eq(classifiers.name, name),
            isNull(classifiers.deletedAt)
          )
        )
        .limit(1)

      if (teamRow !== undefined) return toClassifier(teamRow)
    }

    const [workspaceRow] = yield* db
      .select()
      .from(classifiers)
      .where(
        and(
          eq(classifiers.workspaceId, owner.workspaceId),
          isNull(classifiers.teamId),
          eq(classifiers.name, name),
          isNull(classifiers.deletedAt)
        )
      )
      .limit(1)

    if (workspaceRow === undefined) return yield* new ApplicationNotFoundError(`Classifier "${name}" not found`)

    return toClassifier(workspaceRow)
  })

/** Creates a Classifier (or recreates a previously deleted one with a new revision). */
export const createClassifier = (
  db: KitmanDbValue,
  owner: ClassifierOwner,
  input: {
    readonly name: string
    readonly description: string
    readonly cardinality: ClassifierCardinality
    readonly tags: readonly ClassifierTag[]
    readonly stages: readonly ClassifierStage[]
    readonly userId: string
    readonly now?: Date
  }
): Effect.Effect<Classifier, Error> =>
  Effect.gen(function* () {
    yield* assertValidDefinition({
      name: input.name,
      cardinality: input.cardinality,
      tags: input.tags,
      stages: input.stages
    })

    const now = input.now ?? (yield* currentDate)

    return yield* db.transaction(tx =>
      Effect.gen(function* () {
        yield* lockModelChoiceConfig(tx, owner.workspaceId)

        let existing = (yield* tx
          .select()
          .from(classifiers)
          .where(and(ownerWhere(owner), eq(classifiers.name, input.name)))
          .limit(1)
          .for('update'))[0]

        let row: typeof classifiers.$inferSelect | undefined

        if (existing === undefined) {
          const [inserted] = yield* tx
            .insert(classifiers)
            .values({
              id: createId(),
              workspaceId: owner.workspaceId,
              teamId: owner.teamId ?? null,
              name: input.name,
              description: input.description,
              cardinality: input.cardinality,
              tagsJson: [...input.tags],
              stagesJson: [...input.stages],
              revision: 1,
              createdBy: input.userId,
              createdAt: now,
              deletedAt: null
            })
            .onConflictDoNothing({
              target: [classifiers.workspaceId, classifiers.teamId, classifiers.name]
            })
            .returning()

          if (inserted !== undefined) row = inserted
          else {
            existing = (yield* tx
              .select()
              .from(classifiers)
              .where(and(ownerWhere(owner), eq(classifiers.name, input.name)))
              .limit(1)
              .for('update'))[0]

            if (existing === undefined) return yield* new ApplicationError('internal', 'Failed to persist Classifier')
          }
        }

        if (row === undefined) {
          if (existing === undefined) return yield* new ApplicationError('internal', 'Failed to persist Classifier')

          if (existing.deletedAt === null)
            return yield* new ApplicationError(
              'classifier_name_taken',
              `Classifier "${input.name}" already exists for this Owner.`
            )

          const [updated] = yield* tx
            .update(classifiers)
            .set({
              description: input.description,
              cardinality: input.cardinality,
              tagsJson: [...input.tags],
              stagesJson: [...input.stages],
              revision: existing.revision + 1,
              createdBy: input.userId,
              createdAt: now,
              deletedAt: null
            })
            .where(eq(classifiers.id, existing.id))
            .returning()

          row = updated
        }

        if (row === undefined) return yield* new ApplicationError('internal', 'Failed to persist Classifier')

        yield* tx.insert(classifierRevisions).values({
          id: createId(),
          classifierId: row.id,
          workspaceId: owner.workspaceId,
          teamId: owner.teamId ?? null,
          name: input.name,
          revision: row.revision,
          action: 'created',
          description: input.description,
          cardinality: input.cardinality,
          tagsJson: [...input.tags],
          stagesJson: [...input.stages],
          restoredFromRevision: null,
          createdBy: input.userId,
          createdAt: now
        })

        return toClassifier(row)
      })
    )
  })

/** Updates an active Classifier and writes a new immutable revision. */
export const updateClassifier = (
  db: KitmanDbValue,
  owner: ClassifierOwner,
  name: string,
  input: {
    readonly description?: string | undefined
    readonly cardinality?: ClassifierCardinality | undefined
    readonly tags?: readonly ClassifierTag[] | undefined
    readonly stages?: readonly ClassifierStage[] | undefined
    readonly userId: string
    readonly now?: Date
  }
): Effect.Effect<Classifier, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)

    return yield* db.transaction(tx =>
      Effect.gen(function* () {
        yield* lockModelChoiceConfig(tx, owner.workspaceId)

        const [current] = yield* tx
          .select()
          .from(classifiers)
          .where(and(ownerWhere(owner), eq(classifiers.name, name), isNull(classifiers.deletedAt)))
          .limit(1)
          .for('update')

        if (current === undefined) return yield* new ApplicationNotFoundError(`Classifier "${name}" not found`)

        const description = input.description ?? current.description
        const cardinality = input.cardinality ?? current.cardinality
        const tags = input.tags ?? current.tagsJson
        const stages = input.stages ?? current.stagesJson

        yield* assertValidDefinition({ name, cardinality, tags, stages })

        const revision = current.revision + 1

        const [row] = yield* tx
          .update(classifiers)
          .set({
            description,
            cardinality,
            tagsJson: [...tags],
            stagesJson: [...stages],
            revision,
            createdBy: input.userId,
            createdAt: now
          })
          .where(eq(classifiers.id, current.id))
          .returning()

        if (row === undefined) return yield* new ApplicationError('internal', 'Failed to update Classifier')

        yield* tx.insert(classifierRevisions).values({
          id: createId(),
          classifierId: current.id,
          workspaceId: owner.workspaceId,
          teamId: owner.teamId ?? null,
          name,
          revision,
          action: 'updated',
          description,
          cardinality,
          tagsJson: [...tags],
          stagesJson: [...stages],
          restoredFromRevision: null,
          createdBy: input.userId,
          createdAt: now
        })

        return toClassifier(row)
      })
    )
  })

/** Deletes an active Classifier by writing a `deleted` revision and marking it deleted so prior revisions remain readable. */
export const deleteClassifier = (
  db: KitmanDbValue,
  owner: ClassifierOwner,
  name: string,
  input: { readonly userId: string; readonly now?: Date }
): Effect.Effect<ClassifierDeleted, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)

    return yield* db.transaction(tx =>
      Effect.gen(function* () {
        yield* lockModelChoiceConfig(tx, owner.workspaceId)

        const [current] = yield* tx
          .select()
          .from(classifiers)
          .where(and(ownerWhere(owner), eq(classifiers.name, name), isNull(classifiers.deletedAt)))
          .limit(1)
          .for('update')

        if (current === undefined) return yield* new ApplicationNotFoundError(`Classifier "${name}" not found`)

        const { shadowedRules } = yield* checkClassifierDeleteAgainstRules(tx, owner, name)

        const revision = current.revision + 1

        yield* tx
          .update(classifiers)
          .set({
            revision,
            createdBy: input.userId,
            createdAt: now,
            deletedAt: now
          })
          .where(eq(classifiers.id, current.id))

        yield* tx.insert(classifierRevisions).values({
          id: createId(),
          classifierId: current.id,
          workspaceId: owner.workspaceId,
          teamId: owner.teamId ?? null,
          name,
          revision,
          action: 'deleted',
          description: current.description,
          cardinality: current.cardinality,
          tagsJson: [...current.tagsJson],
          stagesJson: [...current.stagesJson],
          restoredFromRevision: null,
          createdBy: input.userId,
          createdAt: now
        })

        return {
          id: current.id,
          owner: ownerOfRow(current),
          name: current.name,
          revision,
          deleted: true as const,
          createdBy: input.userId,
          createdAt: now.toISOString(),
          ...(shadowedRules === undefined ? undefined : { shadowedRules: [...shadowedRules] })
        }
      })
    )
  })

/** Returns the immutable revision history for an Owner's Classifier (including deleted Classifiers). */
export const classifierHistory = (
  db: Reader,
  owner: ClassifierOwner,
  name: string
): Effect.Effect<ClassifierHistory, Error> =>
  Effect.gen(function* () {
    const [classifier] = yield* db
      .select()
      .from(classifiers)
      .where(and(ownerWhere(owner), eq(classifiers.name, name)))
      .limit(1)

    if (classifier === undefined) return yield* new ApplicationNotFoundError(`Classifier "${name}" not found`)

    const rows = yield* db
      .select()
      .from(classifierRevisions)
      .where(eq(classifierRevisions.classifierId, classifier.id))
      .orderBy(asc(classifierRevisions.revision))

    return {
      classifierId: classifier.id,
      owner: ownerOfRow(classifier),
      name: classifier.name,
      deleted: classifier.deletedAt !== null,
      items: rows.map(toClassifierRevision)
    }
  })

/** Restores an earlier revision of a Classifier (even if currently deleted) by writing a new `restored` revision. */
export const restoreClassifier = (
  db: KitmanDbValue,
  owner: ClassifierOwner,
  name: string,
  input: { readonly revision: number; readonly userId: string; readonly now?: Date }
): Effect.Effect<Classifier, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)

    return yield* db.transaction(tx =>
      Effect.gen(function* () {
        yield* lockModelChoiceConfig(tx, owner.workspaceId)

        const [current] = yield* tx
          .select()
          .from(classifiers)
          .where(and(ownerWhere(owner), eq(classifiers.name, name)))
          .limit(1)
          .for('update')

        if (current === undefined) return yield* new ApplicationNotFoundError(`Classifier "${name}" not found`)

        const [target] = yield* tx
          .select()
          .from(classifierRevisions)
          .where(
            and(eq(classifierRevisions.classifierId, current.id), eq(classifierRevisions.revision, input.revision))
          )
          .limit(1)

        if (target === undefined)
          return yield* new ApplicationNotFoundError(`Revision ${input.revision} of Classifier "${name}" not found`)

        if (target.action === 'deleted')
          return yield* new ApplicationError(
            'classifier_revision_deleted',
            `Cannot restore deleted revision ${input.revision} of Classifier "${name}".`
          )

        yield* assertValidDefinition({
          name,
          cardinality: target.cardinality,
          tags: target.tagsJson,
          stages: target.stagesJson
        })

        const revision = current.revision + 1

        const [row] = yield* tx
          .update(classifiers)
          .set({
            description: target.description,
            cardinality: target.cardinality,
            tagsJson: [...target.tagsJson],
            stagesJson: [...target.stagesJson],
            revision,
            createdBy: input.userId,
            createdAt: now,
            deletedAt: null
          })
          .where(eq(classifiers.id, current.id))
          .returning()

        if (row === undefined) return yield* new ApplicationError('internal', 'Failed to restore Classifier')

        yield* tx.insert(classifierRevisions).values({
          id: createId(),
          classifierId: current.id,
          workspaceId: owner.workspaceId,
          teamId: owner.teamId ?? null,
          name,
          revision,
          action: 'restored',
          description: target.description,
          cardinality: target.cardinality,
          tagsJson: [...target.tagsJson],
          stagesJson: [...target.stagesJson],
          restoredFromRevision: target.revision,
          createdBy: input.userId,
          createdAt: now
        })

        return toClassifier(row)
      })
    )
  })

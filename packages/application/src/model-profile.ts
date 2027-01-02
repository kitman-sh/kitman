import {
  checkModelProfileAgainstSummary,
  createId,
  effectiveModelProfiles,
  isKnownHarness,
  PinnedHarnessIds,
  type AgentEffort,
  type ModelProfile,
  type ModelProfileDeleted,
  type ModelProfileHarness,
  type ModelProfileHistory,
  type ModelProfileList,
  type ModelProfileOwner,
  type ModelProfileRevision,
  type ModelProfileSaved,
  type ModelProfileWarning
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { modelProfileRevisions, modelProfiles } from '@kitman/db'
import { and, asc, eq, isNull } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { checkModelProfileDeleteAgainstRules, lockModelChoiceConfig } from './agent-rule'
import type { KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import type { Transaction } from './program-journal'
import { ownerRunnerModelsList } from './runner-models'

type Reader = KitmanDbValue | Transaction

const ownerOfRow = (row: { readonly workspaceId: string; readonly teamId: string | null }): ModelProfileOwner => ({
  workspaceId: row.workspaceId,
  ...(row.teamId === null ? undefined : { teamId: row.teamId })
})

const assertKnownHarness = (harness: string): Effect.Effect<ModelProfileHarness, ApplicationError> =>
  isKnownHarness(harness)
    ? Effect.succeed(harness)
    : Effect.fail(
        new ApplicationError(
          'unknown_harness',
          `Unknown Harness "${harness}". Known Harnesses: ${PinnedHarnessIds.join(', ')}.`
        )
      )

const toModelProfile = (row: typeof modelProfiles.$inferSelect): Effect.Effect<ModelProfile, ApplicationError> =>
  Effect.map(assertKnownHarness(row.harness), harness => ({
    id: row.id,
    owner: ownerOfRow(row),
    name: row.name,
    harness,
    model: row.model,
    ...(row.effort === null ? undefined : { effort: row.effort }),
    ...(row.contextWindow === null ? undefined : { contextWindow: row.contextWindow }),
    revision: row.revision,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString()
  }))

const toModelProfileRevision = (
  row: typeof modelProfileRevisions.$inferSelect
): Effect.Effect<ModelProfileRevision, ApplicationError> =>
  Effect.map(assertKnownHarness(row.harness), harness => ({
    id: row.id,
    profileId: row.profileId,
    owner: ownerOfRow(row),
    name: row.name,
    revision: row.revision,
    action: row.action,
    harness,
    model: row.model,
    ...(row.effort === null ? undefined : { effort: row.effort }),
    ...(row.contextWindow === null ? undefined : { contextWindow: row.contextWindow }),
    ...(row.restoredFromRevision === null ? undefined : { restoredFromRevision: row.restoredFromRevision }),
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString()
  }))

const ownerWhere = (owner: ModelProfileOwner) =>
  and(
    eq(modelProfiles.workspaceId, owner.workspaceId),
    owner.teamId === undefined ? isNull(modelProfiles.teamId) : eq(modelProfiles.teamId, owner.teamId)
  )

const validateAgainstRunners = (
  db: Reader,
  input: {
    readonly owner: ModelProfileOwner
    readonly userId: string
    readonly now: Date
    readonly harness: ModelProfileHarness
    readonly model: string
    readonly effort?: AgentEffort | undefined
  }
): Effect.Effect<readonly ModelProfileWarning[], Error> =>
  Effect.gen(function* () {
    const models = yield* ownerRunnerModelsList(db, {
      workspaceId: input.owner.workspaceId,
      teamId: input.owner.teamId,
      userId: input.userId,
      now: input.now
    })

    const summary = models.harnesses.find(entry => entry.harness === input.harness)

    const warning = checkModelProfileAgainstSummary(
      {
        harness: input.harness,
        model: input.model,
        ...(input.effort === undefined ? undefined : { effort: input.effort })
      },
      summary
    )

    return warning === undefined ? [] : [warning]
  })

/** Lists effective active Model Profiles for an Owner. For a Team, Team Profiles shadow Workspace Profiles of the same name. */
export const listModelProfiles = (db: Reader, owner: ModelProfileOwner): Effect.Effect<ModelProfileList, Error> =>
  Effect.gen(function* () {
    const workspaceRows = yield* db
      .select()
      .from(modelProfiles)
      .where(
        and(
          eq(modelProfiles.workspaceId, owner.workspaceId),
          isNull(modelProfiles.teamId),
          isNull(modelProfiles.deletedAt)
        )
      )
      .orderBy(asc(modelProfiles.name))

    const teamRows =
      owner.teamId === undefined
        ? []
        : yield* db
            .select()
            .from(modelProfiles)
            .where(
              and(
                eq(modelProfiles.workspaceId, owner.workspaceId),
                eq(modelProfiles.teamId, owner.teamId),
                isNull(modelProfiles.deletedAt)
              )
            )
            .orderBy(asc(modelProfiles.name))

    const workspace = yield* Effect.forEach(workspaceRows, toModelProfile)
    const team = yield* Effect.forEach(teamRows, toModelProfile)

    return {
      workspaceId: owner.workspaceId,
      ...(owner.teamId === undefined ? undefined : { teamId: owner.teamId }),
      items: effectiveModelProfiles({ workspace, ...(owner.teamId === undefined ? undefined : { team }) })
    }
  })

/** Shows an active Model Profile by name for an Owner. For a Team, the Team's Profile shadows the Workspace's. */
export const showModelProfile = (
  db: Reader,
  owner: ModelProfileOwner,
  name: string
): Effect.Effect<ModelProfile, Error> =>
  Effect.gen(function* () {
    if (owner.teamId !== undefined) {
      const [teamRow] = yield* db
        .select()
        .from(modelProfiles)
        .where(
          and(
            eq(modelProfiles.workspaceId, owner.workspaceId),
            eq(modelProfiles.teamId, owner.teamId),
            eq(modelProfiles.name, name),
            isNull(modelProfiles.deletedAt)
          )
        )
        .limit(1)

      if (teamRow !== undefined) return yield* toModelProfile(teamRow)
    }

    const [workspaceRow] = yield* db
      .select()
      .from(modelProfiles)
      .where(
        and(
          eq(modelProfiles.workspaceId, owner.workspaceId),
          isNull(modelProfiles.teamId),
          eq(modelProfiles.name, name),
          isNull(modelProfiles.deletedAt)
        )
      )
      .limit(1)

    if (workspaceRow === undefined) return yield* new ApplicationNotFoundError(`Model Profile "${name}" not found`)

    return yield* toModelProfile(workspaceRow)
  })

/** Creates a Model Profile (or recreates a previously deleted one with a new revision) and validates it against Runners. */
export const createModelProfile = (
  db: KitmanDbValue,
  owner: ModelProfileOwner,
  input: {
    readonly name: string
    readonly harness: string
    readonly model: string
    readonly effort?: AgentEffort | undefined
    readonly contextWindow?: number | undefined
    readonly userId: string
    readonly now?: Date
  }
): Effect.Effect<ModelProfileSaved, Error> =>
  Effect.gen(function* () {
    const harness = yield* assertKnownHarness(input.harness)
    const now = input.now ?? (yield* currentDate)

    const saved = yield* db.transaction(tx =>
      Effect.gen(function* () {
        yield* lockModelChoiceConfig(tx, owner.workspaceId)

        let existing = (yield* tx
          .select()
          .from(modelProfiles)
          .where(and(ownerWhere(owner), eq(modelProfiles.name, input.name)))
          .limit(1)
          .for('update'))[0]

        let row: typeof modelProfiles.$inferSelect | undefined

        if (existing === undefined) {
          const [inserted] = yield* tx
            .insert(modelProfiles)
            .values({
              id: createId(),
              workspaceId: owner.workspaceId,
              teamId: owner.teamId ?? null,
              name: input.name,
              harness,
              model: input.model,
              effort: input.effort ?? null,
              contextWindow: input.contextWindow ?? null,
              revision: 1,
              createdBy: input.userId,
              createdAt: now,
              deletedAt: null
            })
            .onConflictDoNothing({
              target: [modelProfiles.workspaceId, modelProfiles.teamId, modelProfiles.name]
            })
            .returning()

          if (inserted !== undefined) row = inserted
          else {
            existing = (yield* tx
              .select()
              .from(modelProfiles)
              .where(and(ownerWhere(owner), eq(modelProfiles.name, input.name)))
              .limit(1)
              .for('update'))[0]

            if (existing === undefined)
              return yield* new ApplicationError('internal', 'Failed to persist Model Profile')
          }
        }

        if (row === undefined) {
          if (existing === undefined) return yield* new ApplicationError('internal', 'Failed to persist Model Profile')

          if (existing.deletedAt === null)
            return yield* new ApplicationError(
              'model_profile_name_taken',
              `Model Profile "${input.name}" already exists for this Owner.`
            )

          const [updated] = yield* tx
            .update(modelProfiles)
            .set({
              harness,
              model: input.model,
              effort: input.effort ?? null,
              contextWindow: input.contextWindow ?? null,
              revision: existing.revision + 1,
              createdBy: input.userId,
              createdAt: now,
              deletedAt: null
            })
            .where(eq(modelProfiles.id, existing.id))
            .returning()

          row = updated
        }

        if (row === undefined) return yield* new ApplicationError('internal', 'Failed to persist Model Profile')

        yield* tx.insert(modelProfileRevisions).values({
          id: createId(),
          profileId: row.id,
          workspaceId: owner.workspaceId,
          teamId: owner.teamId ?? null,
          name: input.name,
          revision: row.revision,
          action: 'created',
          harness,
          model: input.model,
          effort: input.effort ?? null,
          contextWindow: input.contextWindow ?? null,
          restoredFromRevision: null,
          createdBy: input.userId,
          createdAt: now
        })

        return yield* toModelProfile(row)
      })
    )

    const warnings = yield* validateAgainstRunners(db, {
      owner,
      userId: input.userId,
      now,
      harness: saved.harness,
      model: saved.model,
      effort: saved.effort
    })

    return { profile: saved, warnings }
  })

/** Updates an active Model Profile, writes a new immutable revision, and validates it against Runners. */
export const updateModelProfile = (
  db: KitmanDbValue,
  owner: ModelProfileOwner,
  name: string,
  input: {
    readonly harness?: string | undefined
    readonly model?: string | undefined
    readonly effort?: AgentEffort | null | undefined
    readonly contextWindow?: number | null | undefined
    readonly userId: string
    readonly now?: Date
  }
): Effect.Effect<ModelProfileSaved, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)

    const saved = yield* db.transaction(tx =>
      Effect.gen(function* () {
        yield* lockModelChoiceConfig(tx, owner.workspaceId)

        const [current] = yield* tx
          .select()
          .from(modelProfiles)
          .where(and(ownerWhere(owner), eq(modelProfiles.name, name), isNull(modelProfiles.deletedAt)))
          .limit(1)
          .for('update')

        if (current === undefined) return yield* new ApplicationNotFoundError(`Model Profile "${name}" not found`)

        const harness = yield* assertKnownHarness(input.harness ?? current.harness)
        const model = input.model ?? current.model
        const effort = input.effort === undefined ? current.effort : input.effort
        const contextWindow = input.contextWindow === undefined ? current.contextWindow : input.contextWindow
        const revision = current.revision + 1

        const [row] = yield* tx
          .update(modelProfiles)
          .set({
            harness,
            model,
            effort,
            contextWindow,
            revision,
            createdBy: input.userId,
            createdAt: now
          })
          .where(eq(modelProfiles.id, current.id))
          .returning()

        if (row === undefined) return yield* new ApplicationError('internal', 'Failed to update Model Profile')

        yield* tx.insert(modelProfileRevisions).values({
          id: createId(),
          profileId: current.id,
          workspaceId: owner.workspaceId,
          teamId: owner.teamId ?? null,
          name,
          revision,
          action: 'updated',
          harness,
          model,
          effort,
          contextWindow,
          restoredFromRevision: null,
          createdBy: input.userId,
          createdAt: now
        })

        return yield* toModelProfile(row)
      })
    )

    const warnings = yield* validateAgainstRunners(db, {
      owner,
      userId: input.userId,
      now,
      harness: saved.harness,
      model: saved.model,
      effort: saved.effort
    })

    return { profile: saved, warnings }
  })

/** Deletes an active Model Profile by writing a `deleted` revision and marking it deleted so prior revisions remain readable. */
export const deleteModelProfile = (
  db: KitmanDbValue,
  owner: ModelProfileOwner,
  name: string,
  input: { readonly userId: string; readonly now?: Date }
): Effect.Effect<ModelProfileDeleted, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)

    return yield* db.transaction(tx =>
      Effect.gen(function* () {
        yield* lockModelChoiceConfig(tx, owner.workspaceId)

        const [current] = yield* tx
          .select()
          .from(modelProfiles)
          .where(and(ownerWhere(owner), eq(modelProfiles.name, name), isNull(modelProfiles.deletedAt)))
          .limit(1)
          .for('update')

        if (current === undefined) return yield* new ApplicationNotFoundError(`Model Profile "${name}" not found`)

        const { shadowedRules } = yield* checkModelProfileDeleteAgainstRules(tx, owner, name)

        const revision = current.revision + 1

        yield* tx
          .update(modelProfiles)
          .set({
            revision,
            createdBy: input.userId,
            createdAt: now,
            deletedAt: now
          })
          .where(eq(modelProfiles.id, current.id))

        yield* tx.insert(modelProfileRevisions).values({
          id: createId(),
          profileId: current.id,
          workspaceId: owner.workspaceId,
          teamId: owner.teamId ?? null,
          name,
          revision,
          action: 'deleted',
          harness: current.harness,
          model: current.model,
          effort: current.effort,
          contextWindow: current.contextWindow,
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

/** Returns the immutable revision history for an Owner's Model Profile (including deleted Profiles). */
export const modelProfileHistory = (
  db: Reader,
  owner: ModelProfileOwner,
  name: string
): Effect.Effect<ModelProfileHistory, Error> =>
  Effect.gen(function* () {
    const [profile] = yield* db
      .select()
      .from(modelProfiles)
      .where(and(ownerWhere(owner), eq(modelProfiles.name, name)))
      .limit(1)

    if (profile === undefined) return yield* new ApplicationNotFoundError(`Model Profile "${name}" not found`)

    const rows = yield* db
      .select()
      .from(modelProfileRevisions)
      .where(eq(modelProfileRevisions.profileId, profile.id))
      .orderBy(asc(modelProfileRevisions.revision))

    const items = yield* Effect.forEach(rows, toModelProfileRevision)

    return {
      profileId: profile.id,
      owner: ownerOfRow(profile),
      name: profile.name,
      deleted: profile.deletedAt !== null,
      items
    }
  })

/** Restores an earlier revision of a Model Profile (even if currently deleted) by writing a new `restored` revision. */
export const restoreModelProfile = (
  db: KitmanDbValue,
  owner: ModelProfileOwner,
  name: string,
  input: { readonly revision: number; readonly userId: string; readonly now?: Date }
): Effect.Effect<ModelProfileSaved, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)

    const saved = yield* db.transaction(tx =>
      Effect.gen(function* () {
        yield* lockModelChoiceConfig(tx, owner.workspaceId)

        const [current] = yield* tx
          .select()
          .from(modelProfiles)
          .where(and(ownerWhere(owner), eq(modelProfiles.name, name)))
          .limit(1)
          .for('update')

        if (current === undefined) return yield* new ApplicationNotFoundError(`Model Profile "${name}" not found`)

        const [target] = yield* tx
          .select()
          .from(modelProfileRevisions)
          .where(
            and(eq(modelProfileRevisions.profileId, current.id), eq(modelProfileRevisions.revision, input.revision))
          )
          .limit(1)

        if (target === undefined)
          return yield* new ApplicationNotFoundError(`Revision ${input.revision} of Model Profile "${name}" not found`)

        if (target.action === 'deleted')
          return yield* new ApplicationError(
            'model_profile_revision_deleted',
            `Cannot restore deleted revision ${input.revision} of Model Profile "${name}".`
          )

        const harness = yield* assertKnownHarness(target.harness)
        const revision = current.revision + 1

        const [row] = yield* tx
          .update(modelProfiles)
          .set({
            harness,
            model: target.model,
            effort: target.effort,
            contextWindow: target.contextWindow,
            revision,
            createdBy: input.userId,
            createdAt: now,
            deletedAt: null
          })
          .where(eq(modelProfiles.id, current.id))
          .returning()

        if (row === undefined) return yield* new ApplicationError('internal', 'Failed to restore Model Profile')

        yield* tx.insert(modelProfileRevisions).values({
          id: createId(),
          profileId: current.id,
          workspaceId: owner.workspaceId,
          teamId: owner.teamId ?? null,
          name,
          revision,
          action: 'restored',
          harness,
          model: target.model,
          effort: target.effort,
          contextWindow: target.contextWindow,
          restoredFromRevision: target.revision,
          createdBy: input.userId,
          createdAt: now
        })

        return yield* toModelProfile(row)
      })
    )

    const warnings = yield* validateAgainstRunners(db, {
      owner,
      userId: input.userId,
      now,
      harness: saved.harness,
      model: saved.model,
      effort: saved.effort
    })

    return { profile: saved, warnings }
  })

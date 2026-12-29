import {
  repoBindings,
  runFiles,
  runs,
  runVerifications,
  stepAttemptCheckpoints,
  stepAttempts,
  workUnits
} from '@kitman/db'
import { and, desc, eq, exists, gte, inArray, isNotNull, isNull, lt, lte, ne, notExists, or, sql } from 'drizzle-orm'
import { alias, type AnyPgColumn } from 'drizzle-orm/pg-core'
import { conversationSessionName } from '@kitman/core/harness-session'
import { currentDate, toDate } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import { ApplicationNotFoundError } from './errors'
import type { Transaction } from './program-journal'
import { runnerServesRepository, runnerServesTeamRun } from './runner-eligibility'
import { markForDisposal } from './workspace-storage'

/** A Harness session as its file in the Harness's session location. */
export type CheckpointSession = { readonly harness: string; readonly id: string; readonly name: string }

export type StepCheckpoint = {
  /** The hidden ref on the forge, and the commit it holds. */
  readonly ref?: string
  readonly revision?: string
  /** The session, kept as one of the attempt's available checkpoint files. */
  readonly session?: CheckpointSession & { readonly fileId: string }
}

const settled = ['completed', 'failed', 'canceled'] as const

/** A failed or canceled Run can be resumed from its checkpoints, so they outlast its end by this long. */
const resumableForMs = 14 * 24 * 60 * 60 * 1000

/** Runs whose checkpoints nothing will read again: completed, or left unresumed past `resumableForMs`. */
const doneWithCheckpoints = Effect.map(currentDate, now =>
  or(
    eq(runs.status, 'completed'),
    and(inArray(runs.status, ['failed', 'canceled']), lt(runs.updatedAt, toDate(now.getTime() - resumableForMs)))
  )
)

/** Moves available checkpoint files to `removing` and queues their objects; their bytes are freed once deleted. */
const disposeSessions = (tx: Transaction, fileIds: readonly string[]) =>
  Effect.gen(function* () {
    if (fileIds.length === 0) return

    const removing = yield* tx
      .update(runFiles)
      .set({ status: 'removing', updatedAt: yield* currentDate })
      .where(and(inArray(runFiles.id, [...fileIds]), eq(runFiles.status, 'available')))
      .returning()

    yield* markForDisposal(
      tx,
      removing.map(file => ({
        workspaceId: file.workspaceId,
        objectKey: file.objectKey,
        bytes: file.byteSize,
        purpose: 'checkpoint' as const
      }))
    )
  })

/** Replaces the attempt's checkpoint; a session it no longer names goes. */
export const recordCheckpoint = (
  tx: Transaction,
  attempt: typeof stepAttempts.$inferSelect,
  checkpoint: StepCheckpoint,
  now: Date
) =>
  Effect.gen(function* () {
    const fileId = checkpoint.session?.fileId ?? null

    if (fileId !== null) {
      const [file] = yield* tx
        .select({ id: runFiles.id })
        .from(runFiles)
        .where(
          and(
            eq(runFiles.id, fileId),
            eq(runFiles.stepAttemptId, attempt.id),
            eq(runFiles.purpose, 'checkpoint'),
            eq(runFiles.status, 'available')
          )
        )

      if (file === undefined) return yield* new ApplicationNotFoundError('Checkpoint file not found')
    }

    const [previous] = yield* tx
      .select({ fileId: stepAttemptCheckpoints.sessionFileId })
      .from(stepAttemptCheckpoints)
      .where(eq(stepAttemptCheckpoints.stepAttemptId, attempt.id))

    const values = {
      ref: checkpoint.ref ?? null,
      revision: checkpoint.revision ?? null,
      harness: checkpoint.session?.harness ?? null,
      sessionId: checkpoint.session?.id ?? null,
      sessionName: checkpoint.session?.name ?? null,
      sessionFileId: fileId,
      updatedAt: now
    }

    yield* tx
      .insert(stepAttemptCheckpoints)
      .values({
        stepAttemptId: attempt.id,
        workspaceId: attempt.workspaceId,
        runId: attempt.runId,
        stepKey: attempt.stepKey,
        attempt: attempt.attempt,
        repoBindingId: attempt.repoBindingId,
        createdAt: now,
        ...values
      })
      .onConflictDoUpdate({ target: stepAttemptCheckpoints.stepAttemptId, set: values })

    if (previous?.fileId != null && previous.fileId !== fileId) yield* disposeSessions(tx, [previous.fileId])
  })

/**
 * Forgets the sessions the Step's checkpoints up to this attempt kept, and keeps their workspaces: a session that
 * ended in failure fails again when resumed, so the next attempt starts a new one. A stored conversation, which a
 * Harness such as Antigravity resumes from, is kept unless `conversations` is `'forget'`: redoing it costs every
 * request the failed attempt made.
 */
export const forgetFailedSessions = (
  tx: Transaction,
  attempt: typeof stepAttempts.$inferSelect,
  now: Date,
  conversations: 'keep' | 'forget' = 'keep'
) =>
  Effect.gen(function* () {
    const kept = and(
      eq(stepAttemptCheckpoints.runId, attempt.runId),
      eq(stepAttemptCheckpoints.stepKey, attempt.stepKey),
      lte(stepAttemptCheckpoints.attempt, attempt.attempt),
      isNotNull(stepAttemptCheckpoints.sessionFileId),
      conversations === 'forget'
        ? undefined
        : or(
            isNull(stepAttemptCheckpoints.sessionName),
            ne(stepAttemptCheckpoints.sessionName, conversationSessionName)
          )
    )

    const rows = yield* tx
      .select({ fileId: stepAttemptCheckpoints.sessionFileId })
      .from(stepAttemptCheckpoints)
      .where(kept)

    if (rows.length === 0) return

    yield* tx
      .update(stepAttemptCheckpoints)
      .set({ harness: null, sessionId: null, sessionName: null, sessionFileId: null, updatedAt: now })
      .where(kept)
    yield* disposeSessions(
      tx,
      rows.flatMap(row => (row.fileId === null ? [] : [row.fileId]))
    )
  })

/** The last checkpoint of the Step, by this attempt before it was parked or an earlier one, to continue from. */
export const resumePoint = (tx: Transaction, attempt: typeof stepAttempts.$inferSelect) =>
  Effect.gen(function* () {
    const finished = alias(stepAttempts, 'finished')

    const [last] = yield* tx
      .select({
        ref: stepAttemptCheckpoints.ref,
        revision: stepAttemptCheckpoints.revision,
        harness: stepAttemptCheckpoints.harness,
        sessionId: stepAttemptCheckpoints.sessionId,
        sessionName: stepAttemptCheckpoints.sessionName,
        file: { objectKey: runFiles.objectKey, contentType: runFiles.contentType, status: runFiles.status }
      })
      .from(stepAttemptCheckpoints)
      .leftJoin(runFiles, eq(runFiles.id, stepAttemptCheckpoints.sessionFileId))
      .where(
        and(
          eq(stepAttemptCheckpoints.runId, attempt.runId),
          eq(stepAttemptCheckpoints.stepKey, attempt.stepKey),
          // An attempt that finished left its work on the branch, past every checkpoint up to it.
          notExists(
            tx
              .select({ id: finished.id })
              .from(finished)
              .innerJoin(workUnits, eq(workUnits.id, finished.id))
              .where(
                and(
                  eq(finished.runId, attempt.runId),
                  eq(finished.stepKey, attempt.stepKey),
                  gte(finished.attempt, stepAttemptCheckpoints.attempt),
                  eq(workUnits.status, 'completed')
                )
              )
          ),
          or(
            lt(stepAttemptCheckpoints.attempt, attempt.attempt),
            and(
              eq(stepAttemptCheckpoints.attempt, attempt.attempt),
              or(isNotNull(stepAttemptCheckpoints.ref), eq(runFiles.status, 'available'))
            )
          )
        )
      )
      .orderBy(desc(stepAttemptCheckpoints.attempt))
      .limit(1)

    if (last === undefined) return undefined

    return {
      ...(last.ref === null || last.revision === null ? undefined : { ref: last.ref, revision: last.revision }),
      ...(last.harness === null ||
      last.sessionId === null ||
      last.sessionName === null ||
      last.file?.status !== 'available'
        ? undefined
        : {
            session: { harness: last.harness, id: last.sessionId, name: last.sessionName },
            sessionFile: { objectKey: last.file.objectKey, contentType: last.file.contentType }
          })
    }
  })

/**
 * Checkpoints of finished Team Runs Runner `runnerId` serves, still to be deleted. A judge may still run, and
 * checkpoint, after its Run settled; its checkpoint waits for the judge.
 */
const settledFor = (runnerId: string) =>
  Effect.map(doneWithCheckpoints, done =>
    and(
      runnerServesTeamRun(runnerId, { workspaceId: runs.workspaceId, teamId: runs.teamId, runId: runs.id }),
      done,
      inArray(stepAttempts.status, [...settled])
    )
  )

/** The finished work verifications held for a person, of the Runs `settledFor` lists. */
const settledHeldWorkFor = (runnerId: string) =>
  Effect.map(doneWithCheckpoints, done =>
    and(
      runnerServesTeamRun(runnerId, { workspaceId: runs.workspaceId, teamId: runs.teamId, runId: runs.id }),
      done,
      isNotNull(runVerifications.heldWorkJson),
      inArray(runVerifications.status, [...settled])
    )
  )

/** The `settledFor` checkpoints, and the refs of verifications' held work under their ids, with the repository each is on. */
export const settledCheckpoints = (db: KitmanDbValue, runnerId: string, limit: number) =>
  Effect.gen(function* () {
    const ofSteps = yield* db
      .select({
        stepAttemptId: stepAttemptCheckpoints.stepAttemptId,
        ref: stepAttemptCheckpoints.ref,
        repoBinding: repoBindings
      })
      .from(stepAttemptCheckpoints)
      .innerJoin(runs, eq(runs.id, stepAttemptCheckpoints.runId))
      .innerJoin(stepAttempts, eq(stepAttempts.id, stepAttemptCheckpoints.stepAttemptId))
      .leftJoin(repoBindings, eq(repoBindings.id, stepAttemptCheckpoints.repoBindingId))
      .where(yield* settledFor(runnerId))
      .limit(limit)

    if (ofSteps.length === limit) return ofSteps

    const ofVerifications = yield* db
      .select({
        stepAttemptId: runVerifications.id,
        ref: sql<string>`${runVerifications.heldWorkJson}->>'ref'`,
        repoBinding: repoBindings
      })
      .from(runVerifications)
      .innerJoin(runs, eq(runs.id, runVerifications.runId))
      .innerJoin(repoBindings, eq(repoBindings.id, runVerifications.repoBindingId))
      .where(yield* settledHeldWorkFor(runnerId))
      .limit(limit - ofSteps.length)

    return [...ofSteps, ...ofVerifications]
  })

/**
 * RepoBinding `repoBindingId` when Runner `runnerId` may serve it, and whether any of the `settledFor` checkpoints has
 * its ref there. One statement reads both, so a detach or a lost membership counts at once.
 */
export const servedRepository = (db: KitmanDbValue, runnerId: string, repoBindingId: string) =>
  Effect.gen(function* () {
    const settledRef = db
      .select({ stepAttemptId: stepAttemptCheckpoints.stepAttemptId })
      .from(stepAttemptCheckpoints)
      .innerJoin(runs, eq(runs.id, stepAttemptCheckpoints.runId))
      .innerJoin(stepAttempts, eq(stepAttempts.id, stepAttemptCheckpoints.stepAttemptId))
      .where(
        and(
          yield* settledFor(runnerId),
          eq(stepAttemptCheckpoints.repoBindingId, repoBindingId),
          isNotNull(stepAttemptCheckpoints.ref)
        )
      )

    const settledHeldWork = db
      .select({ id: runVerifications.id })
      .from(runVerifications)
      .innerJoin(runs, eq(runs.id, runVerifications.runId))
      .where(and(yield* settledHeldWorkFor(runnerId), eq(runVerifications.repoBindingId, repoBindingId)))

    const [served] = yield* db
      .select({
        repoBinding: repoBindings,
        hasSettledCheckpointRef: sql<boolean>`(${exists(settledRef)} OR ${exists(settledHeldWork)})`
      })
      .from(repoBindings)
      .where(and(eq(repoBindings.id, repoBindingId), runnerServesRepository(runnerId, repoBindings)))
      .limit(1)

    return served
  })

/** Holds while a checkpoint of any Run, settled or not, has its ref in the repository. */
export const hasCheckpointRef = (db: Pick<KitmanDbValue, 'select'>, repoBindingId: AnyPgColumn) =>
  or(
    exists(
      db
        .select({ stepAttemptId: stepAttemptCheckpoints.stepAttemptId })
        .from(stepAttemptCheckpoints)
        .where(and(eq(stepAttemptCheckpoints.repoBindingId, repoBindingId), isNotNull(stepAttemptCheckpoints.ref)))
    ),
    exists(
      db
        .select({ id: runVerifications.id })
        .from(runVerifications)
        .where(and(eq(runVerifications.repoBindingId, repoBindingId), isNotNull(runVerifications.heldWorkJson)))
    )
  )

/** Deletes settled Runs' checkpoints whose refs are gone, and marks their sessions' files for disposal. */
export const forgetCheckpoints = (db: KitmanDbValue, runnerId: string, stepAttemptIds: readonly string[]) =>
  stepAttemptIds.length === 0
    ? Effect.void
    : db.transaction(tx =>
        Effect.gen(function* () {
          yield* tx
            .update(runVerifications)
            .set({ heldWorkJson: null })
            .where(
              inArray(
                runVerifications.id,
                tx
                  .select({ id: runVerifications.id })
                  .from(runVerifications)
                  .innerJoin(runs, eq(runs.id, runVerifications.runId))
                  .where(and(yield* settledHeldWorkFor(runnerId), inArray(runVerifications.id, [...stepAttemptIds])))
              )
            )

          const rows = yield* tx
            .select({
              stepAttemptId: stepAttemptCheckpoints.stepAttemptId,
              fileId: stepAttemptCheckpoints.sessionFileId
            })
            .from(stepAttemptCheckpoints)
            .innerJoin(runs, eq(runs.id, stepAttemptCheckpoints.runId))
            .innerJoin(stepAttempts, eq(stepAttempts.id, stepAttemptCheckpoints.stepAttemptId))
            .where(and(yield* settledFor(runnerId), inArray(stepAttemptCheckpoints.stepAttemptId, [...stepAttemptIds])))

          if (rows.length === 0) return

          yield* tx.delete(stepAttemptCheckpoints).where(
            inArray(
              stepAttemptCheckpoints.stepAttemptId,
              rows.map(row => row.stepAttemptId)
            )
          )
          yield* disposeSessions(
            tx,
            rows.flatMap(row => (row.fileId === null ? [] : [row.fileId]))
          )
        })
      )

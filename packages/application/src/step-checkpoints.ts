import { repoBindings, runFiles, runs, stepAttemptCheckpoints, stepAttempts, workUnits } from '@kitman/db'
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, ne, notExists, or } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { conversationSessionName } from '@kitman/core/harness-session'
import { currentDate, toDate } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import { ApplicationNotFoundError } from './errors'
import type { Transaction } from './program-journal'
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
 * Checkpoints of these Teams' finished Runs, still to be deleted. A judge may still run, and checkpoint, after its Run
 * settled; its checkpoint waits for the judge.
 */
const settledOfTeams = (teamIds: readonly string[]) =>
  Effect.map(doneWithCheckpoints, done =>
    and(inArray(runs.teamId, [...teamIds]), done, inArray(stepAttempts.status, [...settled]))
  )

/** The `settledOfTeams` checkpoints, with the repository each ref is on. */
export const settledCheckpoints = (db: KitmanDbValue, teamIds: readonly string[], limit: number) =>
  teamIds.length === 0
    ? Effect.succeed([])
    : Effect.flatMap(settledOfTeams(teamIds), ofTeams =>
        db
          .select({
            stepAttemptId: stepAttemptCheckpoints.stepAttemptId,
            ref: stepAttemptCheckpoints.ref,
            repoBinding: repoBindings
          })
          .from(stepAttemptCheckpoints)
          .innerJoin(runs, eq(runs.id, stepAttemptCheckpoints.runId))
          .innerJoin(stepAttempts, eq(stepAttempts.id, stepAttemptCheckpoints.stepAttemptId))
          .leftJoin(repoBindings, eq(repoBindings.id, stepAttemptCheckpoints.repoBindingId))
          .where(ofTeams)
          .limit(limit)
      )

/** Whether any of the `settledOfTeams` checkpoints has its ref on RepoBinding `repoBindingId`. */
export const hasSettledCheckpointRef = (db: KitmanDbValue, teamIds: readonly string[], repoBindingId: string) =>
  teamIds.length === 0
    ? Effect.succeed(false)
    : Effect.gen(function* () {
        const found = yield* db
          .select({ stepAttemptId: stepAttemptCheckpoints.stepAttemptId })
          .from(stepAttemptCheckpoints)
          .innerJoin(runs, eq(runs.id, stepAttemptCheckpoints.runId))
          .innerJoin(stepAttempts, eq(stepAttempts.id, stepAttemptCheckpoints.stepAttemptId))
          .where(
            and(
              yield* settledOfTeams(teamIds),
              eq(stepAttemptCheckpoints.repoBindingId, repoBindingId),
              isNotNull(stepAttemptCheckpoints.ref)
            )
          )
          .limit(1)

        return found.length > 0
      })

/** Deletes settled Runs' checkpoints whose refs are gone, and marks their sessions' files for disposal. */
export const forgetCheckpoints = (db: KitmanDbValue, teamIds: readonly string[], stepAttemptIds: readonly string[]) =>
  stepAttemptIds.length === 0 || teamIds.length === 0
    ? Effect.void
    : db.transaction(tx =>
        Effect.gen(function* () {
          const done = yield* doneWithCheckpoints

          const rows = yield* tx
            .select({
              stepAttemptId: stepAttemptCheckpoints.stepAttemptId,
              fileId: stepAttemptCheckpoints.sessionFileId
            })
            .from(stepAttemptCheckpoints)
            .innerJoin(runs, eq(runs.id, stepAttemptCheckpoints.runId))
            .innerJoin(stepAttempts, eq(stepAttempts.id, stepAttemptCheckpoints.stepAttemptId))
            .where(
              and(
                inArray(runs.teamId, [...teamIds]),
                inArray(stepAttemptCheckpoints.stepAttemptId, [...stepAttemptIds]),
                done,
                inArray(stepAttempts.status, [...settled])
              )
            )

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

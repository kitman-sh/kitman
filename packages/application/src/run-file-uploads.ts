import { createId, LiveEventTypes } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { liveEventFanoutChannel, liveEvents, liveEventsCommitLock, runFiles } from '@kitman/db'
import { beforeCommit } from '@kitman/db/pg'
import { and, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'
import { ledgerPurpose, markForDisposal, releaseStorage } from './workspace-storage'

type RunFileRow = typeof runFiles.$inferSelect

const announcedStatuses = new Set<RunFileRow['status']>(['uploading', 'available', 'refused', 'rejected', 'removed'])

/** Tells the Run's live subscribers a file changed status; its name and bytes stay in its read. */
export const announceRunFile = (
  tx: Transaction,
  row: Pick<RunFileRow, 'id' | 'workspaceId' | 'teamId' | 'runId' | 'status' | 'purpose'>
) =>
  row.purpose === 'checkpoint' || !announcedStatuses.has(row.status)
    ? Effect.void
    : beforeCommit(
        Effect.gen(function* () {
          yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${liveEventsCommitLock}, 0))`)

          const announced = tx
            .insert(liveEvents)
            .values({
              id: createId(),
              workspaceId: row.workspaceId,
              ...(row.teamId === null ? undefined : { teamId: row.teamId }),
              type: LiveEventTypes.RunFileChanged,
              source: 'kitman.run_file',
              subject: `run:${row.runId}`,
              dataJson: {
                kind: 'run_file',
                operation: row.status === 'uploading' ? 'created' : 'status_changed',
                workspaceId: row.workspaceId,
                ...(row.teamId === null ? undefined : { teamId: row.teamId }),
                runId: row.runId,
                runFileId: row.id,
                status: row.status
              },
              invalidationKeys: [`run:${row.runId}`]
            })
            .returning({ id: liveEvents.id })

          yield* tx.execute(
            sql`with announced as ${announced}
                select pg_notify(${liveEventFanoutChannel}, json_build_object('eventId', announced.id, 'workspaceId', ${row.workspaceId}::text)::text)
                from announced`
          )
        }).pipe(Effect.orDie)
      )

/** Moves a Run's uploading files to `rejected`, frees their reservations and queues their objects. */
export const discardUploads = (
  tx: Transaction,
  where: { readonly runId: string; readonly fileId?: string },
  reason: 'discarded' | 'mismatch' = 'discarded'
) =>
  Effect.gen(function* () {
    const now = yield* currentDate

    const discarded = yield* tx
      .update(runFiles)
      .set({ status: 'rejected', reason, updatedAt: now })
      .where(
        and(
          eq(runFiles.runId, where.runId),
          eq(runFiles.status, 'uploading'),
          where.fileId === undefined ? undefined : eq(runFiles.id, where.fileId)
        )
      )
      .returning()

    yield* markForDisposal(
      tx,
      discarded.map(row => ({
        workspaceId: row.workspaceId,
        objectKey: row.objectKey,
        bytes: 0,
        purpose: ledgerPurpose(row.purpose),
        uploadId: row.uploadId
      }))
    )

    for (const row of discarded) {
      yield* releaseStorage(tx, {
        workspaceId: row.workspaceId,
        purpose: ledgerPurpose(row.purpose),
        bytes: row.byteSize
      })
      yield* announceRunFile(tx, row)
    }
  })

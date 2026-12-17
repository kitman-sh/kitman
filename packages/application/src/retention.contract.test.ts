import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { notifications, organizations, pushOutbox, runFiles, runs, workUnits } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { pruneSentPushes } from './push'
import { pruneExpiredRunFiles, pruneSettledWorkUnits } from './retention'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `retention-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const dayMs = 86_400_000

const triggerJson = {
  event: 'manual',
  eventId: 'evt-1',
  occurredAt: '2026-11-01T00:00:00.000Z',
  metadata: {}
}

const stateJson = {
  stepStates: [],
  resultMetadata: {}
}

contract('Retention helpers against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const runtime = ManagedRuntime.make(KitmanDbLive.pipe(Layer.provide(client)))

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb>) => Effect.promise(() => runtime.runPromise(effect))
  const withDb = <A, E>(use: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => run(KitmanDb.use(use))

  const createdRunIds: string[] = []
  const createdNotificationIds: string[] = []

  beforeAll(() =>
    runtime.runPromise(
      KitmanDb.use(db =>
        db
          .insert(organizations)
          .values({ id: workspaceId, name: 'Retention Test', slug: workspaceId, createdAt: toDate(wallClockMillis()) })
      )
    )
  )

  afterAll(() =>
    Effect.runPromise(
      Effect.ensuring(
        Effect.promise(() =>
          runtime.runPromise(
            KitmanDb.use(db =>
              Effect.gen(function* () {
                if (createdNotificationIds.length > 0)
                  yield* db.delete(notifications).where(inArray(notifications.id, createdNotificationIds))

                if (createdRunIds.length > 0) yield* db.delete(runs).where(inArray(runs.id, createdRunIds))
                yield* db.delete(organizations).where(eq(organizations.id, workspaceId))
              })
            )
          )
        ),
        Effect.promise(() => runtime.dispose())
      )
    )
  )

  it.live('prunes settled work units older than 14 days while keeping active and recent ones', () =>
    Effect.gen(function* () {
      const nowMs = wallClockMillis()
      const oldDate = toDate(nowMs - 20 * dayMs)
      const recentDate = toDate(nowMs - 2 * dayMs)

      const oldSettledRunId = `${id}-run-old-settled`
      const recentSettledRunId = `${id}-run-recent-settled`
      const runningRunId = `${id}-run-running`

      createdRunIds.push(oldSettledRunId, recentSettledRunId, runningRunId)

      const oldCompletedUnit = `${id}-wu-old-completed`
      const oldSuspendedUnit = `${id}-wu-old-suspended`
      const recentCompletedUnit = `${id}-wu-recent-completed`
      const runningSuspendedUnit = `${id}-wu-running-suspended`

      yield* withDb(db =>
        Effect.gen(function* () {
          yield* db.insert(runs).values([
            {
              id: oldSettledRunId,
              workspaceId,
              loopId: 'build',
              resourceVersion: 1,
              claimable: false,
              status: 'completed',
              triggerJson,
              stateJson,
              completedAt: oldDate,
              createdAt: oldDate,
              updatedAt: oldDate
            },
            {
              id: recentSettledRunId,
              workspaceId,
              loopId: 'build',
              resourceVersion: 1,
              claimable: false,
              status: 'completed',
              triggerJson,
              stateJson,
              completedAt: recentDate,
              createdAt: recentDate,
              updatedAt: recentDate
            },
            {
              id: runningRunId,
              workspaceId,
              loopId: 'build',
              resourceVersion: 1,
              claimable: false,
              status: 'running',
              triggerJson,
              stateJson,
              createdAt: oldDate,
              updatedAt: oldDate
            }
          ])

          yield* db.insert(workUnits).values([
            {
              id: oldCompletedUnit,
              workspaceId,
              runId: oldSettledRunId,
              kind: 'orchestration',
              status: 'completed',
              settledAt: oldDate,
              createdAt: oldDate,
              updatedAt: oldDate
            },
            {
              id: oldSuspendedUnit,
              workspaceId,
              runId: oldSettledRunId,
              kind: 'agent_step',
              status: 'suspended',
              settledAt: oldDate,
              createdAt: oldDate,
              updatedAt: oldDate
            },
            {
              id: recentCompletedUnit,
              workspaceId,
              runId: recentSettledRunId,
              kind: 'orchestration',
              status: 'completed',
              settledAt: recentDate,
              createdAt: recentDate,
              updatedAt: recentDate
            },
            {
              id: runningSuspendedUnit,
              workspaceId,
              runId: runningRunId,
              kind: 'orchestration',
              status: 'suspended',
              settledAt: oldDate,
              createdAt: oldDate,
              updatedAt: oldDate
            }
          ])
        })
      )

      const deleted = yield* run(pruneSettledWorkUnits({ batchSize: 1 }))

      expect(deleted).toBeGreaterThanOrEqual(2)

      const remaining = yield* withDb(db =>
        db
          .select({ id: workUnits.id })
          .from(workUnits)
          .where(inArray(workUnits.id, [oldCompletedUnit, oldSuspendedUnit, recentCompletedUnit, runningSuspendedUnit]))
      )

      expect(remaining.map(row => row.id).toSorted()).toEqual([recentCompletedUnit, runningSuspendedUnit].toSorted())
    })
  )

  it.live('prunes terminal run_files tombstones older than 30 days while keeping live and recent rows', () =>
    Effect.gen(function* () {
      const nowMs = wallClockMillis()
      const oldDate = toDate(nowMs - 45 * dayMs)
      const recentDate = toDate(nowMs - 5 * dayMs)

      const runId = `${id}-run-files`

      createdRunIds.push(runId)

      const oldRefused = `${id}-rf-old-refused`
      const oldRemoved = `${id}-rf-old-removed`
      const oldExpired = `${id}-rf-old-expired`
      const oldAvailable = `${id}-rf-old-available`
      const recentRefused = `${id}-rf-recent-refused`

      yield* withDb(db =>
        Effect.gen(function* () {
          yield* db.insert(runs).values({
            id: runId,
            workspaceId,
            loopId: 'build',
            resourceVersion: 1,
            claimable: false,
            status: 'completed',
            triggerJson,
            stateJson,
            completedAt: oldDate,
            createdAt: oldDate,
            updatedAt: oldDate
          })

          const file = (
            fileId: string,
            status: 'refused' | 'removed' | 'expired' | 'available',
            at: Date,
            removedAt: Date | null = null
          ) => ({
            id: fileId,
            workspaceId,
            runId,
            step: 'verify',
            madeBy: 'check' as const,
            name: `${fileId}.log`,
            contentType: 'text/plain',
            kind: 'text' as const,
            byteSize: 10,
            sha256: 'a'.repeat(64),
            status,
            removedAt,
            objectKey: `workspaces/${workspaceId}/runs/${runId}/files/${fileId}`,
            slotExpiresAt: at,
            createdAt: at,
            updatedAt: at
          })

          yield* db
            .insert(runFiles)
            .values([
              file(oldRefused, 'refused', oldDate),
              file(oldRemoved, 'removed', oldDate, oldDate),
              file(oldExpired, 'expired', oldDate, oldDate),
              file(oldAvailable, 'available', oldDate),
              file(recentRefused, 'refused', recentDate)
            ])
        })
      )

      const deleted = yield* run(pruneExpiredRunFiles({ batchSize: 2 }))

      expect(deleted).toBeGreaterThanOrEqual(3)

      const remaining = yield* withDb(db =>
        db
          .select({ id: runFiles.id })
          .from(runFiles)
          .where(inArray(runFiles.id, [oldRefused, oldRemoved, oldExpired, oldAvailable, recentRefused]))
      )

      expect(remaining.map(row => row.id).toSorted()).toEqual([oldAvailable, recentRefused].toSorted())
    })
  )

  it.live('prunes sent push_outbox rows older than 24 hours without removing unsent or recent rows', () =>
    Effect.gen(function* () {
      const nowMs = wallClockMillis()
      const oldSent = toDate(nowMs - 2 * dayMs)
      const recentSent = toDate(nowMs - 60_000)
      const dueAt = toDate(nowMs)

      const oldNotif = `${id}-notif-old`
      const recentNotif = `${id}-notif-recent`
      const pendingNotif = `${id}-notif-pending`

      createdNotificationIds.push(oldNotif, recentNotif, pendingNotif)

      yield* withDb(db =>
        Effect.gen(function* () {
          const notif = (notificationId: string) => ({
            id: notificationId,
            recipientUserId: 'user-1',
            workspaceId,
            kind: 'run_failed' as const,
            subjectKind: 'run' as const,
            subjectId: 'run-1',
            cause: notificationId,
            payloadJson: { loopTitle: 'Build', cause: 'failed' }
          })

          yield* db.insert(notifications).values([notif(oldNotif), notif(recentNotif), notif(pendingNotif)])

          yield* db.insert(pushOutbox).values([
            {
              notificationId: oldNotif,
              recipientUserId: 'user-1',
              kind: 'run_failed',
              subjectKind: 'run',
              subjectId: 'run-1',
              dueAt: oldSent,
              sentAt: oldSent
            },
            {
              notificationId: recentNotif,
              recipientUserId: 'user-1',
              kind: 'run_failed',
              subjectKind: 'run',
              subjectId: 'run-1',
              dueAt: recentSent,
              sentAt: recentSent
            },
            {
              notificationId: pendingNotif,
              recipientUserId: 'user-1',
              kind: 'run_failed',
              subjectKind: 'run',
              subjectId: 'run-1',
              dueAt,
              sentAt: null
            }
          ])
        })
      )

      const deleted = yield* run(pruneSentPushes)

      expect(deleted).toBeGreaterThanOrEqual(1)

      const remaining = yield* withDb(db =>
        db
          .select({ id: pushOutbox.notificationId })
          .from(pushOutbox)
          .where(inArray(pushOutbox.notificationId, [oldNotif, recentNotif, pendingNotif]))
      )

      expect(remaining.map(row => row.id).toSorted()).toEqual([recentNotif, pendingNotif].toSorted())
    })
  )
})

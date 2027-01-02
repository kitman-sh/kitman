import { toApiError } from '../http-error'
import { currentDate, parseDate, toDate, toIso, wallClockDate, wallClockMillis } from '@kitman/core/time'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TestFailure } from '@kitman/core/test-failure'
import * as RuntimeType from '@kitman/core/runtime-type'
import { createId } from '@kitman/core'
import { getProcessTelemetry } from '@kitman/core/observability'
import { LiveEventTypes, type LiveCursor, type LiveEvent, type LiveFrame, type LiveWebReplayResult } from '@kitman/core'
import { liveEvents, liveEventsCommitLock, notifications, organizations, teams } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Deferred from 'effect/Deferred'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import * as SqlError from 'effect/sql/SqlError'
import { and, eq, lt, sql } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from '@effect/vitest'
import { Db, DbLive } from '../infra/db'
import {
  createLiveEventFanoutRuntime,
  LiveEventFanoutNoop,
  LiveEventFanoutService,
  type LiveEventFanoutNotification,
  type LiveEventFanoutServiceValue
} from './live-event-fanout.service'
import {
  configureLiveEventServiceTestHooksForTests,
  LiveEventService,
  LiveEventServiceLive
} from './live-event.service'
import { taskLiveEvent } from './live-event-builder'
import { WorkspaceAccessService } from './workspace-access.service'

const postgresUrl = testPostgresUrl

const contract = postgresUrl === undefined ? describe.skip : describe

const runIdentity = createId()

const workspaceId = createId()

const actor = {
  actorType: 'human' as const,
  actorId: 'live-position-user',
  userId: 'live-position-user',
  workspaceId,
  activeWorkspaceId: workspaceId
}

function workspaceEvent(id: string, time = wallClockDate()): LiveEvent {
  return {
    id,
    specversion: '1.0',
    type: LiveEventTypes.SelectorChanged,
    source: `/workspaces/${workspaceId}`,
    time: time.toISOString(),
    datacontenttype: 'application/json',
    workspaceid: workspaceId,
    data: {
      kind: 'selector',
      operation: 'changed',
      workspaceId,
      selectorKind: 'workspace',
      authorized: true
    }
  }
}

function runEvent(id: string, operation: 'created' | 'status_changed' | 'updated' = 'created'): LiveEvent {
  return {
    id,
    specversion: '1.0',
    type: {
      created: LiveEventTypes.RunCreated,
      updated: LiveEventTypes.RunStepChanged,
      status_changed: LiveEventTypes.RunStatusChanged
    }[operation],
    source: `/workspaces/${workspaceId}/runs/${id}`,
    time: wallClockDate().toISOString(),
    datacontenttype: 'application/json',
    workspaceid: workspaceId,
    data: {
      kind: 'run',
      operation,
      workspaceId,
      runId: id,
      status: 'running',
      entityVersion: '1'
    }
  }
}

/** The types nothing in Kitman writes. A new type is written, so it belongs in `writtenData`. */
const unwritten = [
  'TaskDependencyCreated',
  'TaskQuestionPosted',
  'RunEventCreated',
  'RunMessageCreated',
  'RunResultRecorded',
  'RunnerReplicaUpdated',
  'RunnerWorkUnitCreated',
  'RunnerWorkUnitLeaseChanged',
  'RunnerWorkUnitStatusChanged',
  'RunnerWorkUnitHeartbeatRecorded',
  'AccessChanged',
  'LoopCreated',
  'LoopUpdated',
  'LoopStatusChanged',
  'RunCreated',
  'LoopChangeCreated',
  'LoopChangeUpdated',
  'ApprovalRequested',
  'ApprovalResolved',
  'ChangeRequestCreated',
  'ChangeRequestReviewSubmitted',
  'McpBridgeResourceUpdated',
  'McpBridgeToolCalled',
  'A2aBridgeTaskStatusUpdated',
  'A2aBridgeArtifactUpdated'
] as const

const taskData = { kind: 'task', workspaceId, taskId: 'task-1', entityVersion: '1' }

const runData = { kind: 'run', workspaceId, runId: 'run-1' }

const runnerData = { kind: 'runner', workspaceId, runnerId: 'runner-1', status: 'online', health: 'healthy' }

const replicaData = { ...runnerData, kind: 'runner_replica', runnerReplicaId: 'replica-1' }

const memoryData = { memoryId: 'memory-1', from: 'proposed', to: 'accepted', scopeType: 'team', scopeId: 'team-1' }

const notificationData = {
  kind: 'notification',
  workspaceId,
  notificationId: 'notification-1',
  notificationKind: 'question_waiting'
}

/** What each type is written with: the event builder's input, or with an `operation` the stored data itself. */
const writtenData: Record<Exclude<keyof typeof LiveEventTypes, (typeof unwritten)[number]>, LiveEvent['data']> = {
  TaskCreated: { ...taskData, operation: 'created' },
  TaskUpdated: { ...taskData, operation: 'updated', changedFields: ['priority'] },
  TaskStatusChanged: { ...taskData, operation: 'status_changed', from: 'state-1', to: 'state-2' },
  TaskMemberChanged: { changedFields: ['members'] },
  TaskThreadEntryCreated: { threadEntryId: 'entry-1', kind: 'note' },
  TaskThreadReactionChanged: { threadEntryId: 'entry-1', reaction: 'thumbs_up' },
  TaskAnswerPosted: { questionId: 'question-1', runId: 'run-1', status: 'answered' },
  SessionCreated: { sessionId: 'session-1', status: 'active' },
  SessionUpdateCreated: { sessionUpdateId: 'update-1', threadEntryId: 'entry-1', kind: 'progress' },
  SessionEnded: { sessionId: 'session-1', status: 'ended' },
  RunnerCreated: { ...runnerData, operation: 'created' },
  RunnerUpdated: { ...runnerData, operation: 'updated' },
  RunnerStatusChanged: { ...runnerData, operation: 'status_changed' },
  RunnerHeartbeatRecorded: { ...runnerData, operation: 'heartbeat' },
  RunnerReplicaCreated: { ...replicaData, operation: 'created' },
  RunnerReplicaStatusChanged: { ...replicaData, operation: 'status_changed' },
  RunnerReplicaHeartbeatRecorded: { ...replicaData, operation: 'heartbeat' },
  SelectorChanged: {
    kind: 'selector',
    operation: 'changed',
    workspaceId,
    selectorKind: 'workspace',
    authorized: true,
    reason: 'Following changed.'
  },
  MemoryProposed: { ...memoryData, status: 'proposed', confidence: 'medium' },
  MemoryAccepted: memoryData,
  MemoryRejected: { ...memoryData, to: 'rejected' },
  MemoryDeprecated: { ...memoryData, from: 'accepted', to: 'deprecated' },
  ContextPackCreated: { contextPackId: 'pack-1', mode: 'execution', includedKitCount: 1 },
  ContextPackInvalidated: { contextPackId: 'pack-1', mode: 'execution', reason: 'task_changed' },
  RunStatusChanged: { ...runData, operation: 'status_changed', status: 'running' },
  RunStepChanged: { ...runData, operation: 'updated', status: 'running', stepKey: 'build' },
  RunSessionUpdateCreated: { ...runData, operation: 'created', stepAttemptId: 'attempt-1', stepKey: 'build' },
  RunTranscriptAppended: { ...runData, operation: 'created', stepAttemptId: 'attempt-1', sequence: 3 },
  RunFileChanged: { ...runData, kind: 'run_file', operation: 'created', runFileId: 'file-1', status: 'uploading' },
  TaskAssetCreated: { assetId: 'asset-1', status: 'pending' },
  TaskAssetAvailable: { assetId: 'asset-1', status: 'available' },
  TaskAssetDeleted: { assetId: 'asset-1', status: 'deleted' },
  TaskLinkCreated: { linkId: 'link-1', kind: 'change_request', provider: 'github', externalId: '7' },
  TaskLinkDeleted: { linkId: 'link-1', kind: 'change_request' },
  ChangeRequestOpened: { changeRequestId: 'change-1' },
  ChangeRequestUpdated: { changeRequestId: 'change-1' },
  ChangeRequestReadyForReview: { changeRequestId: 'change-1' },
  ChangeRequestChecksChanged: { changeRequestId: 'change-1' },
  ChangeRequestMerged: { changeRequestId: 'change-1' },
  ChangeRequestReviewRecorded: { changeRequestId: 'change-1', changeRequestReviewId: 'review-1', outcome: 'approved' },
  NotificationCreated: { ...notificationData, operation: 'created' },
  NotificationUpdated: { ...notificationData, operation: 'updated' },
  TaskTypesChanged: { kind: 'task_types', operation: 'updated', workspaceId },
  TaskDeliveryChanged: { kind: 'task_delivery', operation: 'updated', workspaceId },
  TaskSettingsChanged: { kind: 'task_settings', operation: 'updated', workspaceId, resource: 'projects' },
  DecisionAskerWriting: {
    kind: 'decision_asker_writing',
    operation: 'changed',
    workspaceId,
    decision: { ref: 'question', id: 'question-1' },
    state: 'started'
  },
  DecisionMessageCreated: {
    kind: 'decision_message',
    operation: 'message_created',
    workspaceId,
    decision: { ref: 'question', id: 'question-1' },
    messageId: 'message-1'
  },
  DecisionInboxChanged: {
    kind: 'decision_inbox',
    operation: 'changed',
    workspaceId
  },
  PairingReported: { kind: 'pairing', operation: 'step_changed', workspaceId, pairingId: 'pairing-1' }
}

const databaseLayer = DbLive.pipe(
  Layer.provide(kitmanPgClientLayer({ url: Redacted.make(postgresUrl ?? 'postgres://unused') }))
)

const fanoutClientConfig = { connectionString: postgresUrl ?? 'postgres://unused' }

contract('LiveEventService real PostgreSQL ordering and retention', () => {
  let workspaceRole: 'owner' | 'member' = 'owner'

  const accessLayer = Layer.succeed(
    WorkspaceAccessService,
    WorkspaceAccessService.of({
      requireWorkspaceMember: () => Effect.succeed({ workspaceRole })
    })
  )

  const serviceLayer = LiveEventServiceLive.pipe(
    Layer.provide(Layer.merge(databaseLayer, Layer.merge(accessLayer, LiveEventFanoutNoop)))
  )

  const runtime = ManagedRuntime.make(serviceLayer)
  const dbRuntime = ManagedRuntime.make(databaseLayer)

  const cleanupFixture = Effect.gen(function* () {
    const db = yield* Db
    // Other suites share this database, and a live cursor names a row's position, so the rows are retired, not deleted.
    yield* db.delete(liveEvents).where(and(eq(liveEvents.workspaceId, workspaceId), lt(liveEvents.commitPosition, 0n)))
    yield* db
      .update(liveEvents)
      .set({ id: sql`${liveEvents.id} || '-retired-' || ${createId()}`, workspaceId: `retired-${workspaceId}` })
      .where(eq(liveEvents.workspaceId, workspaceId))
    yield* db.delete(notifications).where(eq(notifications.workspaceId, workspaceId))
    yield* db.delete(teams).where(eq(teams.organizationId, workspaceId))
    yield* db.delete(teams).where(eq(teams.organizationId, workspaceId))
    yield* db.delete(organizations).where(eq(organizations.id, workspaceId))
  })

  beforeEach(() => {
    workspaceRole = 'owner'

    return dbRuntime.runPromise(
      Effect.gen(function* () {
        yield* cleanupFixture
        const db = yield* Db
        const now = yield* currentDate
        yield* db.insert(organizations).values({
          id: workspaceId,
          name: 'Live event workspace',
          slug: `live-event-${runIdentity}`,
          createdAt: now
        })
        yield* db.insert(teams).values(
          ['private-team', `team-${runIdentity}`, `private-team-${runIdentity}`].map(id => ({
            id,
            organizationId: workspaceId,
            name: id,
            createdAt: now,
            updatedAt: now
          }))
        )
      })
    )
  })

  it.live('refuses an event whose Task is not in its Workspace, and stores nothing', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => runtime.runPromise(LiveEventService))
      const id = `foreign-task-${createId()}`

      const refused = yield* Effect.promise(() =>
        runtime.runPromise(Effect.flip(service.append({ ...workspaceEvent(id), taskid: `missing-${createId()}` })))
      )

      expect(refused.message).toBe('Live event task scope is invalid')

      const rows = yield* Effect.promise(() =>
        dbRuntime.runPromise(
          Effect.flatMap(Db, db => db.select({ id: liveEvents.id }).from(liveEvents).where(eq(liveEvents.id, id)))
        )
      )

      expect(rows).toEqual([])
    })
  )

  it.live('gives cursors in commit order without blocking on a writer whose work is still open', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => runtime.runPromise(LiveEventService))

      const releaseFirst = promiseGate()
      const firstAppended = promiseGate()

      const first = runtime.runPromise(
        service.withTransaction(({ append }) =>
          Effect.gen(function* () {
            yield* append(workspaceEvent('concurrent-a'))
            firstAppended.resolve()
            yield* Effect.tryPromise({ try: () => releaseFirst.promise, catch: toApiError })
          })
        )
      )

      yield* Effect.promise(() => firstAppended.promise)

      let secondFinished = false

      const second = runtime
        .runPromise(service.withTransaction(({ append }) => append(workspaceEvent('concurrent-b'))))
        .then(() => {
          secondFinished = true
        })

      // The open transaction has only queued its event, so it holds no commit lock yet.
      yield* Effect.promise(() => second)
      expect(secondFinished).toBe(true)

      releaseFirst.resolve()
      yield* Effect.promise(() => Promise.all([first, second]))

      const rows = yield* Effect.promise(() =>
        dbRuntime.runPromise(
          Effect.gen(function* () {
            const db = yield* Db

            return yield* db
              .select({ id: liveEvents.id, commitPosition: liveEvents.commitPosition })
              .from(liveEvents)
              .where(eq(liveEvents.workspaceId, workspaceId))
          })
        )
      )

      const positions = new Map(rows.map(row => [row.id, row.commitPosition]))
      expect(positions.get('concurrent-a')).toBeDefined()
      expect(positions.get('concurrent-b')).toBeDefined()
      const firstPosition = positions.get('concurrent-a')
      const secondPosition = positions.get('concurrent-b')

      if (firstPosition === undefined || secondPosition === undefined)
        throw new Error('Expected concurrent event positions')
      expect(secondPosition < firstPosition).toBe(true)
    })
  )

  it.live('orders a trigger-written live event behind an open live_events writer', () =>
    Effect.gen(function* () {
      const releaseFirst = promiseGate()
      const firstAppended = promiseGate()

      // A writer that has written its event and not yet committed holds the commit lock.
      const first = dbRuntime.runPromise(
        Effect.flatMap(Db, db =>
          db.transaction(tx =>
            Effect.gen(function* () {
              yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${liveEventsCommitLock}, 0))`)
              yield* tx.insert(liveEvents).values({
                id: 'before-trigger',
                workspaceId,
                type: LiveEventTypes.SelectorChanged,
                source: `/workspaces/${workspaceId}`,
                dataJson: {
                  kind: 'selector',
                  operation: 'changed',
                  workspaceId,
                  selectorKind: 'workspace',
                  authorized: true
                }
              })
              firstAppended.resolve()
              yield* Effect.tryPromise({ try: () => releaseFirst.promise, catch: toApiError })
            })
          )
        )
      )

      yield* Effect.promise(() => firstAppended.promise)
      let noticeInserted = false

      const notice = dbRuntime
        .runPromise(
          Effect.flatMap(Db, db =>
            db.insert(notifications).values({
              id: createId(),
              recipientUserId: actor.userId,
              workspaceId,
              kind: 'question_waiting',
              subjectKind: 'run',
              subjectId: 'run-1',
              cause: 'run-1:ask/order',
              payloadJson: { loopTitle: 'Hello', cause: 'order' }
            })
          )
        )
        .then(() => {
          noticeInserted = true
        })

      // Without the commit lock the trigger's event commits first with a later cursor, and a client
      // that acked past it never receives the earlier writer's event.
      yield* Effect.sleep('100 millis')
      expect(noticeInserted).toBe(false)
      releaseFirst.resolve()
      yield* Effect.promise(() => Promise.all([first, notice]))
    })
  )

  it.live('records the commit-to-acknowledgement lag of an acknowledged event', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => runtime.runPromise(LiveEventService))
      const scope = { kind: 'workspace' as const, workspaceId }
      const frames: LiveFrame[] = []

      const lagSamples = () =>
        getProcessTelemetry('kitman-api')
          .snapshot()
          .metrics.series.filter(
            series => series.name === 'projection_lag_seconds' && series.labels.projection === 'live_web_ack'
          ).length

      const subscription = yield* Effect.promise(() =>
        runtime.runPromise(
          service.subscribeWeb?.(
            actor,
            { scope },
            {
              deliverFrame: frame => {
                frames.push(frame)
              }
            }
          ) ?? Effect.fail(new TestFailure({ message: 'web subscribe is unavailable' }))
        )
      )

      const ack = (cursor: LiveCursor, frameSequence: number) =>
        Effect.promise(() =>
          runtime.runPromise(
            service.ackWeb?.(actor, { scope, subscriptionId: subscription.subscriptionId, cursor, frameSequence }) ??
              Effect.fail(new TestFailure({ message: 'web ack is unavailable' }))
          )
        )

      const replayComplete = subscription.frames.at(-1)

      if (replayComplete?.kind !== 'replay_complete')
        return yield* new TestFailure({ message: 'Expected replay_complete frame' })
      yield* ack(replayComplete.scannedThrough, replayComplete.sequence)
      const eventId = createId()
      yield* Effect.promise(() => runtime.runPromise(service.append(workspaceEvent(eventId))))

      // Other Workspaces' events can bring a watermark before this one's event; it is the one after it that covers it.
      const watermarkAfterEvent = () =>
        frames
          .slice(
            frames.findIndex(frame => frame.kind === 'live_event' && frame.event.id === eventId) + 1 || frames.length
          )
          .find(frame => frame.kind === 'live_watermark')

      yield* waitFor(() => watermarkAfterEvent() !== undefined)
      const watermark = watermarkAfterEvent()

      if (watermark?.kind !== 'live_watermark')
        return yield* new TestFailure({ message: 'Expected a live_watermark frame after the event' })
      // The client acknowledges the event with the watermark after it.
      yield* ack(watermark.scannedThrough, watermark.sequence)
      expect(lagSamples()).toBeGreaterThan(0)
      yield* Effect.promise(() => runtime.runPromise(subscription.dispose()))
    })
  )

  it.effect('rolls back Run event and commit position together', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => runtime.runPromise(LiveEventService))

      yield* Effect.promise(() =>
        expect(
          runtime.runPromise(
            service.withTransaction(({ append }) =>
              Effect.gen(function* () {
                yield* append(runEvent('run-rollback'))

                return yield* new TestFailure({ message: 'force loop rollback' })
              })
            )
          )
        ).rejects.toThrow('force loop rollback')
      )

      const rows = yield* Effect.promise(() =>
        dbRuntime.runPromise(
          Effect.gen(function* () {
            const db = yield* Db

            return yield* db.select().from(liveEvents).where(eq(liveEvents.workspaceId, workspaceId))
          })
        )
      )

      expect(rows).toEqual([])
    })
  )

  it.effect('rolls back event and position visibility together', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => runtime.runPromise(LiveEventService))

      yield* Effect.promise(() =>
        expect(
          runtime.runPromise(
            service.withTransaction(({ append }) =>
              Effect.gen(function* () {
                yield* append(workspaceEvent('rolled-back'))

                return yield* new TestFailure({ message: 'force rollback' })
              })
            )
          )
        ).rejects.toThrow('force rollback')
      )

      const committed = yield* Effect.promise(() =>
        runtime.runPromise(service.append(workspaceEvent('after-rollback')))
      )

      const rows = yield* Effect.promise(() =>
        dbRuntime.runPromise(
          Effect.gen(function* () {
            const db = yield* Db

            return yield* db.select().from(liveEvents).where(eq(liveEvents.workspaceId, workspaceId))
          })
        )
      )

      expect(rows.map(row => row.id)).toEqual(['after-rollback'])
      expect(committed.cursor).toEqual(expect.any(String))
    })
  )

  it.effect('writes only the committing attempt’s events when Postgres reruns a deadlock victim', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => runtime.runPromise(LiveEventService))
      let attempt = 0

      yield* Effect.promise(() =>
        runtime.runPromise(
          service.withTransaction(({ append }) =>
            Effect.gen(function* () {
              attempt += 1
              yield* append(workspaceEvent(`event-attempt-${attempt}`))

              if (attempt === 1)
                return yield* new SqlError.SqlError({ reason: new SqlError.DeadlockError({ cause: 'forced' }) })
            })
          )
        )
      )

      const rows = yield* Effect.promise(() =>
        dbRuntime.runPromise(
          Effect.gen(function* () {
            const db = yield* Db

            return yield* db.select().from(liveEvents).where(eq(liveEvents.workspaceId, workspaceId))
          })
        )
      )

      expect(rows.map(row => row.id)).toEqual(['event-attempt-2'])
    })
  )

  it.live('applies the live cursor migration idempotently in a temporary PostgreSQL schema', () =>
    Effect.gen(function* () {
      const schemaName = `live_migration_${runIdentity.replaceAll('-', '_')}`
      const quotedSchema = `"${schemaName}"`

      const migration = yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path

        return yield* fs.readFileString(
          yield* path.fromFileUrl(
            new URL(
              '../../../../packages/db/drizzle/20260714000000_live_commit_positions/migration.sql',
              import.meta.url
            )
          )
        )
      }).pipe(Effect.provide(BunServices.layer))

      // Prepared statements hold one command each; this file's statements end at line ends.
      const migrationStatements = migration.split(/;\s*$/m).filter(statement => statement.trim() !== '')

      const db = yield* Effect.promise(() => dbRuntime.runPromise(Db))

      yield* Effect.promise(() => dbRuntime.runPromise(db.execute(sql.raw(`create schema ${quotedSchema}`))))

      yield* Effect.asVoid(
        Effect.promise(() =>
          dbRuntime.runPromise(
            db.transaction(tx =>
              Effect.gen(function* () {
                yield* tx.execute(sql.raw(`set local search_path to ${quotedSchema}`))
                yield* tx.execute(
                  sql.raw(
                    'create table "live_events" ("id" text primary key, "created_at" timestamp default now() not null)'
                  )
                )
                yield* tx.execute(
                  sql.raw(
                    'insert into "live_events" ("id", "created_at") values (\'legacy-event\', \'2026-07-01T00:00:00Z\')'
                  )
                )

                for (const statement of [...migrationStatements, ...migrationStatements])
                  yield* tx.execute(sql.raw(statement))

                const columns = queryRows<{ column_name: string; is_nullable: string; column_default: string | null }>(
                  yield* tx.execute(
                    sql.raw(
                      "select column_name, is_nullable, column_default from information_schema.columns where table_schema = current_schema() and table_name = 'live_events' and column_name in ('commit_position', 'committed_at') order by column_name"
                    )
                  )
                )

                expect(columns).toEqual([
                  expect.objectContaining({ column_name: 'commit_position', is_nullable: 'NO' }),
                  expect.objectContaining({ column_name: 'committed_at', is_nullable: 'NO' })
                ])
                expect(columns[0]?.column_default ?? columns[1]?.column_default).toContain('nextval')
                expect(columns[1]?.column_default ?? columns[0]?.column_default).toContain('clock_timestamp()')

                const indexes = queryRows<{ indexname: string }>(
                  yield* tx.execute(
                    sql.raw(
                      "select indexname from pg_indexes where schemaname = current_schema() and tablename = 'live_events'"
                    )
                  )
                )

                expect(indexes.map(index => index.indexname)).toContain('live_events_commit_position_uidx')

                const sequences = queryRows<{ sequence_name: string }>(
                  yield* tx.execute(
                    sql.raw(
                      'select sequence_name from information_schema.sequences where sequence_schema = current_schema()'
                    )
                  )
                )

                expect(sequences.map(sequence => sequence.sequence_name)).toContain('live_events_commit_position_seq')

                yield* tx.execute(sql.raw('insert into "live_events" ("id") values (\'next-event\')'))

                const rows = queryRows<{ id: string; commit_position: bigint; committed_at: Date }>(
                  yield* tx.execute(
                    sql.raw('select id, commit_position, committed_at from "live_events" order by commit_position')
                  )
                )

                expect(rows.map(row => row.id)).toEqual(['legacy-event', 'next-event'])
                expect(String(rows[0]?.commit_position)).toBe('-1')
                expect(String(rows[1]?.commit_position)).toBe('1')
                expect(rows.every(row => row.committed_at !== null)).toBe(true)
              })
            )
          )
        )
      ).pipe(
        Effect.ensuring(
          Effect.asVoid(
            Effect.promise(() => dbRuntime.runPromise(db.execute(sql.raw(`drop schema ${quotedSchema} cascade`))))
          )
        )
      )
    })
  )

  it.effect('keeps migrated negative rows in legacy replay but outside framed replay from zero', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => runtime.runPromise(LiveEventService))

      yield* Effect.promise(() =>
        dbRuntime.runPromise(
          Effect.gen(function* () {
            const db = yield* Db
            const { data, ...event } = workspaceEvent('migrated-negative-boundary')

            yield* db.insert(liveEvents).values({
              id: event.id,
              workspaceId,
              type: event.type,
              source: event.source,
              dataJson: data,
              commitPosition: -1n,
              createdAt: yield* currentDate
            })
          })
        )
      )

      const legacy = yield* Effect.promise(() =>
        runtime.runPromise(service.replay(actor, { scope: { kind: 'workspace', workspaceId } }))
      )

      expect(legacy.map(event => event.id)).toEqual(['migrated-negative-boundary'])
      expect(legacy[0]).not.toHaveProperty('cursor')

      const framed = yield* Effect.promise(() =>
        runtime.runPromise(
          service.replayWeb?.(actor, { scope: { kind: 'workspace', workspaceId } }) ??
            Effect.fail(new TestFailure({ message: 'web replay is unavailable' }))
        )
      )

      expect(framed.events).toEqual([])
    })
  )

  it.effect('returns CURSOR_EXPIRED for a cursor older than seven-day retention', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => runtime.runPromise(LiveEventService))

      const committedAt = toDate(wallClockMillis() - 8 * 24 * 60 * 60 * 1_000)
      const old = yield* Effect.promise(() => runtime.runPromise(service.append(workspaceEvent('retained-too-long'))))
      yield* Effect.promise(() =>
        dbRuntime.runPromise(
          Effect.gen(function* () {
            const db = yield* Db
            yield* db.update(liveEvents).set({ committedAt }).where(eq(liveEvents.id, old.id))
          })
        )
      )
      yield* Effect.promise(() => runtime.runPromise(service.append(workspaceEvent('retention-head'))))

      yield* Effect.promise(() =>
        expect(
          runtime.runPromise(
            service.replayWeb?.(actor, {
              scope: { kind: 'workspace', workspaceId },
              ...(old.cursor === undefined ? undefined : { afterCursor: old.cursor })
            }) ?? Effect.fail(new TestFailure({ message: 'web replay is unavailable' }))
          )
        ).rejects.toMatchObject({ code: 'CURSOR_EXPIRED' })
      )
    })
  )

  it.live('proves registration-before-replay with a second PostgreSQL service runtime', () =>
    Effect.gen(function* () {
      const entered = promiseGate()
      const release = promiseGate()

      const restoreHook = configureLiveEventServiceTestHooksForTests({
        afterWebRegistrationBeforeReplay: () => {
          entered.resolve()

          return release.promise
        }
      })

      const handlers = new Set<(notification: LiveEventFanoutNotification) => Effect.Effect<void, Error>>()

      const relay = LiveEventFanoutService.of({
        notify: event =>
          Effect.forEach([...handlers], handler => handler({ eventId: event.id, workspaceId: event.workspaceid }), {
            concurrency: 1
          }).pipe(Effect.asVoid),
        notifyMany: events =>
          Effect.forEach(
            events,
            event =>
              Effect.forEach([...handlers], handler => handler({ eventId: event.id, workspaceId: event.workspaceid }), {
                concurrency: 1
              }),
            { concurrency: 1 }
          ).pipe(Effect.asVoid),
        subscribe: handler =>
          Effect.sync(() => {
            handlers.add(handler)

            return { dispose: () => Effect.sync(() => handlers.delete(handler)).pipe(Effect.asVoid) }
          }),
        subscribeLifecycle: () => Effect.succeed({ dispose: () => Effect.void }),
        subscribePresence: () => Effect.succeed({ dispose: () => Effect.void }),
        notifyPresence: () => Effect.void,
        status: Effect.succeed({
          listen: 'disconnected',
          read: 'ready',
          reconnectAttempt: 0,
          pendingDispatches: 0,
          inFlightHandlers: 0,
          droppedDispatches: 0,
          presence: 'ready'
        })
      })

      const relayLayer = Layer.succeed(LiveEventFanoutService, relay)

      const firstRuntime = ManagedRuntime.make(
        LiveEventServiceLive.pipe(Layer.provide(Layer.merge(databaseLayer, Layer.merge(accessLayer, relayLayer))))
      )

      const secondRuntime = ManagedRuntime.make(
        LiveEventServiceLive.pipe(Layer.provide(Layer.merge(databaseLayer, Layer.merge(accessLayer, relayLayer))))
      )

      yield* Effect.gen(function* () {
        const firstService = yield* Effect.promise(() => firstRuntime.runPromise(LiveEventService))

        const secondService = yield* Effect.promise(() => secondRuntime.runPromise(LiveEventService))

        const snapshot = yield* Effect.promise(() =>
          secondRuntime.runPromise(secondService.append(workspaceEvent('snapshot-for-gate')))
        )

        const delivered: string[] = []

        const subscriptionPromise = firstRuntime.runPromise(
          firstService.subscribeWeb?.(
            actor,
            {
              scope: { kind: 'workspace', workspaceId },
              ...(snapshot.cursor === undefined ? undefined : { afterCursor: snapshot.cursor })
            },
            {
              deliverFrame: frame => {
                delivered.push(frame.kind === 'live_event' ? `event:${frame.event.id}` : frame.kind)
              }
            }
          ) ?? Effect.fail(new TestFailure({ message: 'web subscribe is unavailable' }))
        )

        yield* Effect.promise(() => entered.promise)

        const boundary = yield* Effect.promise(() =>
          secondRuntime.runPromise(secondService.append(workspaceEvent('gated-boundary')))
        )

        release.resolve()
        const subscription = yield* Effect.promise(() => subscriptionPromise)
        const replayComplete = subscription.frames[0]
        expect(subscription.frames.map(frame => frame.kind)).toEqual(['replay_complete'])

        if (replayComplete === undefined || replayComplete.kind !== 'replay_complete')
          return yield* new TestFailure({ message: 'Expected replay_complete frame' })
        yield* Effect.promise(() =>
          firstRuntime.runPromise(
            firstService.ackWeb?.(actor, {
              scope: { kind: 'workspace', workspaceId },
              subscriptionId: subscription.subscriptionId,
              cursor: replayComplete.scannedThrough,
              frameSequence: replayComplete.sequence
            }) ?? Effect.fail(new TestFailure({ message: 'web ack is unavailable' }))
          )
        )

        yield* waitFor(() => delivered.includes(`event:${boundary.id}`) && delivered.includes('live_watermark'))
        // Other suites' events on this database can move the scan on, so more than one watermark may follow.
        expect(delivered[0]).toBe(`event:${boundary.id}`)
        expect(new Set(delivered.slice(1))).toEqual(new Set(['live_watermark']))
        yield* Effect.promise(() => firstRuntime.runPromise(subscription.dispose()))
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            restoreHook()
            release.resolve()
            yield* Effect.promise(() => firstRuntime.dispose())
            yield* Effect.promise(() => secondRuntime.dispose())
          })
        )
      )
    })
  )

  it.live('fans out ephemeral presence across runtimes without writing durable events', () =>
    Effect.gen(function* () {
      const firstFanout = yield* createLiveEventFanoutRuntime(fanoutClientConfig)
      const secondFanout = yield* createLiveEventFanoutRuntime(fanoutClientConfig)

      const makeServiceRuntime = (fanout: LiveEventFanoutServiceValue) =>
        ManagedRuntime.make(
          LiveEventServiceLive.pipe(
            Layer.provide(
              Layer.merge(
                databaseLayer,
                Layer.merge(accessLayer, Layer.succeed(LiveEventFanoutService, LiveEventFanoutService.of(fanout)))
              )
            )
          )
        )

      const firstRuntime = makeServiceRuntime(firstFanout)
      const secondRuntime = makeServiceRuntime(secondFanout)

      yield* Effect.gen(function* () {
        const firstService = yield* Effect.promise(() => firstRuntime.runPromise(LiveEventService))

        const secondService = yield* Effect.promise(() => secondRuntime.runPromise(LiveEventService))

        const delivered: string[] = []
        const scope = { kind: 'workspace' as const, workspaceId }

        const subscription = yield* Effect.promise(() =>
          firstRuntime.runPromise(
            firstService.subscribePresence?.(
              actor,
              { scope },
              {
                deliverPresence: message => {
                  delivered.push(`${message.type}:${message.entry.id}`)
                }
              }
            ) ?? Effect.fail(new TestFailure({ message: 'presence subscription is unavailable' }))
          )
        )

        const beforeRows = yield* Effect.promise(() =>
          dbRuntime.runPromise(
            Effect.gen(function* () {
              const db = yield* Db

              return yield* db
                .select({ id: liveEvents.id })
                .from(liveEvents)
                .where(eq(liveEvents.workspaceId, workspaceId))
            })
          )
        )

        const session = { clientKind: 'web' as const, clientInstanceId: createId() }

        const entry = yield* Effect.promise(() =>
          secondRuntime.runPromise(
            secondService.publishPresence?.(actor, session, { scope, state: 'online', ttlSeconds: 5 }) ??
              Effect.fail(new TestFailure({ message: 'presence publishing is unavailable' }))
          )
        )

        yield* waitFor(() => delivered.includes(`upsert:${entry.id}`))
        expect(parseDate(entry.expiresAt)?.getTime() ?? Number.NaN).toBeGreaterThan(wallClockMillis())

        yield* secondFanout.notifyPresence({
          type: 'remove',
          entry: { ...entry, updatedAt: toIso((parseDate(entry.updatedAt)?.getTime() ?? Number.NaN) - 1_000) }
        })
        yield* Effect.sleep('50 millis')
        expect(delivered).toEqual([`upsert:${entry.id}`])

        yield* Effect.promise(() =>
          secondRuntime.runPromise(
            secondService.clearPresence?.(actor, workspaceId, session) ??
              Effect.fail(new TestFailure({ message: 'presence clearing is unavailable' }))
          )
        )
        yield* waitFor(() => delivered.includes(`remove:${entry.id}`))

        const expiringEntry = {
          ...entry,
          id: createId(),
          updatedAt: wallClockDate().toISOString(),
          expiresAt: toDate(wallClockMillis() + 100).toISOString()
        }

        yield* secondFanout.notifyPresence({ type: 'upsert', entry: expiringEntry })
        yield* waitFor(() => delivered.includes(`upsert:${expiringEntry.id}`))
        yield* waitFor(() => delivered.includes(`remove:${expiringEntry.id}`), 2_000)

        const afterRows = yield* Effect.promise(() =>
          dbRuntime.runPromise(
            Effect.gen(function* () {
              const db = yield* Db

              return yield* db
                .select({ id: liveEvents.id })
                .from(liveEvents)
                .where(eq(liveEvents.workspaceId, workspaceId))
            })
          )
        )

        expect(afterRows).toEqual(beforeRows)
        yield* Effect.promise(() => firstRuntime.runPromise(subscription.dispose()))
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            yield* Effect.promise(() => firstRuntime.dispose())
            yield* Effect.promise(() => secondRuntime.dispose())
            yield* firstFanout.dispose()
            yield* secondFanout.dispose()
          })
        )
      )
    })
  )

  it.live('reads a notified event only once a subscription here watches its Workspace', () =>
    Effect.gen(function* () {
      const reads: string[] = []

      const restoreHooks = configureLiveEventServiceTestHooksForTests({
        beforeFanoutRead: eventId => void reads.push(eventId)
      })

      const writerFanout = yield* createLiveEventFanoutRuntime(fanoutClientConfig)
      const readerFanout = yield* createLiveEventFanoutRuntime(fanoutClientConfig)

      const makeServiceRuntime = (fanout: LiveEventFanoutServiceValue) =>
        ManagedRuntime.make(
          LiveEventServiceLive.pipe(
            Layer.provide(
              Layer.merge(
                databaseLayer,
                Layer.merge(accessLayer, Layer.succeed(LiveEventFanoutService, LiveEventFanoutService.of(fanout)))
              )
            )
          )
        )

      const writerRuntime = makeServiceRuntime(writerFanout)
      const readerRuntime = makeServiceRuntime(readerFanout)

      yield* Effect.gen(function* () {
        const writer = yield* Effect.promise(() => writerRuntime.runPromise(LiveEventService))
        const reader = yield* Effect.promise(() => readerRuntime.runPromise(LiveEventService))

        const notified: string[] = []

        const notifications = yield* readerFanout.subscribe(notification =>
          Effect.sync(() => notified.push(notification.eventId))
        )

        const unwatched = yield* Effect.promise(() =>
          writerRuntime.runPromise(writer.append(workspaceEvent(`unwatched-${createId()}`)))
        )

        // The reader's handlers run together, so once this one has the notification the service's has decided.
        yield* waitFor(() => notified.includes(unwatched.id))

        const delivered: string[] = []

        const subscription = yield* Effect.promise(() =>
          readerRuntime.runPromise(
            reader.subscribeWeb?.(
              actor,
              {
                scope: { kind: 'workspace', workspaceId },
                ...(unwatched.cursor === undefined ? undefined : { afterCursor: unwatched.cursor })
              },
              {
                deliverFrame: frame => {
                  if (frame.kind === 'live_event') delivered.push(frame.event.id)
                }
              }
            ) ?? Effect.fail(new TestFailure({ message: 'web subscribe is unavailable' }))
          )
        )

        const replayComplete = subscription.frames.find(frame => frame.kind === 'replay_complete')

        if (replayComplete === undefined || replayComplete.kind !== 'replay_complete')
          return yield* new TestFailure({ message: 'Expected replay_complete frame' })
        yield* Effect.promise(() =>
          readerRuntime.runPromise(
            reader.ackWeb?.(actor, {
              scope: { kind: 'workspace', workspaceId },
              subscriptionId: subscription.subscriptionId,
              cursor: replayComplete.scannedThrough,
              frameSequence: replayComplete.sequence
            }) ?? Effect.fail(new TestFailure({ message: 'web ack is unavailable' }))
          )
        )

        const watched = yield* Effect.promise(() =>
          writerRuntime.runPromise(writer.append(workspaceEvent(`watched-${createId()}`)))
        )

        yield* waitFor(() => delivered.includes(watched.id))
        expect(reads.filter(id => id === unwatched.id || id === watched.id)).toEqual([watched.id])
        yield* Effect.promise(() => readerRuntime.runPromise(subscription.dispose()))
        yield* notifications.dispose()
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            restoreHooks()
            yield* Effect.promise(() => writerRuntime.dispose())
            yield* Effect.promise(() => readerRuntime.dispose())
            yield* writerFanout.dispose()
            yield* readerFanout.dispose()
          })
        )
      )
    })
  )

  it.effect('replays an event of every type Kitman writes to a browser', () =>
    Effect.gen(function* () {
      const { append, subscribeWeb } = yield* Effect.promise(() => runtime.runPromise(LiveEventService))

      const { cursor: afterCursor } = yield* Effect.promise(() =>
        runtime.runPromise(append(workspaceEvent('before-each-type')))
      )

      if (subscribeWeb === undefined || afterCursor === undefined)
        return yield* new TestFailure({ message: 'web subscribe is unavailable' })

      const written = Object.entries(writtenData).map(([name, data]) => {
        const event = taskLiveEvent({
          // SAFETY: Object.entries widens the keys of a Record to string.
          type: LiveEventTypes[name as keyof typeof writtenData],
          actor,
          workspaceId,
          taskId: 'task-1',
          sessionId: 'session-1',
          subject: 'subject-1',
          time: wallClockDate(),
          data
        })

        return 'operation' in data ? { ...event, data } : event
      })

      yield* Effect.promise(() =>
        dbRuntime.runPromise(
          Effect.flatMap(Db, db =>
            db.insert(liveEvents).values(
              written.map(({ id, type, source, data, time }) => ({
                id,
                workspaceId,
                type,
                source,
                dataJson: data,
                createdAt: toDate(time)
              }))
            )
          )
        )
      )

      const { frames } = yield* Effect.promise(() =>
        runtime.runPromise(
          subscribeWeb(
            actor,
            // Other suites write to the same log, so more than these events can lie past the cursor.
            { scope: { kind: 'workspace', workspaceId }, afterCursor, limit: 500 },
            { deliverFrame: () => undefined }
          )
        )
      )

      expect(frames.flatMap(frame => (frame.kind === 'replay_event' ? [frame.event.type] : []))).toEqual(
        written.map(event => event.type)
      )
      expect(frames.at(-1)).not.toHaveProperty('readAgain')
    })
  )

  it.effect('delivers a Notification to its recipient’s user scope only, and refuses anyone else that scope', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => runtime.runPromise(LiveEventService))
      const replayWeb = service.replayWeb

      if (replayWeb === undefined) return yield* new TestFailure({ message: 'web replay is unavailable' })
      const before = yield* Effect.promise(() => runtime.runPromise(service.append(workspaceEvent('before-notice'))))
      const notificationId = createId()

      yield* Effect.promise(() =>
        dbRuntime.runPromise(
          Effect.flatMap(Db, db =>
            db.insert(notifications).values({
              id: notificationId,
              recipientUserId: actor.userId,
              workspaceId,
              kind: 'question_waiting',
              subjectKind: 'run',
              subjectId: 'run-1',
              cause: 'run-1:ask/mood',
              payloadJson: { loopTitle: 'Hello', cause: 'mood' }
            })
          )
        )
      )

      const replayed = (who: typeof actor, scope: Parameters<typeof replayWeb>[1]['scope']) =>
        Effect.promise(() =>
          runtime.runPromise(
            replayWeb(who, {
              scope,
              ...(before.cursor === undefined ? undefined : { afterCursor: before.cursor })
            }).pipe(
              Effect.map(page => page.events.map(event => [event.type, event.data, event.keys])),
              Effect.catch(error => Effect.succeed(error.message))
            )
          )
        )

      const other = { ...actor, actorId: 'another-user', userId: 'another-user' }

      expect(yield* replayed(actor, { kind: 'user', workspaceId, userId: actor.userId })).toEqual([
        [
          LiveEventTypes.NotificationCreated,
          {
            kind: 'notification',
            operation: 'created',
            workspaceId,
            notificationId,
            notificationKind: 'question_waiting'
          },
          [`inbox:${actor.userId}`]
        ]
      ])
      expect(yield* replayed(actor, { kind: 'workspace', workspaceId })).toEqual([])

      yield* Effect.promise(() =>
        dbRuntime.runPromise(
          Effect.flatMap(Db, db =>
            db.update(notifications).set({ doneAt: wallClockDate() }).where(eq(notifications.id, notificationId))
          )
        )
      )

      expect((yield* replayed(actor, { kind: 'user', workspaceId, userId: actor.userId })).at(-1)).toEqual([
        LiveEventTypes.NotificationUpdated,
        {
          kind: 'notification',
          operation: 'updated',
          workspaceId,
          notificationId,
          notificationKind: 'question_waiting'
        },
        [`inbox:${actor.userId}`]
      ])
      expect(yield* replayed(other, { kind: 'user', workspaceId, userId: actor.userId })).toBe(
        'Only its owner may follow a user scope'
      )
    })
  )

  it.effect('replays a boundary commit once after a previously captured snapshot cursor', () =>
    Effect.gen(function* () {
      workspaceRole = 'owner'

      const service = yield* Effect.promise(() => runtime.runPromise(LiveEventService))

      const snapshotMarker = yield* Effect.promise(() =>
        runtime.runPromise(service.append(workspaceEvent('snapshot-before-handoff')))
      )

      const snapshot = yield* Effect.promise(() =>
        scanToHead(
          cursor =>
            runtime.runPromise(
              service.replayWeb?.(actor, {
                scope: { kind: 'workspace', workspaceId },
                ...(cursor === undefined ? undefined : { afterCursor: cursor })
              }) ?? Effect.fail(new TestFailure({ message: 'web replay is unavailable' }))
            ),
          snapshotMarker.cursor
        )
      )

      const boundary = yield* Effect.promise(() =>
        runtime.runPromise(service.append(workspaceEvent('handoff-boundary')))
      )

      const delivered: string[] = []

      const subscription = yield* Effect.promise(() =>
        runtime.runPromise(
          service.subscribeWeb?.(
            actor,
            { scope: { kind: 'workspace', workspaceId }, afterCursor: snapshot.scannedThrough },
            {
              deliverFrame: frame => {
                delivered.push(frame.kind)
              }
            }
          ) ?? Effect.fail(new TestFailure({ message: 'web subscribe is unavailable' }))
        )
      )

      expect(subscription.frames.filter(frame => frame.kind === 'replay_event').map(frame => frame.event.id)).toEqual([
        boundary.id
      ])
      expect(delivered).toEqual([])
    })
  )

  it.live('recovers one framed subscription across pods from its acknowledged cursor', () =>
    Effect.gen(function* () {
      const delayedEventId = 'notification-before-row-visible'
      let delayReads = false
      const lifecycle: string[] = []
      const releaseDelayedRead = promiseGate()

      const restoreHooks = configureLiveEventServiceTestHooksForTests({
        beforeFanoutRead: eventId => (delayReads && eventId === delayedEventId ? releaseDelayedRead.promise : undefined)
      })

      const firstFanout = yield* createLiveEventFanoutRuntime(fanoutClientConfig, { readDelayThresholdMs: 5 })

      const secondFanout = yield* createLiveEventFanoutRuntime(fanoutClientConfig, { readDelayThresholdMs: 5 })

      const makeServiceRuntime = (fanout: LiveEventFanoutServiceValue) =>
        ManagedRuntime.make(
          LiveEventServiceLive.pipe(
            Layer.provide(
              Layer.merge(
                databaseLayer,
                Layer.merge(accessLayer, Layer.succeed(LiveEventFanoutService, LiveEventFanoutService.of(fanout)))
              )
            )
          )
        )

      const firstRuntime = makeServiceRuntime(firstFanout)
      let secondRuntime = makeServiceRuntime(secondFanout)
      let currentSecondFanout = secondFanout

      const insertDirectEvent = (id: string, teamIdValue?: string) =>
        dbRuntime.runPromise(
          Effect.gen(function* () {
            const db = yield* Db

            // Without a notification, but under the commit lock like every writer, so cursors commit in order.
            const [row] = yield* db.transaction(tx =>
              Effect.gen(function* () {
                yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${liveEventsCommitLock}, 0))`)

                return yield* tx
                  .insert(liveEvents)
                  .values({
                    id,
                    workspaceId,
                    ...(teamIdValue === undefined ? undefined : { teamId: teamIdValue }),
                    type: teamIdValue === undefined ? LiveEventTypes.SelectorChanged : LiveEventTypes.AccessChanged,
                    source: `/workspaces/${workspaceId}`,
                    dataJson:
                      teamIdValue === undefined
                        ? {
                            kind: 'selector',
                            operation: 'changed',
                            workspaceId,
                            selectorKind: 'workspace',
                            authorized: true
                          }
                        : {
                            kind: 'access',
                            operation: 'changed',
                            workspaceId,
                            teamId: teamIdValue,
                            subjectKind: 'team',
                            subjectId: teamIdValue,
                            access: 'granted'
                          },
                    createdAt: yield* currentDate
                  })
                  .returning()
              })
            )

            if (row === undefined) throw new Error('direct live event insert did not return a row')

            return row
          })
        )

      let lifecycleSubscription: { readonly dispose: () => Effect.Effect<void, Error> } | undefined

      yield* Effect.gen(function* () {
        lifecycleSubscription = yield* firstFanout.subscribeLifecycle(event =>
          Effect.sync(() => lifecycle.push(event.kind))
        )

        const firstService = yield* Effect.promise(() => firstRuntime.runPromise(LiveEventService))

        let secondService = yield* Effect.promise(() => secondRuntime.runPromise(LiveEventService))

        const snapshotMarker = yield* Effect.promise(() =>
          secondRuntime.runPromise(secondService.append(workspaceEvent('pod-a-snapshot')))
        )

        const delivered: string[] = []
        const deliveredFrames: LiveFrame[] = []
        const eventWatermarks = new Map<string, Extract<LiveFrame, { readonly kind: 'live_watermark' }>>()
        let pendingEventId: string | undefined

        const acknowledgeLatestWatermark = (eventId: string) =>
          Effect.gen(function* () {
            yield* waitFor(() => eventWatermarks.has(eventId))
            const watermark = eventWatermarks.get(eventId)

            if (watermark === undefined)
              return yield* new TestFailure({ message: `Missing live watermark for ${eventId}` })
            yield* Effect.promise(() =>
              firstRuntime.runPromise(
                firstService.ackWeb?.(
                  actor,
                  {
                    scope: { kind: 'workspace', workspaceId },
                    subscriptionId: subscription.subscriptionId,
                    cursor: watermark.scannedThrough,
                    frameSequence: watermark.sequence
                  },
                  'pod-a'
                ) ?? Effect.fail(new TestFailure({ message: 'web ack is unavailable' }))
              )
            )
          })

        const subscription = yield* Effect.promise(() =>
          firstRuntime.runPromise(
            firstService.subscribeWeb?.(
              actor,
              {
                scope: { kind: 'workspace', workspaceId },
                ...(snapshotMarker.cursor === undefined ? undefined : { afterCursor: snapshotMarker.cursor })
              },
              {
                deliverFrame: frame => {
                  deliveredFrames.push(frame)

                  if (frame.kind === 'live_event') {
                    delivered.push(frame.event.id)
                    pendingEventId = frame.event.id
                  }

                  if (frame.kind === 'live_watermark' && pendingEventId !== undefined) {
                    eventWatermarks.set(pendingEventId, frame)
                    pendingEventId = undefined
                  }
                }
              },
              'pod-a'
            ) ?? Effect.fail(new TestFailure({ message: 'web subscribe is unavailable' }))
          )
        )

        const replayComplete = subscription.frames.at(-1)

        if (replayComplete === undefined || replayComplete.kind !== 'replay_complete')
          return yield* new TestFailure({ message: 'Expected replay_complete frame' })
        yield* Effect.promise(() =>
          firstRuntime.runPromise(
            firstService.ackWeb?.(
              actor,
              {
                scope: { kind: 'workspace', workspaceId },
                subscriptionId: subscription.subscriptionId,
                cursor: replayComplete.scannedThrough,
                frameSequence: replayComplete.sequence
              },
              'pod-a'
            ) ?? Effect.fail(new TestFailure({ message: 'web ack is unavailable' }))
          )
        )

        const committedTeamId = createId()

        const podBEvent = yield* Effect.promise(() =>
          secondRuntime.runPromise(
            secondService.withTransaction(({ db, append }) =>
              Effect.gen(function* () {
                yield* db.insert(teams).values({
                  id: committedTeamId,
                  organizationId: workspaceId,
                  name: 'Committed fanout team',
                  createdAt: yield* currentDate
                })

                const event = workspaceEvent('pod-b-commit')

                yield* append(event)

                return event
              })
            )
          )
        )

        yield* waitFor(() => delivered.filter(id => id === podBEvent.id).length === 1)
        yield* acknowledgeLatestWatermark(podBEvent.id)
        yield* currentSecondFanout.notify(podBEvent)
        yield* currentSecondFanout.notify(podBEvent)
        yield* Effect.sleep('30 millis')
        expect(delivered.filter(id => id === podBEvent.id)).toHaveLength(1)

        const lost = yield* Effect.promise(() => insertDirectEvent('lost-notification'))
        yield* firstFanout.disconnectForTests()
        yield* waitFor(() => delivered.includes(lost.id))
        yield* acknowledgeLatestWatermark(lost.id)
        expect(lifecycle).toContain('listen_disconnected')
        yield* waitFor(() => lifecycle.includes('listen_reconnected'))

        const delayed = yield* Effect.promise(() => insertDirectEvent('delayed-notification'))
        yield* Effect.sleep('30 millis')
        yield* currentSecondFanout.notify(workspaceEvent(delayed.id))
        yield* waitFor(() => delivered.includes(delayed.id))
        yield* acknowledgeLatestWatermark(delayed.id)

        delayReads = true
        yield* currentSecondFanout.notify(workspaceEvent(delayedEventId))
        yield* waitFor(() => lifecycle.includes('read_delayed'))
        const delayedVisible = yield* Effect.promise(() => insertDirectEvent(delayedEventId))
        delayReads = false
        releaseDelayedRead.resolve()
        yield* waitFor(() => delivered.includes(delayedEventId))
        yield* acknowledgeLatestWatermark(delayedVisible.id)
        expect(delivered.filter(id => id === delayedEventId)).toHaveLength(1)

        yield* Effect.promise(() => secondRuntime.dispose())
        yield* currentSecondFanout.dispose()
        currentSecondFanout = yield* createLiveEventFanoutRuntime(fanoutClientConfig, { readDelayThresholdMs: 5 })
        secondRuntime = makeServiceRuntime(currentSecondFanout)
        secondService = yield* Effect.promise(() => secondRuntime.runPromise(LiveEventService))

        const writerRestartEvent = yield* Effect.promise(() =>
          secondRuntime.runPromise(secondService.append(workspaceEvent('writer-restarted')))
        )

        yield* waitFor(() => delivered.includes(writerRestartEvent.id))
        yield* acknowledgeLatestWatermark(writerRestartEvent.id)
        expect(delivered.filter(id => id === writerRestartEvent.id)).toHaveLength(1)

        const trackedFanout = yield* createLiveEventFanoutRuntime(fanoutClientConfig, { readDelayThresholdMs: 5 })

        let eventSubscriptionDisposals = 0
        let lifecycleSubscriptionDisposals = 0

        const trackedService: LiveEventFanoutServiceValue = {
          notify: trackedFanout.notify,
          notifyMany: trackedFanout.notifyMany,
          notifyPresence: trackedFanout.notifyPresence,
          subscribePresence: handler => trackedFanout.subscribePresence(handler),
          status: trackedFanout.status,
          subscribe: handler =>
            trackedFanout.subscribe(handler).pipe(
              Effect.map(subscription => ({
                dispose: () =>
                  subscription.dispose().pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        eventSubscriptionDisposals += 1
                      })
                    )
                  )
              }))
            ),
          subscribeLifecycle: handler =>
            trackedFanout.subscribeLifecycle(handler).pipe(
              Effect.map(subscription => ({
                dispose: () =>
                  subscription.dispose().pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        lifecycleSubscriptionDisposals += 1
                      })
                    )
                  )
              }))
            )
        }

        const trackedServiceRuntime = makeServiceRuntime(trackedService)

        yield* Effect.gen(function* () {
          yield* Effect.promise(() => trackedServiceRuntime.runPromise(Effect.asVoid(LiveEventService)))
          yield* Effect.promise(() => trackedServiceRuntime.dispose())
          expect(eventSubscriptionDisposals).toBe(1)
          expect(lifecycleSubscriptionDisposals).toBe(1)
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              yield* Effect.promise(() => trackedServiceRuntime.dispose())
              yield* Effect.orDie(trackedFanout.dispose())
            })
          )
        )

        yield* Effect.promise(() => firstRuntime.runPromise(subscription.dispose()))
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            restoreHooks()
            releaseDelayedRead.resolve()
            yield* Effect.promise(() => firstRuntime.dispose())
            yield* Effect.promise(() => secondRuntime.dispose())

            if (lifecycleSubscription !== undefined) yield* Effect.orDie(lifecycleSubscription.dispose())
            yield* Effect.orDie(firstFanout.dispose())
            yield* Effect.orDie(currentSecondFanout.dispose())
          })
        )
      )
    })
  )

  afterAll(() =>
    dbRuntime
      .runPromise(cleanupFixture)
      .then(() => runtime.dispose())
      .then(() => dbRuntime.dispose())
  )
})

/** Polls `predicate` every 10ms of wall-clock time until it holds or the timeout passes. */
function waitFor(predicate: () => boolean, timeoutMilliseconds = 5_000) {
  return Effect.gen(function* () {
    const deadline = wallClockMillis() + timeoutMilliseconds

    while (!predicate()) {
      if (wallClockMillis() >= deadline)
        return yield* new TestFailure({ message: 'Timed out waiting for live fanout assertion' })
      yield* Effect.sleep('10 millis')
    }
  })
}

function queryRows<T, ValueType = unknown>(value: ValueType): readonly T[] {
  if (Array.isArray(value)) {
    // SAFETY: test double; only the members this test exercises are provided.
    return value.map(item => item as T)
  }

  if (RuntimeType.isObject(value) && value !== null) {
    const rows = Object.getOwnPropertyDescriptor(value, 'rows')?.value

    if (Array.isArray(rows)) {
      // SAFETY: test double; only the members this test exercises are provided.
      return rows.map(item => item as T)
    }
  }

  throw new Error('Expected PostgreSQL query rows')
}

function scanToHead(
  replay: (afterCursor?: LiveCursor) => Promise<LiveWebReplayResult>,
  afterCursor?: LiveCursor
): Promise<LiveWebReplayResult> {
  return replay(afterCursor).then(page => (page.hasMore ? scanToHead(replay, page.scannedThrough) : page))
}

/** A one-shot gate that hooks can await as a Promise and tests open with `resolve`. */
function promiseGate() {
  const gate = Deferred.makeUnsafe<void>()

  return { promise: Effect.runPromise(Deferred.await(gate)), resolve: () => Deferred.doneUnsafe(gate, Exit.void) }
}

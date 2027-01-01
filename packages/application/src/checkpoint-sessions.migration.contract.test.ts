import * as BunServices from '@effect/platform-bun/BunServices'
import { PgClient } from '@effect/sql-pg'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { Compression } from '@kitman/core/compression'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { agentHosts, agents } from '@kitman/db'
import { databaseBefore, migrationNamed, Migrations } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TasksLive } from '@kitman/tasks/infrastructure'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Path from 'effect/Path'
import { KitmanDb, KitmanDbLive } from './db'
import { makeLocalObjectStorage, ObjectStorage } from './object-storage'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { measureLegacyCheckpoints, workspaceStorageUsage } from './workspace-storage'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261025234351_checkpoint_sessions_as_run_files'

// Its Run is still running, so it cannot cross the Mission rename, which refuses unsettled Runs.
const missionRename = '20261207104805_mission_rename'

/** The Work Unit column the resume reads that a migration after the rename adds. */
const workUnitsOverdueSince = '20261220093444_work_units_overdue_since'

/** The Event column the capture Step's migration indexes. */
const eventSequence = '20261208120000_event_sequence'

/** The StepAttempt column the resume reads that a migration after the rename adds. */
const captureStep = await Effect.runPromise(migrationNamed('mission_status_since'))

const verifyRequest = '20261209164702_verify_request'

const runnerReplicaClaimTurn = '20261223130909_runner_replica_claim_turn'

const resourceClasses = '20261224093630_resource_classes'

const workUnitHostCause = '20261225175131_work_unit_host_cause'

const unrecordedLeases = await Effect.runPromise(migrationNamed('unrecorded_leases'))

const unrecordedClaims = await Effect.runPromise(migrationNamed('unrecorded_claims'))

const workUnitOutOfMemory = await Effect.runPromise(migrationNamed('work_unit_out_of_memory'))

const choiceRecord = await Effect.runPromise(migrationNamed('choice_record'))

const stepAttemptWaitingFor = await Effect.runPromise(migrationNamed('step_attempt_waiting_for'))

const signalsMigration = await Effect.runPromise(migrationNamed('signals'))

const sessionKey = 'step-checkpoints/workspace/attempt-1/session.gz'

const countedSessionKey = 'step-checkpoints/workspace/review-1/session.gz'

/** Sessions stored before zstd are gzip. */
const session = await Effect.runPromise(
  Effect.gen(function* () {
    return yield* (yield* Compression).gzip.compress(new TextEncoder().encode('the transcript'))
  }).pipe(Effect.provide(Compression.layer))
)

const objects = Layer.effect(ObjectStorage)(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-checkpoint-migration-' })

    return makeLocalObjectStorage(fs, yield* Path.Path, { baseUrl: 'http://localhost:3000', rootDir, maxBytes: 1024 })
  })
).pipe(Layer.provide(BunServices.layer))

const lease = {
  workUnitId: 'attempt-2',
  leaseOwnerId: 'runner',
  runnerReplicaId: 'replica',
  leaseId: 'lease-2',
  attempt: 2,
  fencingToken: '2',
  capacitySlot: 'slot-1'
}

contract('keeping checkpoint sessions as Run Files', () => {
  const scratch = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provideMerge(databaseBefore(migration)))
  const runtime = ManagedRuntime.make(Layer.provideMerge(ProgramRunStoreLive, Layer.merge(scratch, objects)))

  beforeAll(() => runtime.context())
  afterAll(() => runtime.dispose())

  it.live(
    'records a checkpoint session stored before the release as a checkpoint file under its key, measured from its object and counted once, and resumes from it, without counting again a session whose size was already counted',
    () =>
      Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const sql = yield* PgClient.PgClient
            const now = toDate(wallClockMillis())

            yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('workspace', 'Workspace', 'workspace', ${now})`
            yield* db.insert(agentHosts).values({ id: 'host', createdAt: now, updatedAt: now })
            yield* db.insert(agents).values({
              id: 'agent',
              name: 'runner',
              hostId: 'host',
              mode: 'autonomous',
              publicKey: '{}',
              metadata: '{}',
              createdAt: now,
              updatedAt: now
            })
            // Raw rows, the Workspace's too: later migrations rename or add columns the typed schema already names.
            yield* sql`INSERT INTO runners (id, workspace_id, agent_identity_id, name, status, capabilities_json, created_at, updated_at)
              VALUES (${lease.leaseOwnerId}, 'workspace', 'agent', 'Runner', 'active', ${encodeJsonStringSync({
                harnesses: [],
                configWriters: [],
                sandboxBackends: [],
                deliveryTools: [],
                bun: { available: true },
                secretProviderTypes: [],
                resourceLimits: {}
              })}::jsonb, now(), now())`
            yield* sql`INSERT INTO runner_replicas (id, workspace_id, runner_id, name, created_at, updated_at)
              VALUES (${lease.runnerReplicaId}, 'workspace', ${lease.leaseOwnerId}, 'replica', now(), now())`
            yield* sql`INSERT INTO runs (id, workspace_id, loop_id, trigger_json, state_json, status, resource_version, claimable)
              VALUES ('run', 'workspace', 'loop', '{}'::jsonb, '{}'::jsonb, 'running', 1, false)`

            const attempt = (id: string, stepKey: string, number: number, status: string) =>
              sql`INSERT INTO step_attempts (id, workspace_id, run_id, step_key, sequence, required, attempt, status, input_manifest_json, execution_json, deferred_name, checkout, created_at, updated_at)
                VALUES (${id}, 'workspace', 'run', ${stepKey}, 0, false, ${number}, ${status}, ${encodeJsonStringSync({
                  manifestVersion: 1,
                  assembledAt: now.toISOString(),
                  entries: []
                })}::jsonb, ${encodeJsonStringSync({ agent: { id: 'builder' }, metadata: {} })}::jsonb, 'agent_work/build', 'none', now(), now())`

            yield* attempt('attempt-1', 'build', 1, 'failed')
            yield* attempt('attempt-2', 'build', 2, 'waiting')
            yield* sql`UPDATE step_attempts SET lease_owner_id = ${lease.leaseOwnerId}, lease_runner_replica_id = ${lease.runnerReplicaId},
              lease_id = ${lease.leaseId}, fencing_token = ${lease.fencingToken}, capacity_slot = ${lease.capacitySlot},
              lease_expires_at = ${toDate(now.getTime() + 3_600_000)} WHERE id = 'attempt-2'`
            yield* attempt('review-1', 'review', 1, 'failed')
            yield* attempt('review-2', 'review', 2, 'failed')
            // The base release kept no session size.
            yield* sql`INSERT INTO step_attempt_checkpoints (step_attempt_id, workspace_id, run_id, step_key, attempt, harness, session_id, session_name, session_object_key, created_at, updated_at)
            VALUES ('attempt-1', 'workspace', 'run', 'build', 1, 'claude', 'session-1', 'session-1.jsonl', ${sessionKey}, now(), now()),
              ('attempt-2', 'workspace', 'run', 'build', 2, 'claude', 'session-2', 'session-2.jsonl', 'step-checkpoints/workspace/attempt-2/gone.gz', now(), now())`
            // A session the release before this one kept a size for, and counted on the ledger.
            yield* sql`INSERT INTO step_attempt_checkpoints (step_attempt_id, workspace_id, run_id, step_key, attempt, harness, session_id, session_name, session_object_key, session_byte_size, created_at, updated_at)
            VALUES ('review-1', 'workspace', 'run', 'review', 1, 'claude', 'session-3', 'session-3.jsonl', ${countedSessionKey}, ${session.byteLength}, now(), now()),
              ('review-2', 'workspace', 'run', 'review', 2, 'claude', 'session-4', 'session-4.jsonl', 'step-checkpoints/workspace/review-2/gone.gz', ${session.byteLength}, now(), now())`
            yield* sql`INSERT INTO workspace_storage (workspace_id, checkpoint_used_bytes) VALUES ('workspace', ${2 * session.byteLength})`
            yield* (yield* ObjectStorage).put(sessionKey, session, 'application/gzip')
            yield* (yield* ObjectStorage).put(countedSessionKey, session, 'application/gzip')

            yield* (yield* Migrations).applyFrom(migration, missionRename)

            for (const _ of [1, 2]) yield* measureLegacyCheckpoints(db, yield* ObjectStorage)

            expect(
              yield* sql`SELECT run_id, step, step_attempt_id, made_by, purpose, content_type, byte_size, sha256, status, object_key
              FROM run_files WHERE step_attempt_id = 'attempt-1'`
            ).toEqual([
              {
                run_id: 'run',
                step: 'build',
                step_attempt_id: 'attempt-1',
                made_by: 'agent',
                purpose: 'checkpoint',
                content_type: 'application/gzip',
                byte_size: BigInt(session.byteLength),
                sha256: digestSha256(session, 'hex'),
                status: 'available',
                object_key: sessionKey
              }
            ])
            expect(
              yield* sql`SELECT step_attempt_id, byte_size, sha256, status, reason FROM run_files WHERE step_attempt_id <> 'attempt-1' ORDER BY step_attempt_id`
            ).toEqual([
              { step_attempt_id: 'attempt-2', byte_size: 0n, sha256: '', status: 'removed', reason: 'missing' },
              {
                step_attempt_id: 'review-1',
                byte_size: BigInt(session.byteLength),
                sha256: digestSha256(session, 'hex'),
                status: 'available',
                reason: null
              },
              {
                step_attempt_id: 'review-2',
                byte_size: BigInt(session.byteLength),
                sha256: '',
                status: 'removed',
                reason: 'missing'
              }
            ])
            expect(yield* workspaceStorageUsage(db, 'workspace')).toMatchObject({
              checkpoint: { usedBytes: 2 * session.byteLength }
            })

            const migrations = yield* Migrations
            yield* Effect.forEach(
              [
                eventSequence,
                workUnitsOverdueSince,
                verifyRequest,
                runnerReplicaClaimTurn,
                resourceClasses,
                captureStep,
                workUnitHostCause,
                unrecordedLeases,
                unrecordedClaims,
                workUnitOutOfMemory,
                choiceRecord,
                stepAttemptWaitingFor,
                signalsMigration
              ],
              name => migrations.apply(name)
            )

            const resumed = yield* (yield* ProgramRunStore).resumePoint(lease)
            const local = (yield* ObjectStorage).local

            if (local === undefined) return yield* Effect.die('the local driver has no download endpoint')

            const { body } = yield* local.get({
              token: new URL(resumed?.session?.url ?? '').pathname.split('/').at(-1) ?? ''
            })

            expect(resumed?.session).toMatchObject({ harness: 'claude', id: 'session-1', name: 'session-1.jsonl' })
            expect(new Uint8Array(yield* Effect.promise(() => new Response(body).arrayBuffer()))).toEqual(session)
          })
        )
      ),
    120_000
  )
})

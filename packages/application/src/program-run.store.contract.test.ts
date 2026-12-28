import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@effect/vitest'
import { ChildFailed, GateLeft, GateStarted } from '@kitman-sh/sdk/loop'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import {
  canonicalSha256,
  createId,
  journalEntryBytes,
  journalEntryMaxBytes,
  JournalChildFailed,
  journalFailure,
  retriesFollowed,
  JournalOutputInvalid,
  JournalStepFailed,
  journalSuccess,
  JournalWaitTimedOut,
  questionSettledEvent,
  runFailedEvent,
  runPartialEvent,
  runQuestionAskedEvent,
  runSettledEvent,
  UnsupportedEventType,
  LiveEventTypes,
  nextEventsWait,
  mintStepCredential,
  runTicketsPayload,
  type AttemptTokens,
  type BoundaryChange,
  type RunnerAppliedChange,
  type CatchUp,
  type Event,
  type PushEvent,
  type PushMessage,
  type RunDisplayState
} from '@kitman/core'
import { Compression } from '@kitman/core/compression'
import { checkpointSessionFile } from '@kitman/core/run-file'
import { conversationSessionName } from '@kitman/core/harness-session'
import { digestSha256 } from '@kitman/core/crypto'
import { moveTargetDateOption } from '@kitman/core/target-date-answer'
import { Answer } from '@kitman/core/question-answer'
import { currentDate, toDate, toIso, wallClockMillis } from '@kitman/core/time'
import { decodeJsonStringOption, encodeJsonStringSync } from '@kitman/core/json'
import {
  policyBlocks,
  agentHosts,
  agents,
  auditEvents,
  changeRequests,
  changeRequestTasks,
  decisions,
  driftReports,
  events,
  labels,
  milestones,
  missionMembers,
  missions,
  missionUpdates,
  liveEvents,
  memories,
  runBoundaries,
  runIntents,
  runJournalActivities,
  runJournalDeferreds,
  runJudgements,
  runMessages,
  members,
  notifications,
  organizations,
  pmRuns,
  proposalRevisions,
  proposals,
  pushOutbox,
  pushSubscriptions,
  kitBundles,
  kitVersions,
  teamMembers,
  teams,
  questions,
  releaseCommits,
  releases,
  runConversations,
  runEventWaits,
  runEvents,
  repoBindings,
  runArtifacts,
  runFiles,
  runnerHarnessHolds,
  runnerReplicas,
  runners,
  runs,
  runVerifications,
  stepAttempts,
  storageDisposals,
  taskHistory,
  taskKeys,
  taskLabels,
  taskRelations,
  taskReleases,
  taskThreadEntries,
  tasks,
  taskTypes,
  teamDeliverySettings,
  users,
  visionMeasures,
  visionMembers,
  visions,
  workSessionUpdates,
  workUnits
} from '@kitman/db'
import { and, asc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { readableRun, TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seededStateId, seedTask, seedTeam } from '@kitman/db/test-tasks'
import { TestFailure } from '@kitman/core/test-failure'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Path from 'effect/Path'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import { KitmanDb, KitmanDbLive, type KitmanDbValue } from './db'
import { JudgeLauncher, JudgeUnlaunchable } from '@kitman/oversight'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { PmNotAllowed, TaskId, UserId, WorkflowStateId } from '@kitman/tasks/domain'
import { InboxQueries, type Notifications, TaskCommands, type TaskProgress } from '@kitman/tasks/application'
import { ApplicationError } from './errors'
import {
  ProgramRunStore,
  ProgramRunStoreLive,
  type ClaimedAgentStep,
  type ClaimedOrchestration,
  type ProgramLease,
  type ProgramRunStoreValue,
  recordMergeIn
} from './program-run.store'
import { programAgents, programLoopDetail, programLoops, runManifest, runManifests } from './loop-catalog'
import { judgeLauncherOn, runSettledIn, seedIntentIn } from './oversight'
import { notify, observedChangeRequest } from './notifications'
import { questionFromRow } from './run.service'
import { dispatchPushes, pushDevices, PushSender } from './push'
import { deployedLoop } from './deployed-loop.test-support'
import { RunOperations, RunOperationsLive, type RunOperationsValue } from './run-operations'
import type { EventRead, MissionScope, NarrowTaskRequest, PmLesson, ProgramOutcome } from './program-run.store'
import { activatePlannedMissionIn } from './mission-events'
import { pmPlanPurpose } from './program-run/missions'
import { TargetDateMove, type TargetDateChange } from './program-run/target-date'
import { runSettledEventIn } from './run-events'
import { occupiedIn } from './run-idle'
import { storeEventIn } from './event.service'
import { intakeIn } from './program-events'
import { expireEventWaits } from './event-waits'
import type { Transaction } from './program-journal'
import { taskEvent } from './task-event-envelope'
import { deployFinishedIn, releaseFinishedIn } from './release-events'
import { eventSeenIn } from './event-audience'
import { pmEvent } from './pm-event-envelope'
import { pmEventKeys } from './mission-event-names'
import { updateInputDefault } from './input-defaults'
import { launchedColumns } from './run-displays'
import { offerResume } from './program-journal'
import { pauseIn } from './run-pause'
import { failedRunner, lossesLimit, recordLoss } from './program-run/lost-runners'
import { pmTurnLimitMillis } from './program-run/pm-turn'
import { RunService, RunServiceLive, type StepQuestion } from './run.service'
import { proposalPrompt } from '../../../kits/software-engineering/src/pm-proposals'
import { makeLocalObjectStorage, ObjectStorage } from './object-storage'
import { RunFileStore, runFileStoreLayer } from './run-file.store'
import {
  makeWorkspaceStorage,
  reserveStorage,
  useStorage,
  WorkspaceStorage,
  workspaceStorageUsage
} from './workspace-storage'
import pg from 'pg'

const withStore = <A, E>(use: (store: ProgramRunStoreValue) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return yield* use(yield* ProgramRunStore)
  })

const withOperations = <A, E>(use: (operations: RunOperationsValue) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return yield* use(yield* RunOperations)
  })

const withDb = <A, E>(use: (db: KitmanDbValue) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return yield* use(yield* KitmanDb)
  })

const postgresUrl = testPostgresUrl

const contract = postgresUrl === undefined ? describe.skip : describe

const id = `program-run-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const runnerId = `${id}-runner`

const replicaA = `${id}-replica-a`

const replicaB = `${id}-replica-b`

const loopSlug = `${id}-hello`

const digest = digestSha256(`${id}:new`, 'hex')

const otherDigest = digestSha256(`${id}:old`, 'hex')

const askOnlySlug = `${id}-ask-only`

const askOnlyDigest = digestSha256(`${id}:ask-only`, 'hex')

const writerSlug = `${id}-writer`

const writerDigest = digestSha256(`${id}:writer`, 'hex')

const browserSlug = `${id}-browser`

const browserDigest = digestSha256(`${id}:browser`, 'hex')

const fetcherSlug = `${id}-fetcher`

const fetcherDigest = digestSha256(`${id}:fetcher`, 'hex')

const otherTeamId = `${id}-other-team`

const greeterSlug = `${id}-greeter`

/** A Loop that takes a merged ChangeRequest's change back out, as Revert does. */
const reverterSlug = `${id}-reverter`

const greeterDigest = digestSha256(`${id}:greeter`, 'hex')

const followUpSlug = `${id}-follow-up`

const readerSlug = `${id}-reader`

/** A checkout-free Loop that calls Loops working on a repository, as Hindsight does. */
const retrospectiveSlug = `${id}-retrospective`

const workspaceLoopSlug = `${id}-workspace-greeter`

const workspaceLoopDigest = digestSha256(`${id}:workspace-greeter`, 'hex')

const readerDigest = digestSha256(`${id}:reader`, 'hex')

const taskInput = { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] }

const taskReaderSlug = `${id}-task-reader`

const taskBuilderSlug = `${id}-task-builder`

const changeRequestLoopSlug = `${id}-change-request-loop`

const changeRequestReaderSlug = `${id}-change-request-reader`

const backportSlug = `${id}-backport`

const greeterManifest = {
  id: greeterSlug,
  capabilities: ['ask', 'agent_work', 'call'],
  checkout: 'none',
  input: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  offers: [
    { id: 'follow-up', title: 'Follow up', loop: followUpSlug },
    { id: 'retry', title: 'Retry', loop: greeterSlug },
    { id: 'greet-next', title: 'Greet the next one', loop: followUpSlug, from: 'next' }
  ]
}

const quotaBytes = 1024 ** 3

const repositoryOwner = `acme-${process.pid}-${wallClockMillis()}`

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const teamId = `${id}-team`
  const hostId = `${id}-host`
  const agentId = `${id}-agent`

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db
    .insert(teams)
    .values({ id: teamId, organizationId: workspaceId, name: teamId, createdAt: now, updatedAt: now })
  yield* seedTeam(db, { workspaceId, teamId, key: 'GRT', name: 'Greeters' })
  yield* seedTeam(db, { workspaceId, teamId: `${id}-second-team`, key: 'SEC', name: 'Second' })
  yield* db.insert(agentHosts).values({ id: hostId, createdAt: now, updatedAt: now })
  yield* db.insert(agents).values({
    id: agentId,
    name: 'runner',
    hostId,
    mode: 'autonomous',
    publicKey: '{}',
    metadata: encodeJsonStringSync({ workspaceId, runnerId }),
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runners).values({
    id: runnerId,
    workspaceId,
    agentIdentityId: agentId,
    scopeKind: 'workspace',
    teamAccessMode: 'all',
    name: 'Program runner',
    status: 'active',
    capabilitiesJson: {
      harnesses: [],
      configWriters: [],
      sandboxBackends: [],
      deliveryTools: [],
      bun: { available: true },
      secretProviderTypes: [],
      resourceLimits: {},
      profile: true
    },
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(users).values({ id: 'user-1', name: 'User', email: 'user-1@example.com' }).onConflictDoNothing()
  yield* db
    .insert(members)
    .values({ id: `${id}-user-1`, organizationId: workspaceId, userId: 'user-1', createdAt: now })
  yield* db.insert(agents).values({
    id: `${agentId}-personal`,
    name: 'personal runner',
    hostId,
    mode: 'autonomous',
    publicKey: '{}',
    metadata: encodeJsonStringSync({ workspaceId, runnerId: `${runnerId}-personal` }),
    createdAt: now,
    updatedAt: now
  })
  // Provider-write Loops run by hand need their requester's personal Runner.
  yield* db.insert(runners).values({
    id: `${runnerId}-personal`,
    workspaceId,
    agentIdentityId: `${agentId}-personal`,
    scopeKind: 'personal',
    ownerUserId: 'user-1',
    teamAccessMode: 'all',
    name: 'Personal runner',
    status: 'active',
    capabilitiesJson: {
      harnesses: [],
      configWriters: [],
      sandboxBackends: [],
      deliveryTools: [],
      bun: { available: true },
      secretProviderTypes: [],
      resourceLimits: {},
      profile: true
    },
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runnerReplicas).values(
    [replicaA, replicaB].map(replica => ({
      id: replica,
      workspaceId,
      runnerId,
      name: replica,
      status: 'active' as const,
      healthStatus: 'healthy' as const,
      drainState: 'accepting' as const,
      capacityJson: {},
      lastHeartbeatAt: now,
      createdAt: now,
      updatedAt: now
    }))
  )

  const manifest = { id: loopSlug, capabilities: ['ask', 'agent_work', 'call'], checkout: 'write' }
  yield* deployedLoop({
    workspaceId,
    digest: otherDigest,
    loopSlug,
    manifest,
    bundle: 'old'
  })
  yield* deployedLoop({
    workspaceId,
    digest,
    loopSlug,
    manifest,
    bundle: 'new'
  })
  yield* deployedLoop({
    workspaceId,
    digest: askOnlyDigest,
    loopSlug: askOnlySlug,
    manifest: { id: askOnlySlug, capabilities: ['ask'], checkout: 'none' },
    bundle: 'ask'
  })
  yield* deployedLoop({
    workspaceId,
    digest: writerDigest,
    loopSlug: writerSlug,
    manifest: { id: writerSlug, capabilities: ['agent_work', 'change_request'], checkout: 'none' },
    bundle: 'writer'
  })
  yield* deployedLoop({
    workspaceId,
    digest: browserDigest,
    loopSlug: browserSlug,
    manifest: { id: browserSlug, capabilities: [], checkout: 'none', network: 'open' },
    bundle: 'browser'
  })
  yield* deployedLoop({
    workspaceId,
    digest: fetcherDigest,
    loopSlug: fetcherSlug,
    manifest: { id: fetcherSlug, capabilities: [], checkout: 'none', network: { hosts: ['api.example.com'] } },
    bundle: 'fetcher'
  })
  yield* db.insert(teams).values({ id: otherTeamId, organizationId: workspaceId, name: otherTeamId, createdAt: now })
  yield* deployedLoop({
    workspaceId,
    digest: greeterDigest,
    loopSlug: greeterSlug,
    manifest: greeterManifest,
    bundle: 'g'
  })
  yield* deployedLoop({
    workspaceId,
    digest: workspaceLoopDigest,
    loopSlug: workspaceLoopSlug,
    manifest: { ...greeterManifest, id: workspaceLoopSlug, version: '1.2.0', offers: [] },
    bundle: 'w'
  })
  yield* deployedLoop({
    workspaceId,
    digest: readerDigest,
    loopSlug: readerSlug,
    manifest: { id: readerSlug, capabilities: ['agent_work'], checkout: 'read' },
    bundle: 'r'
  })
  yield* deployedLoop({
    workspaceId,
    digest: digestSha256(`${id}:retrospective`, 'hex'),
    loopSlug: retrospectiveSlug,
    manifest: {
      id: retrospectiveSlug,
      capabilities: ['read_transcripts', 'agent_work', 'propose', 'call', 'verify', 'change_request'],
      ownCapabilities: ['read_transcripts', 'agent_work', 'propose'],
      checkout: 'none'
    },
    bundle: 'retrospective'
  })
  yield* deployedLoop({
    workspaceId,
    digest: digestSha256(`${id}:follow-up`, 'hex'),
    loopSlug: followUpSlug,
    manifest: {
      ...greeterManifest,
      id: followUpSlug,
      input: {
        type: 'object',
        properties: { name: { type: 'string' }, revision: { type: 'string' }, branch: { type: 'string' } },
        required: ['name']
      },
      offers: []
    },
    bundle: 'f'
  })
  yield* deployedLoop({
    workspaceId,
    digest: digestSha256(`${id}:task-reader`, 'hex'),
    loopSlug: taskReaderSlug,
    manifest: {
      id: taskReaderSlug,
      capabilities: ['ask', 'agent_work'],
      checkout: 'read',
      input: taskInput,
      outline: [{ kind: 'end', statuses: ['done', 'blocked'], at: 'reader.ts:9' }]
    },
    bundle: 'tr'
  })
  yield* deployedLoop({
    workspaceId,
    digest: digestSha256(`${id}:task-builder`, 'hex'),
    loopSlug: taskBuilderSlug,
    manifest: { id: taskBuilderSlug, capabilities: ['agent_work'], checkout: 'write', input: taskInput },
    bundle: 'tb'
  })
  yield* deployedLoop({
    workspaceId,
    digest: digestSha256(`${id}:change-request-loop`, 'hex'),
    loopSlug: changeRequestLoopSlug,
    manifest: {
      id: changeRequestLoopSlug,
      capabilities: ['agent_work'],
      checkout: 'write',
      input: {
        type: 'object',
        properties: { taskId: { type: 'string' }, changeRequestId: { type: 'string' } },
        required: ['changeRequestId']
      }
    },
    bundle: 'crl'
  })
  yield* deployedLoop({
    workspaceId,
    digest: digestSha256(`${id}:backport`, 'hex'),
    loopSlug: backportSlug,
    manifest: {
      id: backportSlug,
      capabilities: ['agent_work'],
      checkout: 'write',
      input: {
        type: 'object',
        properties: { mergedChangeRequestId: { type: 'string' }, branch: { type: 'string' } },
        required: ['mergedChangeRequestId', 'branch']
      }
    },
    bundle: 'bp'
  })
  yield* deployedLoop({
    workspaceId,
    digest: digestSha256(`${id}:reverter`, 'hex'),
    loopSlug: reverterSlug,
    manifest: {
      id: reverterSlug,
      capabilities: ['agent_work', 'read_change_request', 'write_back'],
      checkout: 'write',
      input: {
        type: 'object',
        properties: {
          changeRequestId: { type: 'string' },
          reason: { type: 'string' },
          reverts: { type: 'boolean' }
        },
        required: ['changeRequestId']
      }
    },
    bundle: 'reverter'
  })
  yield* deployedLoop({
    workspaceId,
    digest: digestSha256(`${id}:change-request-reader`, 'hex'),
    loopSlug: changeRequestReaderSlug,
    manifest: {
      id: changeRequestReaderSlug,
      capabilities: ['agent_work'],
      checkout: 'read',
      input: {
        type: 'object',
        properties: { taskId: { type: 'string' }, changeRequestId: { type: 'string' } },
        required: ['changeRequestId']
      }
    },
    bundle: 'crr'
  })

  for (const [loop, outcome] of [
    ['build', undefined],
    ['research', 'investigation']
  ] as const)
    yield* deployedLoop({
      workspaceId,
      digest: digestSha256(`${id}:${loop}`, 'hex'),
      loopSlug: loop,
      manifest: {
        id: loop,
        title: loop,
        ...(outcome === undefined ? undefined : { outcome }),
        capabilities: loop === 'build' ? ['agent_work', 'call'] : ['agent_work'],
        checkout: loop === 'build' ? 'write' : 'none',
        offers: loop === 'build' ? [{ id: 'build-again', title: 'Build again', loop }] : [],
        input: { ...taskInput, properties: { ...taskInput.properties, outcome: { type: 'string' } } }
      },
      bundle: loop
    })
  yield* db.insert(repoBindings).values({
    id: `${id}-repo`,
    workspaceId,
    teamId,
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: repositoryOwner,
    name: 'platform',
    defaultTargetBranch: 'master',
    createdAt: now,
    updatedAt: now
  })
})

contract('ProgramRunStore journal against Postgres', () => {
  const client = scratchDatabase('program-run-store')
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))

  const objects = Layer.effect(ObjectStorage)(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-checkpoints-' })

      return makeLocalObjectStorage(fs, yield* Path.Path, { baseUrl: 'http://localhost:3000', rootDir, maxBytes: 1024 })
    })
  ).pipe(Layer.provide(BunServices.layer))

  const files = runFileStoreLayer({ maxFileBytes: 1024, maxFilesPerRun: 200 }).pipe(
    Layer.provide(Layer.merge(objects, Layer.succeed(WorkspaceStorage)(makeWorkspaceStorage(quotaBytes))))
  )

  const runtime = ManagedRuntime.make(
    Layer.provideMerge(
      Layer.mergeAll(RunOperationsLive, RunServiceLive, files),
      Layer.provideMerge(ProgramRunStoreLive, Layer.merge(database, objects))
    )
  )

  type Services =
    | ProgramRunStore
    | RunOperations
    | RunService
    | RunFileStore
    | ObjectStorage
    | KitmanDb
    | Notifications
    | InboxQueries
    | TaskCommands
    | TaskProgress

  const run = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

  const reofferEveryExpiredLease = run(withStore(store => store.reofferExpiredLeases())).pipe(
    Effect.repeat({ until: reoffered => reoffered === 0 })
  )

  const failure = <A>(effect: Effect.Effect<A, Error, Services>) =>
    run(Effect.flip(effect)).pipe(Effect.map(error => (error instanceof ApplicationError ? error.code : error.message)))

  beforeAll(() => runtime.runPromise(seed))

  // The file runs past the replicas' stale window under load: without this, later Runs find no Runner online.
  beforeEach(() =>
    runtime.runPromise(
      withDb(db =>
        db
          .update(runnerReplicas)
          .set({ lastHeartbeatAt: toDate(wallClockMillis()) })
          .where(inArray(runnerReplicas.id, [replicaA, replicaB]))
      )
    )
  )

  // Leases expire while the file runs under load, so a Step left active would come up in every later test's claims.
  afterEach(() =>
    runtime.runPromise(
      withDb(db =>
        db
          .update(workUnits)
          .set({ status: 'canceled', settledAt: toDate(wallClockMillis()) })
          .where(and(eq(workUnits.kind, 'agent_step'), eq(workUnits.status, 'active')))
      )
    )
  )

  afterAll(() => runtime.dispose())

  const disposalOf = (objectKey: string) =>
    withDb(db =>
      db
        .select({ bytes: storageDisposals.bytes, purpose: storageDisposals.purpose })
        .from(storageDisposals)
        .where(eq(storageDisposals.objectKey, objectKey))
    )

  const admit = (loop = loopSlug, constraints?: readonly string[]) =>
    Effect.gen(function* () {
      const store = yield* ProgramRunStore

      return yield* store.admit({
        workspaceId,
        teamId,
        loop,
        input: { name: 'Ada' },
        actor: { actorType: 'human', actorId: 'user-1' },
        requestedByUserId: 'user-1',
        ...(constraints === undefined ? undefined : { constraints })
      })
    })

  const claim = (replica: string, now?: Date) =>
    Effect.gen(function* () {
      const store = yield* ProgramRunStore

      return yield* store.claimOrchestration({
        workspaceId,
        teamIds: [teamId],
        runnerId,
        runnerReplicaId: replica,
        capacitySlot: 'slot-1',
        idempotencyKey: createId(),
        leaseDurationSeconds: 60,
        ...(now === undefined ? undefined : { now })
      })
    })

  const leaseOf = (claimed: ClaimedOrchestration): ProgramLease => ({
    workUnitId: claimed.id,
    leaseOwnerId: claimed.lease.leaseOwnerId,
    runnerReplicaId: claimed.lease.runnerReplicaId,
    leaseId: claimed.lease.leaseId,
    attempt: claimed.lease.attempt,
    fencingToken: claimed.lease.fencingToken,
    capacitySlot: claimed.lease.capacitySlot
  })

  /**
   * How often a claim is tried again: after finding nothing, 50 ms apart, and after claiming another's Work Unit or
   * Step, which other files' lease sweeps re-offer. Enough for a loaded machine.
   */
  const lockedClaimWaits = 200
  const othersSkipped = 200

  const claimRun = (runId: string, replica = replicaA) =>
    Effect.gen(function* () {
      // Earlier tests leave Runs on offer; claim until this Run's Work Unit comes up.
      for (let skipped = 0, waited = 0; skipped < othersSkipped && waited < lockedClaimWaits;) {
        const claimed = yield* claim(replica)

        // Another test file's lease sweep may hold the Work Unit for a moment, and a claim skips locked rows.
        if (claimed === undefined) {
          waited++
          yield* Effect.sleep('50 millis')
          continue
        }

        if (claimed.runId === runId) return claimed
        skipped++
        const store = yield* ProgramRunStore
        yield* store.suspend(leaseOf(claimed))
      }

      return yield* Effect.die(`no Work Unit for ${runId}`)
    })

  /** An upload a maker started on `runId` and never completed. */
  const uploading = (runId: string) =>
    withDb(db =>
      db.transaction(tx =>
        Effect.gen(function* () {
          const fileId = createId()
          const objectKey = `${id}/uploads/${fileId}`

          yield* reserveStorage(tx, { workspaceId, purpose: 'run_file', bytes: 7, quotaBytes: 1024 ** 4 })
          yield* tx.insert(runFiles).values({
            id: fileId,
            workspaceId,
            runId,
            step: 'screenshots',
            madeBy: 'program',
            name: fileId,
            contentType: 'text/plain',
            kind: 'text',
            byteSize: 7,
            sha256: digestSha256('started', 'hex'),
            status: 'uploading',
            objectKey,
            slotExpiresAt: toDate(wallClockMillis() + 60_000)
          })

          return { fileId, objectKey }
        })
      )
    )

  const discarded = (upload: { readonly fileId: string; readonly objectKey: string }) =>
    Effect.gen(function* () {
      const [file] = yield* run(
        withDb(db => db.select({ status: runFiles.status }).from(runFiles).where(eq(runFiles.id, upload.fileId)))
      )

      return { status: file?.status, queued: (yield* run(disposalOf(upload.objectKey))).length }
    })

  it.live('discards an upload left open when its Run finishes, and releases its bytes', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const before = (yield* run(withDb(db => workspaceStorageUsage(db, workspaceId)))).run_file
      const upload = yield* run(uploading(admitted.id))

      yield* run(withStore(store => store.finish(lease, { status: 'completed', output: { greeting: 'hi' } })))

      expect(yield* discarded(upload)).toEqual({ status: 'rejected', queued: 1 })
      expect((yield* run(withDb(db => workspaceStorageUsage(db, workspaceId)))).run_file).toEqual(before)
    })
  )

  it.live('discards an upload left open when its Run is stopped', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const upload = yield* run(uploading(admitted.id))

      yield* run(withStore(store => store.stop(admitted.id)))

      expect(yield* discarded(upload)).toEqual({ status: 'rejected', queued: 1 })
    })
  )

  it.live('pins a Run to the newest bundle and offers it to a replica', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      expect(admitted).toMatchObject({ loopDigest: digest, status: 'running' })

      const claimed = yield* run(claimRun(admitted.id))

      expect(claimed).toMatchObject({
        loopDigest: digest,
        input: { name: 'Ada' },
        journal: { activities: {}, deferreds: {} }
      })
      expect(Number(claimed.lease.fencingToken)).toBe(1)
    })
  )

  it.live('refuses a journal write from a stale lease', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      const stale = yield* run(
        Effect.gen(function* () {
          for (let tries = 0; tries < 20; tries++) {
            const claimed = yield* claim(replicaA, toDate(wallClockMillis() - 10 * 60_000))

            if (claimed?.runId === admitted.id) return claimed
          }

          return yield* Effect.die('not claimed')
        })
      )

      const current = yield* run(claimRun(admitted.id, replicaB))

      expect(Number(current.lease.fencingToken)).toBe(Number(stale.lease.fencingToken) + 1)

      const record = (lease: ProgramLease) =>
        withStore(store => store.recordActivity(lease, { name: 'greet', attempt: 1, exit: journalSuccess('hi') }))

      expect(yield* failure(record(leaseOf(stale)))).toBe('stale_lease')
      yield* run(record(leaseOf(current)))

      const journal = yield* run(withStore(store => store.journal(admitted.id)))

      expect(journal.activities).toEqual({ 'greet/1': journalSuccess('hi') })
    })
  )

  it.live('resolves a deferred once and refuses an oversize entry', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const done = (value: string) =>
        withStore(store => store.deferredDone(lease, { name: 'signal', exit: journalSuccess(value) }))

      yield* run(done('first'))
      expect(yield* failure(done('second'))).toBe('deferred_already_resolved')
      expect(yield* failure(done('x'.repeat(300 * 1024)))).toBe('journal_entry_too_large')

      const journal = yield* run(withStore(store => store.journal(admitted.id)))

      expect(journal.deferreds).toEqual({ signal: journalSuccess('first') })
    })
  )

  it.live('keeps the crashes in a row of a program given back unstarted', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const claimLease = Effect.map(claimRun(admitted.id), leaseOf)

      const crash = Effect.flatMap(claimLease, lease =>
        withStore(store => store.release(lease, { reason: 'it exited with code 2' }))
      )

      for (let crashes = 0; crashes < 4; crashes++) expect((yield* run(crash)).exhausted).toBe(false)
      yield* run(
        Effect.flatMap(claimLease, lease => withStore(store => store.releaseUnstarted(lease, 'orchestration')))
      )

      expect((yield* run(crash)).exhausted).toBe(true)
    })
  )

  it.live('fails a Run whose program crashed five times in a row, and tells its Delivery Owner', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      // It begins partway through a credential, which no redaction would recognise, and holds a NUL.
      const written = 'cdefghijklmnop0123456789 Loading the Kit\u0000\nThe Kit carries no Loop "missing"'

      const release = (crashed: boolean) =>
        Effect.flatMap(claimRun(admitted.id), claimed =>
          Effect.map(
            withStore(store =>
              store.release(
                leaseOf(claimed),
                crashed ? { reason: 'it exited with code 2', output: written, outputCut: true } : undefined
              )
            ),
            released => ({ ...released, lease: leaseOf(claimed) })
          )
        )

      // A release that is not a crash starts the count again.
      for (let crash = 0; crash < 4; crash++) expect((yield* run(release(true))).exhausted).toBe(false)
      expect((yield* run(release(false))).exhausted).toBe(false)

      for (let crash = 0; crash < 4; crash++) expect((yield* run(release(true))).exhausted).toBe(false)

      const fifth = yield* run(release(true))

      expect(fifth.exhausted).toBe(true)
      yield* run(
        withStore(store =>
          store.finish(fifth.lease, { status: 'failed', failureSummary: fifth.failureSummary ?? '', died: true })
        )
      )

      const [failed] = yield* run(
        withDb(db =>
          db
            .select({ status: runs.status, failureSummary: runs.failureSummary })
            .from(runs)
            .where(eq(runs.id, admitted.id))
        )
      )

      const told = yield* run(
        withDb(db =>
          db
            .select({ recipient: notifications.recipientUserId })
            .from(notifications)
            .where(
              and(
                eq(notifications.kind, 'run_failed'),
                eq(notifications.subjectKind, 'run'),
                eq(notifications.subjectId, admitted.id)
              )
            )
        )
      )

      expect(failed).toEqual({
        status: 'failed',
        failureSummary:
          'Its program crashed 5 times in a row: it exited with code 2: …Loading the Kit\nThe Kit carries no Loop "missing"'
      })
      expect(told).toEqual([{ recipient: 'user-1' }])
      expect(yield* run(activeWorkUnits(admitted.id))).toBe(0)
    })
  )

  it.live(
    'refuses at its first crash a program whose Kit was built for a Runner protocol Kitman no longer serves',
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())

        const [pinned] = yield* run(
          withDb(db => db.select({ kitVersionId: runs.kitVersionId }).from(runs).where(eq(runs.id, admitted.id)))
        )

        yield* run(
          withDb(db =>
            db
              .update(kitVersions)
              .set({ protocolVersion: 3 })
              .where(eq(kitVersions.id, pinned?.kitVersionId ?? ''))
          )
        )

        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const released = yield* run(withStore(store => store.release(lease, { reason: 'it exited with code 2' })))

        expect(released).toEqual({
          exhausted: true,
          failureSummary: expect.stringMatching(
            /^Kitman refused its program: .* was built for Runner protocol 3, which this Kitman no longer serves/
          )
        })
      })
  )

  it.live('answers a Question only from its options, then offers one resume once the lease is released', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const question = yield* run(
        withStore(store =>
          store.putQuestion(lease, {
            step: 'proceed',
            prompt: 'Proceed?',
            options: ['yes', 'no'],
            deferredName: 'ask/proceed'
          })
        )
      )

      const answer = (value: string) =>
        withStore(store =>
          store.answerQuestion({
            questionId: question.id,
            value,
            answeredByUserId: 'user-1',
            idempotencyKey: createId()
          })
        )

      const waiting = withStore(store => store.waiting(admitted.id))

      expect(yield* run(waiting)).toEqual([{ kind: 'question', name: 'proceed', questionId: question.id }])
      expect(yield* failure(answer('maybe'))).toBe('answer_not_offered')
      expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({})

      // Answered while the Work Unit still holds the Run: the resume waits for its release.
      expect(yield* run(answer('yes'))).toMatchObject({ status: 'answered', answer: { value: 'yes' } })
      expect(yield* run(waiting)).toEqual([])
      expect(yield* failure(answer('no'))).toBe('question_not_open')
      expect(yield* run(activeWorkUnits(admitted.id))).toBe(1)

      yield* run(withStore(store => store.suspend(lease)))
      expect(yield* run(activeWorkUnits(admitted.id))).toBe(1)

      const resumed = yield* run(claimRun(admitted.id, replicaB))

      expect(resumed.journal.deferreds).toEqual({ 'ask/proceed': journalSuccess('yes') })
    })
  )

  it.live(
    "keeps a Question's recommendation and option descriptions, and refuses a recommendation it does not offer",
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))

        const question = yield* run(
          withStore(store =>
            store.putQuestion(lease, {
              step: 'proceed',
              prompt: 'Proceed?',
              options: ['yes', 'no'],
              optionDescriptions: { no: 'Stops the Run.' },
              recommended: 'yes',
              recommendationReason: 'The checks pass.',
              deferredName: 'ask/proceed'
            })
          )
        )

        expect(question).toMatchObject({
          optionDescriptions: { no: 'Stops the Run.' },
          recommended: 'yes',
          recommendationReason: 'The checks pass.'
        })
        expect(question.informationOnly).toBeUndefined()

        expect(
          yield* failure(
            withStore(store =>
              store.putQuestion(lease, {
                step: 'other',
                prompt: 'Proceed?',
                options: ['yes', 'no'],
                recommended: 'maybe',
                recommendationReason: 'Why not.',
                deferredName: 'ask/other'
              })
            )
          )
        ).toBe('recommendation_not_offered')
      })
  )

  it.live('answers a structured Question only with JSON its schema takes, naming what it takes', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const answerSchema = Answer.describe(
        Answer.struct({ approve: Answer.literal(true), why: Answer.optional(Answer.string({ minLength: 4 })) }),
        '{"approve":true}'
      )

      const put = (step: string, declared: Partial<Parameters<ProgramRunStoreValue['putQuestion']>[1]>) =>
        withStore(store =>
          store.putQuestion(lease, {
            step,
            prompt: 'Review it',
            answerSchema,
            recommended: '{"approve":true}',
            recommendationReason: 'It reads right.',
            deferredName: `ask/${step}`,
            ...declared
          })
        )

      const question = yield* run(put('review', {}))

      expect(question).toMatchObject({ freeText: false, answerSchema })

      const answer = (value: string) =>
        withStore(store =>
          store.answerQuestion({
            questionId: question.id,
            value,
            answeredByUserId: 'user-1',
            idempotencyKey: createId()
          })
        )

      for (const refused of ['approve', 'lgtm', '{"approve":false}', '{"approve":true,"why":"ok"}']) {
        const error = yield* run(Effect.flip(answer(refused)))

        expect(error).toMatchObject({ code: 'answer_not_accepted' })
        expect(String(error.message)).toContain('It accepts {"approve":true}')
      }

      expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({})
      expect(yield* run(answer('{"approve":true}'))).toMatchObject({ status: 'answered' })
      expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({
        'ask/review': journalSuccess({ answer: '{"approve":true}', by: 'person' })
      })

      for (const declared of [
        { recommended: 'Approve plan' },
        { default: '{"approve":true,"why":"ok"}' },
        { unattendedAuto: encodeJsonStringSync({ approve: true, why: 'x'.repeat(5000) }) },
        { answerSchema: { type: 'string', pattern: '^a' } },
        { answerSchema: { type: 'number' } },
        { options: ['{"approve":true}'] }
      ])
        expect(yield* failure(put('other', declared))).toBe('question_declaration_invalid')
    })
  )

  it.live('takes any answer to a free-text Question', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const question = yield* run(
        withStore(store => store.putQuestion(lease, { step: 'why', prompt: 'Why?', deferredName: 'ask/why' }))
      )

      expect(question).toMatchObject({ freeText: true })
      expect(question.options).toBeUndefined()

      const answered = yield* run(
        withStore(store =>
          store.answerQuestion({
            questionId: question.id,
            value: 'Because.',
            answeredByUserId: 'user-1',
            idempotencyKey: createId()
          })
        )
      )

      expect(answered).toMatchObject({ status: 'answered', answer: { value: 'Because.' } })
    })
  )

  it.live("an unattended Run takes a Question's default at once, and a late answer is refused saying so", () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      yield* run(
        withDb(db =>
          db
            .update(runs)
            .set({
              triggerJson: {
                event: 'schedule.fired',
                eventId: createId(),
                occurredAt: toIso(wallClockMillis()),
                metadata: { requestedByUserId: 'user-1' }
              }
            })
            .where(eq(runs.id, admitted.id))
        )
      )

      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const question = yield* run(
        withStore(store =>
          store.putQuestion(lease, {
            step: 'fix',
            prompt: 'Start a fix?',
            options: ['Start a fix', 'Not now'],
            default: 'Not now',
            deferredName: 'ask/fix'
          })
        )
      )

      expect(question).toMatchObject({ status: 'answered', answer: { value: 'Not now', byDefault: true } })
      expect(question.answer?.answeredByUserId).toBeUndefined()
      expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({
        'ask/fix': journalSuccess('Not now')
      })

      const late = yield* run(
        Effect.flip(
          withStore(store =>
            store.answerQuestion({
              questionId: question.id,
              value: 'Start a fix',
              answeredByUserId: 'user-1',
              idempotencyKey: createId()
            })
          )
        )
      )

      expect(late.message).toContain('already took this Question\'s default, "Not now"')
    })
  )

  it.live('an attended Run waits for a person, and takes the default only once its timeout passes', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const question = yield* run(
        withStore(store =>
          store.putQuestion(lease, {
            step: 'merge',
            prompt: 'Merge now?',
            options: ['Merge', 'Wait'],
            default: 'Wait',
            timeoutMillis: 1_000,
            deferredName: 'ask/merge'
          })
        )
      )

      expect(question).toMatchObject({ status: 'open', default: 'Wait' })
      // A timeout shorter than a minute waits a minute, so a person is told first.
      const defaultAt = Date.parse(question.defaultAt ?? '')

      expect(defaultAt - Date.parse(question.createdAt)).toBeGreaterThanOrEqual(59_000)

      yield* run(withStore(store => store.answerDueDefaults(toDate(defaultAt - 1_000))))
      expect((yield* run(withStore(store => store.waiting(admitted.id)))).map(waiting => waiting.kind)).toEqual([
        'question'
      ])

      yield* run(withStore(store => store.answerDueDefaults(toDate(defaultAt + 1_000))))

      expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({
        'ask/merge': journalSuccess('Wait')
      })
      expect(yield* run(withStore(store => store.waiting(admitted.id)))).toEqual([])
    })
  )

  it.live(
    "takes a Question's full-auto answer at once in a full-auto Team, and waits for a person in a gated one",
    () =>
      Effect.gen(function* () {
        const put = (step: string) =>
          Effect.gen(function* () {
            const admitted = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(admitted.id)))

            return yield* run(
              withStore(store =>
                store.putQuestion(lease, {
                  step,
                  prompt: 'Merge now?',
                  options: ['Merge', 'Wait'],
                  default: 'Wait',
                  auto: 'Merge',
                  evidence: { review: 'review-1', head: 'abc123' },
                  timeoutMillis: 3_600_000,
                  deferredName: `ask/${step}`
                })
              )
            )
          })

        expect(yield* put('gated')).toMatchObject({ status: 'open', default: 'Wait' })

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .insert(teamDeliverySettings)
              .values({ teamId, workspaceId, delivery: 'auto' })
              .onConflictDoUpdate({
                target: teamDeliverySettings.teamId,
                set: { delivery: 'auto' }
              })
          )
        )

        const auto = yield* put('auto').pipe(
          Effect.ensuring(
            run(
              Effect.flatMap(KitmanDb, db =>
                db
                  .update(teamDeliverySettings)
                  .set({ delivery: 'gated' })
                  .where(eq(teamDeliverySettings.teamId, teamId))
              )
            ).pipe(Effect.orDie)
          )
        )

        expect(auto).toMatchObject({
          status: 'answered',
          default: 'Wait',
          answer: { value: 'Merge', byAuto: true, evidence: { review: 'review-1', head: 'abc123' } }
        })
        expect(auto.answer).not.toHaveProperty('byDefault')

        const late = yield* run(
          Effect.flip(
            withStore(store =>
              store.answerQuestion({
                questionId: auto.id,
                value: 'Wait',
                answeredByUserId: 'user-1',
                idempotencyKey: createId()
              })
            )
          )
        )

        expect(late.message).toBe(
          `Full auto already took this Question's answer, "Merge", so this answer changes nothing`
        )
      })
  )

  it.live(
    "takes a Question's unattended full-auto answer only in a full-auto Team's unattended Run, and asks an attended one",
    () =>
      Effect.gen(function* () {
        const put = (step: string, unattended: boolean) =>
          Effect.gen(function* () {
            const admitted = yield* run(admit())

            if (unattended)
              yield* run(
                withDb(db =>
                  db
                    .update(runs)
                    .set({
                      triggerJson: {
                        event: 'task.entered_pickup',
                        eventId: createId(),
                        occurredAt: toIso(wallClockMillis()),
                        metadata: { requestedByUserId: 'user-1' }
                      }
                    })
                    .where(eq(runs.id, admitted.id))
                )
              )

            const lease = leaseOf(yield* run(claimRun(admitted.id)))

            return yield* run(
              withStore(store =>
                store.putQuestion(lease, {
                  step,
                  prompt: 'Findings still stand. Build again?',
                  options: ['Taken over', 'Build again'],
                  unattendedAuto: 'Build again',
                  deferredName: `ask/${step}`
                })
              )
            )
          })

        expect(yield* put('gated-unattended', true)).toMatchObject({ status: 'open' })

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .insert(teamDeliverySettings)
              .values({ teamId, workspaceId, delivery: 'auto' })
              .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { delivery: 'auto' } })
          )
        )

        const [attended, unattended] = yield* Effect.all([put('attended', false), put('unattended', true)], {
          concurrency: 1
        }).pipe(
          Effect.ensuring(
            run(
              Effect.flatMap(KitmanDb, db =>
                db
                  .update(teamDeliverySettings)
                  .set({ delivery: 'gated' })
                  .where(eq(teamDeliverySettings.teamId, teamId))
              )
            ).pipe(Effect.orDie)
          )
        )

        expect(attended).toMatchObject({ status: 'open' })
        expect(attended).not.toHaveProperty('default')
        expect(unattended).toMatchObject({ status: 'answered', answer: { value: 'Build again', byAuto: true } })
        expect(unattended.answer).not.toHaveProperty('byDefault')
      })
  )

  it.live('takes a due default on the next tick after a transient failure, rather than dropping it', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const question = yield* run(
        withStore(store =>
          store.putQuestion(lease, {
            step: 'deploy',
            prompt: 'Deploy now?',
            options: ['Deploy', 'Wait'],
            default: 'Wait',
            timeoutMillis: 1_000,
            deferredName: 'ask/deploy'
          })
        )
      )

      const due = toDate(Date.parse(question.defaultAt ?? '') + 1_000)
      const fails = sql.identifier(`fail_answer_${question.id.replaceAll('-', '_')}`)

      const dropTrigger = run(
        withDb(db =>
          Effect.andThen(
            db.execute(sql`drop trigger if exists ${fails} on questions`),
            db.execute(sql`drop function if exists ${fails}()`)
          )
        )
      )

      // Answering this Question fails as a serialization failure would, once.
      yield* run(
        withDb(db =>
          Effect.andThen(
            db.execute(
              sql`create function ${fails}() returns trigger language plpgsql as $$ begin if new.id = ${sql.raw(`'${question.id}'`)} and new.status <> old.status then raise exception 'could not serialize' using errcode = '40001'; end if; return new; end $$`
            ),
            db.execute(sql`create trigger ${fails} before update on questions for each row execute function ${fails}()`)
          )
        )
      )

      yield* run(withStore(store => store.answerDueDefaults(due))).pipe(Effect.ensuring(dropTrigger))

      const [kept] = yield* run(
        withDb(db =>
          db
            .select({ status: questions.status, defaultAt: questions.defaultAt })
            .from(questions)
            .where(eq(questions.id, question.id))
        )
      )

      expect(kept).toEqual({ status: 'open', defaultAt: toDate(question.defaultAt ?? '') })

      yield* run(withStore(store => store.answerDueDefaults(due)))
      expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({
        'ask/deploy': journalSuccess('Wait')
      })
    })
  )

  it.live('refuses a default that is not one of the options', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      expect(
        yield* failure(
          withStore(store =>
            store.putQuestion(lease, {
              step: 'odd',
              prompt: 'Odd?',
              options: ['yes', 'no'],
              default: 'maybe',
              deferredName: 'ask/odd'
            })
          )
        )
      ).toBe('default_not_offered')
      expect(
        yield* failure(
          withStore(store =>
            store.putQuestion(lease, {
              step: 'odd-auto',
              prompt: 'Odd?',
              options: ['yes', 'no'],
              auto: 'maybe',
              deferredName: 'ask/odd-auto'
            })
          )
        )
      ).toBe('auto_not_offered')
    })
  )

  it.live('reads what several Runs wait on at once, each Run its own', () =>
    Effect.gen(function* () {
      const firesAt = toDate(wallClockMillis() + 3_600_000)
      const runIds: string[] = []

      for (const name of ['first', 'second']) {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))

        yield* run(
          withStore(store => store.scheduleClock(lease, { name, deferredName: `DurableClock/${name}`, firesAt }))
        )
        yield* run(withStore(store => store.suspend(lease)))
        runIds.push(admitted.id)
      }

      const [first, second] = runIds
      const waiting = yield* run(withStore(store => store.waitingOf([...runIds, `${createId()}-none`])))

      expect([...waiting.keys()].toSorted()).toEqual(runIds.toSorted())
      expect(waiting.get(first ?? '')).toEqual([{ kind: 'clock', name: 'first', firesAt: firesAt.toISOString() }])
      expect(waiting.get(second ?? '')).toEqual([{ kind: 'clock', name: 'second', firesAt: firesAt.toISOString() }])
    })
  )

  it.live('fires a due clock and offers the Run again', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const firesAt = toDate(wallClockMillis() + 500)

      yield* run(
        withStore(store => store.scheduleClock(lease, { name: 'nap', deferredName: 'DurableClock/nap', firesAt }))
      )
      yield* run(withStore(store => store.suspend(lease)))
      expect(yield* run(activeWorkUnits(admitted.id))).toBe(0)
      expect(yield* run(withStore(store => store.waiting(admitted.id)))).toEqual([
        { kind: 'clock', name: 'nap', firesAt: firesAt.toISOString() }
      ])

      yield* Effect.sleep('600 millis')
      yield* run(withStore(store => store.fireDueClocks()))

      // Another test process firing due clocks may hold this one (SKIP LOCKED); wait for whichever fired it to commit.
      yield* run(withStore(store => store.waiting(admitted.id))).pipe(
        // The fired Run's work goes back in the queue, which is no clock wait.
        Effect.repeat({
          until: waits => waits.every(wait => wait.kind === 'queue'),
          schedule: Schedule.spaced('20 millis')
        }),
        Effect.timeout('5 seconds')
      )

      const resumed = yield* run(claimRun(admitted.id))

      expect(resumed.journal.deferreds).toEqual({ 'DurableClock/nap': journalSuccess(null) })
    })
  )

  const launchStep = (
    lease: ProgramLease,
    step: string,
    deferredName = `agent_work/${step}`,
    options: { readonly steers?: 'leave' } = {}
  ) =>
    withStore(store =>
      store.startAgentStep(lease, {
        step,
        deferredName,
        role: 'implementer',
        agentId: 'agent-implementer',
        prompt: `Do ${step}`,
        outputSchema: { type: 'object' },
        ...options
      })
    )

  const claimStep = (
    input: {
      readonly replica?: string
      readonly owner?: string
      readonly now?: Date
      readonly sandboxBackends?: readonly string[]
      readonly harnesses?: readonly string[]
      readonly noDefaultHarness?: boolean
      readonly runner?: string
      readonly idempotencyKey?: string
      readonly appliesChanges?: boolean
    } = {}
  ) =>
    withStore(store =>
      store.claimAgentStep({
        workspaceId,
        pool: 'io',
        teamIds: [teamId],
        runnerId: input.runner ?? runnerId,
        runnerReplicaId: input.replica ?? replicaA,
        capacitySlot: 'slot-1',
        idempotencyKey: input.idempotencyKey ?? createId(),
        harnesses: input.harnesses ?? ['pi'],
        ...((input.harnesses ?? ['pi'])[0] === undefined || input.noDefaultHarness === true
          ? undefined
          : { defaultHarness: (input.harnesses ?? ['pi'])[0] }),
        sandboxBackends: input.sandboxBackends ?? ['srt'],
        appliesChanges: input.appliesChanges ?? true,
        readsProfiles: true,
        leaseDurationSeconds: 60,
        ...(input.owner === undefined ? undefined : { personalOwnerUserId: input.owner }),
        ...(input.now === undefined ? undefined : { now: input.now })
      })
    )

  /**
   * Claims agent Steps until this one comes up, passing over the test's other Steps. Another suite's worker may hold a
   * re-offer of it uncommitted, which the test's own re-offer skips, so nothing on offer is asked again shortly.
   */
  const claimStepOf = (stepAttemptRun: string, input: Parameters<typeof claimStep>[0] = {}) =>
    Effect.gen(function* () {
      for (let skipped = 0, waited = 0; skipped < othersSkipped && waited < lockedClaimWaits;) {
        const claimed = yield* claimStep(input)

        if (claimed === undefined) {
          waited++
          yield* Effect.sleep('50 millis')
        } else if (claimed.run.id === stepAttemptRun) return claimed
        else skipped++
      }

      return yield* Effect.die(`no agent Step for ${stepAttemptRun}`)
    })

  describe('once a test ends', () => {
    it.live('leaves a claimed Step behind', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))

        yield* run(launchStep(lease, 'left-behind'))
        yield* run(claimStepOf(admitted.id))
      })
    )

    it.live('offers later tests none of its Steps, though their leases expire', () =>
      Effect.gen(function* () {
        const leasesExpired = toDate(wallClockMillis() + 60 * 60_000)

        expect(yield* run(claimStep({ now: leasesExpired }))).toBeUndefined()
      })
    )
  })

  const stepLease = (claimed: ClaimedAgentStep): ProgramLease => ({
    workUnitId: claimed.attempt.id,
    leaseOwnerId: claimed.unit.leaseOwnerId ?? '',
    runnerReplicaId: claimed.unit.leaseRunnerReplicaId ?? '',
    leaseId: claimed.unit.leaseId ?? '',
    attempt: claimed.attempt.attempt,
    fencingToken: claimed.unit.fencingToken ?? '',
    capacitySlot: claimed.unit.capacitySlot ?? ''
  })

  it.live('fails an agent Step that runs past its time budget, and tells its Runner to stop', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const launched = yield* run(
        withStore(store =>
          store.startAgentStep(lease, {
            step: 'errand',
            deferredName: 'agent_work/errand',
            role: 'implementer',
            agentId: 'agent-implementer',
            prompt: 'Do errand',
            outputSchema: { type: 'object' },
            timeoutMillis: 300
          })
        )
      )

      yield* run(withStore(store => store.suspend(lease)))

      const claimed = yield* run(claimStepOf(admitted.id))

      expect(claimed.attempt.id).toBe(launched.stepAttemptId)
      yield* Effect.sleep('400 millis')
      yield* run(withStore(store => store.fireDueClocks()))

      // Another test process firing due clocks may hold this one (SKIP LOCKED); wait for whichever fired it to commit.
      const heartbeat = yield* run(withStore(store => store.heartbeatAgentStep(stepLease(claimed)))).pipe(
        Effect.repeat({ until: beat => beat.settled, schedule: Schedule.spaced('20 millis') }),
        Effect.timeout('5 seconds')
      )

      expect(heartbeat.settled).toBe(true)

      const [attempt] = yield* run(
        withDb(db =>
          db
            .select({ status: stepAttempts.status, failureSummary: stepAttempts.failureSummary })
            .from(stepAttempts)
            .where(eq(stepAttempts.id, launched.stepAttemptId))
        )
      )

      expect(attempt).toEqual({ status: 'failed', failureSummary: 'The Step ran past its time budget' })

      const resumed = yield* run(claimRun(admitted.id))

      expect(resumed.journal.deferreds['agent_work/errand']).toEqual(
        journalFailure(JournalStepFailed.make({ step: 'errand', reason: 'The Step ran past its time budget' }))
      )
    })
  )

  it.live('an agent Step that settles leaves no Question of its own open', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'draft'))

      yield* run(withStore(store => store.suspend(lease)))

      const claimed = yield* run(claimStepOf(admitted.id, { replica: replicaB }))
      const questionId = `${admitted.id}-question`

      yield* run(
        withDb(db =>
          db.insert(questions).values({
            id: questionId,
            workspaceId,
            teamId,
            runId: admitted.id,
            stepKey: 'draft',
            waitId: `${admitted.id}-wait`,
            prompt: 'Which branch?',
            stepAttemptId: launched.stepAttemptId,
            responderPolicyJson: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
            status: 'open'
          })
        )
      )
      yield* run(
        withStore(store => store.completeAgentStep(stepLease(claimed), { status: 'failed', failureSummary: 'crashed' }))
      )

      const [question] = yield* run(
        withDb(db => db.select({ status: questions.status }).from(questions).where(eq(questions.id, questionId)))
      )

      expect(question).toEqual({ status: 'cancelled' })
    })
  )

  it.live('an agent Step that fails stores its summary with no credential in it', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'draft'))

      yield* run(withStore(store => store.suspend(lease)))

      const claimed = yield* run(claimStepOf(admitted.id, { replica: replicaB }))
      const token = ['ghp', 'K1tmanTestOnlyNotARealToken0000000000'].join('_')

      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(claimed), {
            status: 'failed',
            failureSummary: `git push failed with ${token} in the remote URL`
          })
        )
      )

      const [attempt] = yield* run(
        withDb(db =>
          db
            .select({ failureSummary: stepAttempts.failureSummary })
            .from(stepAttempts)
            .where(eq(stepAttempts.id, launched.stepAttemptId))
        )
      )

      expect(attempt?.failureSummary).toMatch(/^git push failed with ?\[REDACTED:credential\] in the remote URL$/u)
    })
  )

  it.live('an agent Step the Runner failed with an error class fails its Step with that code', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      yield* run(launchStep(lease, 'draft'))
      yield* run(withStore(store => store.suspend(lease)))

      const claimed = yield* run(claimStepOf(admitted.id, { replica: replicaB }))

      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(claimed), {
            status: 'failed',
            failureSummary: 'It conflicts with the branch',
            failureClass: 'BranchConflict'
          })
        )
      )

      const { deferreds } = yield* run(withStore(store => store.journal(admitted.id)))

      expect(Object.values(deferreds)).toEqual([
        journalFailure(
          JournalStepFailed.make({ step: 'draft', reason: 'It conflicts with the branch', code: 'BranchConflict' })
        )
      ])
    })
  )

  it.live('a Run that settles leaves none of its Questions open', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const questionId = `${admitted.id}-question`

      yield* run(
        withDb(db =>
          db.insert(questions).values({
            id: questionId,
            workspaceId,
            teamId,
            runId: admitted.id,
            stepKey: 'sync',
            waitId: `${admitted.id}-wait`,
            prompt: 'Retry the fetch?',
            responderPolicyJson: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
            status: 'open'
          })
        )
      )
      yield* run(withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'crashed' })))

      const [question] = yield* run(
        withDb(db => db.select({ status: questions.status }).from(questions).where(eq(questions.id, questionId)))
      )

      expect(question).toEqual({ status: 'cancelled' })
    })
  )

  it.live('adds what a parked attempt and its resumption spent, and shows the Run’s total and each Step’s', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'draft'))
      yield* run(withStore(store => store.suspend(lease)))

      const parked = yield* run(claimStepOf(admitted.id))
      yield* run(
        withStore(store => store.releaseAgentStep(stepLease(parked), { input: 100, output: 20, cached: 3_000 }))
      )

      const resumed = yield* run(claimStepOf(admitted.id))
      expect(resumed.attempt.id).toBe(launched.stepAttemptId)
      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ submittedOutputJson: { summary: 'drafted' } })
            .where(eq(stepAttempts.id, launched.stepAttemptId))
        )
      )
      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(resumed), {
            status: 'completed',
            tokens: { input: 50, output: 5, cached: 1_000 }
          })
        )
      )

      const shown = yield* run(withOperations(operations => operations.show(admitted.id)))
      const spent = { input: 150, output: 25, cached: 4_000 }

      expect(shown.tokens).toEqual(spent)
      expect(shown.steps).toContainEqual(
        expect.objectContaining({
          name: 'draft',
          tokens: spent,
          attempts: [expect.objectContaining({ id: launched.stepAttemptId, tokens: spent })]
        })
      )
    })
  )

  it.live('adds once what an attempt’s Harness spent after its Run was stopped under it', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'draft'))
      yield* run(withStore(store => store.suspend(lease)))

      const claimed = yield* run(claimStepOf(admitted.id))
      yield* run(withStore(store => store.stop(admitted.id)))

      const canceled = {
        status: 'canceled',
        failureSummary: 'Cancellation requested',
        tokens: { input: 70, output: 7, cached: 700 }
      } as const

      // The Runner's report is retried when its reply is lost.
      yield* run(withStore(store => store.completeAgentStep(stepLease(claimed), canceled)))
      yield* run(withStore(store => store.completeAgentStep(stepLease(claimed), canceled)))

      const shown = yield* run(withOperations(operations => operations.show(admitted.id)))

      expect(shown.steps.find(step => step.name === 'draft')?.attempts).toContainEqual(
        expect.objectContaining({ id: launched.stepAttemptId, status: 'canceled', tokens: canceled.tokens })
      )
    })
  )

  it.live('adds what a settled attempt’s Harness spent as its Runner gives the lease back', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'draft'))
      yield* run(withStore(store => store.suspend(lease)))

      const claimed = yield* run(claimStepOf(admitted.id))
      yield* run(withStore(store => store.stop(admitted.id)))
      const spent = { input: 10, output: 1, cached: 100 }

      const released = yield* Effect.exit(run(withStore(store => store.releaseAgentStep(stepLease(claimed), spent))))

      // Another Runner's lease reports nothing for this one.
      yield* Effect.exit(
        run(
          withStore(store =>
            store.releaseAgentStep(
              { ...stepLease(claimed), fencingToken: 'another' },
              { input: 1, output: 1, cached: 1 }
            )
          )
        )
      )

      expect(released._tag).toBe('Failure')
      const shown = yield* run(withOperations(operations => operations.show(admitted.id)))

      expect(shown.steps.find(step => step.name === 'draft')?.attempts).toContainEqual(
        expect.objectContaining({ id: launched.stepAttemptId, tokens: spent })
      )
    })
  )

  it.live('totals exactly what a Run and its Child Runs at any depth spent beside the Run’s own', () =>
    Effect.gen(function* () {
      const spend = (runId: string, input: number) =>
        Effect.gen(function* () {
          const claimed = yield* run(claimStepOf(runId))

          yield* run(
            withStore(store =>
              store.completeAgentStep(stepLease(claimed), {
                status: 'failed',
                failureSummary: 'crashed',
                tokens: { input, output: 1, cached: 10 }
              })
            )
          )
        })

      const callFrom = (lease: ProgramLease, step: string) =>
        run(
          withStore(store =>
            store.admitChild(lease, { step, loop: loopSlug, input: { name: step }, deferredName: `call/${step}` })
          )
        )

      const launchIn = (lease: ProgramLease) =>
        Effect.gen(function* () {
          yield* run(launchStep(lease, 'draft'))
          yield* run(withStore(store => store.suspend(lease)))
        })

      const top = yield* run(admit())
      const topLease = leaseOf(yield* run(claimRun(top.id)))
      const child = yield* callFrom(topLease, 'review')
      const sibling = yield* callFrom(topLease, 'docs')
      yield* run(withStore(store => store.suspend(topLease)))

      const childLease = leaseOf(yield* run(claimRun(child.runId)))
      const grandchild = yield* callFrom(childLease, 'fix')
      yield* launchIn(childLease)
      yield* launchIn(leaseOf(yield* run(claimRun(sibling.runId))))
      yield* launchIn(leaseOf(yield* run(claimRun(grandchild.runId))))

      const shownOf = (runId: string) => run(withOperations(operations => operations.show(runId)))

      expect((yield* shownOf(top.id)).tokensWithChildRuns).toBeUndefined()

      // Each count a JS number holds exactly, but not their total.
      yield* spend(child.runId, Number.MAX_SAFE_INTEGER)
      yield* spend(sibling.runId, 20)
      yield* spend(grandchild.runId, 3)

      const shownTop = yield* shownOf(top.id)

      expect(new Map(shownTop.runsBelow?.map(below => [below.runId, below.parentRunId]))).toEqual(
        new Map([
          [child.runId, top.id],
          [sibling.runId, top.id],
          [grandchild.runId, child.runId]
        ])
      )
      expect(shownTop.tokens).toBeUndefined()
      expect(shownTop.tokensWithChildRuns).toEqual({ input: '9007199254741014', output: '3', cached: '30' })

      const shownChild = yield* shownOf(child.runId)

      expect(shownChild.tokens).toEqual({ input: Number.MAX_SAFE_INTEGER, output: 1, cached: 10 })
      expect(shownChild.tokensWithChildRuns).toEqual({ input: '9007199254740994', output: '2', cached: '20' })

      const shownLeaf = yield* shownOf(grandchild.runId)

      expect(shownLeaf.tokensWithChildRuns).toEqual({ input: '3', output: '1', cached: '10' })
    })
  )

  it.live('counts a failed attempt’s tokens once when a resume starts its Step again', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(launchStep(lease, 'draft'))
      yield* run(withStore(store => store.suspend(lease)))

      const spent = { input: 100, output: 10, cached: 1_000 }
      const claimed = yield* run(claimStepOf(admitted.id))
      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(claimed), { status: 'failed', failureSummary: 'crashed', tokens: spent })
        )
      )

      const woken = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(withStore(store => store.finish(woken, { status: 'failed', failureSummary: 'crashed' })))
      yield* run(withOperations(operations => operations.resume(admitted.id)))

      const shown = yield* run(withOperations(operations => operations.show(admitted.id)))

      expect(shown.steps[0]?.attempts.map(attempt => attempt.tokens)).toEqual([spent, undefined])
      expect(shown.tokens).toEqual(spent)
    })
  )

  it.live('records that an attempt’s Harness reported no tokens', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'draft'))
      yield* run(withStore(store => store.suspend(lease)))

      const claimed = yield* run(claimStepOf(admitted.id))
      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(claimed), { status: 'failed', failureSummary: 'crashed', tokens: 'none' })
        )
      )

      const shown = yield* run(withOperations(operations => operations.show(admitted.id)))

      expect(shown.tokens).toBeUndefined()
      expect(shown.steps.find(step => step.name === 'draft')?.attempts).toContainEqual(
        expect.objectContaining({ id: launched.stepAttemptId, tokens: 'none' })
      )
    })
  )

  it.live('launches an agent Step once, holds no lease while it runs, and resumes the Run on its revision', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'draft'))

      expect(yield* run(launchStep(lease, 'draft'))).toEqual(launched)
      yield* run(withStore(store => store.suspend(lease)))
      expect(yield* run(activeWorkUnits(admitted.id))).toBe(0)
      expect(yield* run(withStore(store => store.waiting(admitted.id)))).toEqual([
        { kind: 'step', name: 'draft', stepAttemptId: launched.stepAttemptId },
        expect.objectContaining({ kind: 'queue', workUnitId: launched.stepAttemptId })
      ])

      const claimed = yield* run(claimStepOf(admitted.id, { replica: replicaB }))

      expect(claimed).toMatchObject({
        attempt: { id: launched.stepAttemptId, checkout: 'write', branch: `kitman/run/${admitted.id}` },
        launch: { prompt: 'Do draft', harness: 'pi' },
        handoff: []
      })

      const heartbeat = withStore(store => store.heartbeatAgentStep(stepLease(claimed)))

      const expiry = withDb(db =>
        db.select({ at: workUnits.leaseExpiresAt }).from(workUnits).where(eq(workUnits.id, launched.stepAttemptId))
      ).pipe(Effect.map(rows => rows[0]?.at?.getTime() ?? 0))

      const leasedUntil = yield* run(expiry)

      expect(yield* run(withStore(store => store.heartbeatAgentStep(stepLease(claimed), 3_600)))).toEqual({
        settled: false,
        outputSubmitted: false,
        outputMerged: false,
        questionOpen: false
      })
      expect(yield* run(expiry)).toBeGreaterThan(leasedUntil)
      // A fenced-out lease renews nothing.
      expect(
        yield* failure(withStore(store => store.heartbeatAgentStep({ ...stepLease(claimed), fencingToken: '0' })))
      ).toBe('stale_lease')
      expect(yield* run(heartbeat)).toEqual({
        settled: false,
        outputSubmitted: false,
        outputMerged: false,
        questionOpen: false
      })
      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ submittedOutputJson: { summary: 'drafted' } })
            .where(eq(stepAttempts.id, launched.stepAttemptId))
        )
      )
      expect(yield* run(heartbeat)).toEqual({
        settled: false,
        outputSubmitted: true,
        outputMerged: false,
        questionOpen: false
      })
      // A merge Step's Runner commits its merge only on an Output that answers `merged`.
      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ submittedOutputJson: { status: 'merged', settled: [] } })
            .where(eq(stepAttempts.id, launched.stepAttemptId))
        )
      )
      expect(yield* run(heartbeat)).toMatchObject({ outputSubmitted: true, outputMerged: true })
      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ submittedOutputJson: { summary: 'drafted' } })
            .where(eq(stepAttempts.id, launched.stepAttemptId))
        )
      )
      yield* run(
        withStore(store => store.completeAgentStep(stepLease(claimed), { status: 'completed', revision: 'abc123' }))
      )
      expect(yield* run(heartbeat)).toEqual({
        settled: true,
        outputSubmitted: false,
        outputMerged: false,
        questionOpen: false
      })
      expect((yield* run(withOperations(operations => operations.show(admitted.id)))).steps).toContainEqual(
        expect.objectContaining({
          name: 'draft',
          attempts: [
            expect.objectContaining({ id: launched.stepAttemptId, output: { summary: 'drafted' }, revision: 'abc123' })
          ]
        })
      )

      const resumed = yield* run(claimRun(admitted.id))

      expect(resumed.journal.deferreds).toEqual({ 'agent_work/draft': journalSuccess({ summary: 'drafted' }) })

      const next = yield* run(launchStep(leaseOf(resumed), 'review'))
      yield* run(withStore(store => store.suspend(leaseOf(resumed))))

      const review = yield* run(claimStepOf(admitted.id))

      expect(review.attempt).toMatchObject({ id: next.stepAttemptId, baseRevision: 'abc123' })
      expect(review.runBaseRevision).toBe(`origin/${review.repoBinding?.defaultTargetBranch}`)
      expect(review.baselineBranch).toBe(review.run.baseBranch)
    })
  )

  it.live("names a Task's write Run branch by its Team's standard template", () =>
    Effect.gen(function* () {
      const taskId = `${id}-branch-task`

      yield* run(
        withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 9725 }))
      )

      const admitted = yield* run(
        withStore(store =>
          store.admit({
            workspaceId,
            teamId,
            loop: loopSlug,
            input: { name: 'Ada' },
            actor: { actorType: 'human', actorId: 'user-1' },
            requestedByUserId: 'user-1',
            taskId
          })
        )
      )

      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      yield* run(launchStep(lease, 'draft'))
      yield* run(withStore(store => store.suspend(lease)))

      const claimed = yield* run(claimStepOf(admitted.id, { replica: replicaB }))

      expect(claimed.attempt.branch).toBe('feature/GRT-9725')
    })
  )

  it.live(
    "gives a base sync's Output the Runner's catch-up report, target commit, head and clean merge, never ones the agent wrote",
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit(loopSlug))

        const report: CatchUp = {
          from: 'a'.repeat(40),
          head: 'b'.repeat(40),
          conflicted: [],
          rewritten: [],
          changed: [],
          truncated: false
        }

        const target = 'c'.repeat(40)

        const forged = {
          status: 'merged',
          settled: [],
          catchUp: report,
          base: 'd'.repeat(40),
          head: 'e'.repeat(40),
          forged: true
        }

        const sync = (
          lease: ProgramLease,
          step: string,
          runner: {
            readonly catchUp?: CatchUp
            readonly syncedTarget?: string
            readonly cleanSync?: 'up_to_date' | 'merged'
            readonly tokens?: AttemptTokens
          },
          answer: JsonObject | null = forged
        ) =>
          Effect.gen(function* () {
            const launched = yield* run(launchStep(lease, step, `sync/${step}`))
            yield* run(withStore(store => store.suspend(lease)))
            const claimed = yield* run(claimStepOf(admitted.id))

            if (answer !== null)
              yield* run(
                withDb(db =>
                  db
                    .update(stepAttempts)
                    .set({ submittedOutputJson: answer })
                    .where(eq(stepAttempts.id, launched.stepAttemptId))
                )
              )
            yield* run(
              withStore(store =>
                store.completeAgentStep(stepLease(claimed), {
                  status: 'completed',
                  revision: report.head,
                  ...runner
                })
              )
            )

            const resumed = yield* run(claimRun(admitted.id))

            return { deferred: resumed.journal.deferreds[`sync/${step}`], lease: leaseOf(resumed) }
          })

        const reported = { ...report, changed: ['src/b.ts'] }

        const first = yield* sync(leaseOf(yield* run(claimRun(admitted.id))), 'sync:1', {
          catchUp: reported,
          syncedTarget: target
        })

        expect(first.deferred).toEqual(
          journalSuccess({
            status: 'merged',
            settled: [],
            forged: true,
            catchUp: reported,
            base: target,
            head: report.head
          })
        )
        const second = yield* sync(first.lease, 'sync:2', {})

        expect(second.deferred).toEqual(
          journalSuccess({ status: 'merged', settled: [], forged: true, head: report.head })
        )

        // An agent whose own `git merge` met the sandbox's read-only git directory answers conflict to a committed merge.
        const readOnly = { status: 'conflict', files: ['.git'], reason: 'read-only' }

        const third = yield* sync(second.lease, 'sync:3', { syncedTarget: target, cleanSync: 'merged' }, readOnly)

        expect(third.deferred).toEqual(
          journalSuccess({ status: 'merged', settled: [], base: target, head: report.head })
        )

        // Its agent ran, so its Runner reports what it spent.
        const fourth = yield* sync(
          third.lease,
          'sync:4',
          { syncedTarget: target, cleanSync: 'up_to_date', tokens: 'none' },
          readOnly
        )

        expect(fourth.deferred).toEqual(journalSuccess({ status: 'up_to_date', base: target, head: report.head }))

        // The Runner starts no agent for a merge with nothing to settle or run after it, so none submits an Output.
        const fifth = yield* sync(fourth.lease, 'sync:5', { syncedTarget: target, cleanSync: 'up_to_date' }, null)

        expect(fifth.deferred).toEqual(journalSuccess({ status: 'up_to_date', base: target, head: report.head }))

        const rewritten = { ...report, rewritten: ['migrations/0001.sql'], changed: ['migrations/0001.sql'] }

        expect(
          (yield* sync(fifth.lease, 'sync:6', { catchUp: rewritten, syncedTarget: target, cleanSync: 'merged' }, null))
            .deferred
        ).toEqual(
          journalSuccess({ status: 'merged', settled: [], catchUp: rewritten, base: target, head: report.head })
        )

        const ranAgent = yield* run(
          withDb(db =>
            db
              .select({ deferredName: stepAttempts.deferredName, ranAgent: launchedColumns.ranAgent })
              .from(stepAttempts)
              .where(
                and(
                  eq(stepAttempts.runId, admitted.id),
                  inArray(stepAttempts.deferredName, ['sync/sync:4', 'sync/sync:5'])
                )
              )
          )
        )

        expect(new Map(ranAgent.map(row => [row.deferredName, row.ranAgent]))).toEqual(
          new Map([
            ['sync/sync:4', true],
            ['sync/sync:5', false]
          ])
        )
      })
  )

  it.live(
    "launches an applyChange Step on a merged ChangeRequest's merge revision, and gives its Output the Runner's account",
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit(loopSlug))

        const [ran] = yield* run(
          withDb(db => db.select({ repoBindingId: runs.repoBindingId }).from(runs).where(eq(runs.id, admitted.id)))
        )

        const repoBindingId = ran?.repoBindingId ?? ''
        const revision = 'a'.repeat(40)
        const head = 'b'.repeat(40)

        const seed = (
          name: string,
          change: {
            readonly status: 'open' | 'merged'
            readonly mergeRevision?: string
            readonly repoBindingId?: string
            readonly teamId?: string | null
          }
        ) =>
          withDb(db =>
            Effect.gen(function* () {
              const now = toDate(wallClockMillis())
              const changeRequestId = `${id}-apply-${name}`

              yield* db.insert(changeRequests).values({
                id: changeRequestId,
                workspaceId,
                teamId: change.teamId === undefined ? teamId : change.teamId,
                repoBindingId: change.repoBindingId ?? repoBindingId,
                provider: 'gitlab',
                host: 'gitlab.com',
                owner: repositoryOwner,
                repositoryName: 'platform',
                providerRepositoryId: '42',
                url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/${name}`,
                externalId: `apply-${name}`,
                title: `Change ${name}`,
                sourceBranch: `change-${name}`,
                targetBranch: 'master',
                status: change.status,
                providerMetadataJson: { headCommitSha: head },
                ...(change.mergeRevision === undefined ? undefined : { mergeRevision: change.mergeRevision }),
                lastObservedAt: now,
                createdByActorType: 'human',
                createdByActorId: 'user-1',
                createdAt: now,
                updatedAt: now
              })

              return changeRequestId
            })
          )

        const merged = yield* run(seed('merged', { status: 'merged', mergeRevision: revision }))
        const open = yield* run(seed('open', { status: 'open' }))
        const unrevised = yield* run(seed('unrevised', { status: 'merged' }))
        const otherTeams = yield* run(seed('other-team', { status: 'merged', mergeRevision: revision, teamId: null }))

        const launchApply = (lease: ProgramLease, step: string, changeRequestId: string, revert?: boolean) =>
          withStore(store =>
            store.startAgentStep(lease, {
              step,
              deferredName: `apply/${step}`,
              role: 'implementer',
              agentId: 'agent-implementer',
              prompt: `Do ${step}`,
              outputSchema: { type: 'object' },
              applyChange: { changeRequestId, ...(revert === undefined ? undefined : { revert }) }
            })
          )

        const lease = leaseOf(yield* run(claimRun(admitted.id)))

        for (const [refused, why] of [
          [open, 'it is not merged'],
          [unrevised, 'its forge has not said which revision it merged as yet'],
          [`${id}-apply-missing`, "it is not in this Run's Team"],
          [otherTeams, "it is not in this Run's Team"]
        ] as const) {
          const failure = yield* run(Effect.flip(launchApply(lease, 'apply:refused', refused)))

          expect(failure).toMatchObject({ code: 'step_refused' })
          expect(failure.message).toContain(why)
        }

        expect(
          yield* run(
            Effect.flip(
              withStore(store =>
                store.startAgentStep(lease, {
                  step: 'apply:synced',
                  deferredName: 'apply/apply:synced',
                  role: 'implementer',
                  agentId: 'agent-implementer',
                  prompt: 'Do apply:synced',
                  outputSchema: { type: 'object' },
                  mergeTarget: 'master',
                  applyChange: { changeRequestId: merged }
                })
              )
            )
          )
        ).toMatchObject({
          code: 'step_refused',
          message: expect.stringContaining('both merges a target and applies a change')
        })

        const apply = (
          lease: ProgramLease,
          step: string,
          appliedChange: RunnerAppliedChange | undefined,
          answer: JsonObject | null,
          revert?: boolean
        ) =>
          Effect.gen(function* () {
            const launched = yield* run(launchApply(lease, step, merged, revert))
            yield* run(withStore(store => store.suspend(lease)))

            for (let offered = yield* run(claimStep({ appliesChanges: false })); offered !== undefined;) {
              expect(offered.run.id).not.toBe(admitted.id)
              offered = yield* run(claimStep({ appliesChanges: false }))
            }

            const claimed = yield* run(claimStepOf(admitted.id))

            const answered = (output: JsonObject) =>
              withDb(db =>
                db
                  .update(stepAttempts)
                  .set({ submittedOutputJson: output })
                  .where(eq(stepAttempts.id, launched.stepAttemptId))
              )

            if (answer !== null) {
              yield* run(answered({ ...answer, status: 'merged' }))
              expect((yield* run(withStore(store => store.heartbeatAgentStep(stepLease(claimed))))).outputMerged).toBe(
                false
              )

              yield* run(answered(answer))
              expect((yield* run(withStore(store => store.heartbeatAgentStep(stepLease(claimed))))).outputMerged).toBe(
                answer.status === 'applied'
              )
            }

            yield* run(
              withStore(store =>
                store.completeAgentStep(stepLease(claimed), {
                  status: 'completed',
                  revision: 'c'.repeat(40),
                  ...(appliedChange === undefined ? undefined : { appliedChange })
                })
              )
            )

            const resumed = yield* run(claimRun(admitted.id))

            return {
              launch: claimed.launch.applyChange,
              steering: claimed.steering,
              deferred: resumed.journal.deferreds[`apply/${step}`],
              lease: leaseOf(resumed)
            }
          })

        const applied = 'd'.repeat(40)

        // The Runner starts no agent for a change that applied cleanly, so none submits an Output.
        const clean = yield* apply(lease, 'apply:1', { status: 'applied', revision: applied, clean: true }, null)

        expect(clean.launch).toEqual({ revision, head })
        expect(clean.deferred).toEqual(journalSuccess({ status: 'applied', revision: applied, settled: [] }))

        const already = yield* apply(clean.lease, 'apply:2', { status: 'already' }, null, true)

        expect(already.launch).toEqual({ revision, head, revert: true })
        expect(already.deferred).toEqual(journalSuccess({ status: 'already' }))

        const settled = yield* apply(
          already.lease,
          'apply:3',
          { status: 'applied', revision: applied, clean: false },
          { status: 'applied', settled: ['README.md'], revision: 'e'.repeat(40) }
        )

        expect(settled.deferred).toEqual(
          journalSuccess({ status: 'applied', revision: applied, settled: ['README.md'] })
        )

        const conflict = { status: 'conflict', files: ['README.md'], reason: 'both sides rewrote it' }
        const unsettled = yield* apply(settled.lease, 'apply:4', undefined, conflict)

        expect(unsettled.deferred).toEqual(journalSuccess(conflict))
      })
  )

  it.live('checks rules at a write boundary with evidence, and leaves them unchecked, saying why, without it', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit(loopSlug, ['rule:protected_paths:secrets/**']))

      const complete = (step: string, boundary?: BoundaryChange, deferredName?: string) =>
        Effect.gen(function* () {
          const lease = leaseOf(yield* run(claimRun(admitted.id)))
          const launched = yield* run(launchStep(lease, step, deferredName))
          yield* run(withStore(store => store.suspend(lease)))
          const claimed = yield* run(claimStepOf(admitted.id))

          yield* run(
            withDb(db =>
              db
                .update(stepAttempts)
                .set({ submittedOutputJson: { summary: step } })
                .where(eq(stepAttempts.id, launched.stepAttemptId))
            )
          )
          yield* run(
            withStore(store =>
              store.completeAgentStep(stepLease(claimed), {
                status: 'completed',
                revision: `${step}-head`,
                ...(boundary === undefined ? undefined : { boundary })
              })
            )
          )

          return launched.stepAttemptId
        })

      const unchecked = yield* complete('draft')

      const change: BoundaryChange = {
        kind: 'change',
        changedPaths: ['secrets/a.txt'],
        omittedPaths: 0,
        files: [{ path: 'secrets/a.txt', excerpt: '+hunter2', redacted: false, truncated: false }],
        truncated: false
      }

      // A base sync only merges the target in: it is no boundary, and the next Step's judges everything since.
      yield* complete('sync:1', change, 'sync/sync:1')
      // Nor is an applied change: its review was the ChangeRequest's own.
      yield* complete('apply:1', change, 'apply/apply:1')

      const breached = yield* complete('review', change)

      const boundaries = yield* run(
        withDb(db =>
          db
            .select({
              stepAttemptId: runBoundaries.stepAttemptId,
              evidence: runBoundaries.evidenceJson,
              uncheckedReason: runBoundaries.uncheckedReason
            })
            .from(runBoundaries)
            .where(eq(runBoundaries.runId, admitted.id))
            .orderBy(runBoundaries.createdAt)
        )
      )

      expect(boundaries).toEqual([
        {
          stepAttemptId: unchecked,
          evidence: null,
          uncheckedReason: 'The Runner reported no change for this boundary, so its rules went unchecked'
        },
        { stepAttemptId: breached, evidence: expect.objectContaining({ kind: 'change' }), uncheckedReason: null }
      ])

      expect(
        yield* run(
          withDb(db =>
            db
              .select({ constraintId: driftReports.constraintId, status: driftReports.status })
              .from(driftReports)
              .where(eq(driftReports.runId, admitted.id))
          )
        )
      ).toEqual([{ constraintId: 'c1', status: 'correction_sent' }])
    })
  )

  it.live('offers a Step whose Agent requires docker only to a Runner that runs agents in docker', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'build'))

      yield* run(withStore(store => store.suspend(lease)))
      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ launchJson: sql`${stepAttempts.launchJson} || '{"sandbox":"docker"}'::jsonb` })
            .where(eq(stepAttempts.id, launched.stepAttemptId))
        )
      )

      for (let tries = 0; tries < 20; tries++) {
        const claimed = yield* run(claimStep({ sandboxBackends: ['srt'] }))

        if (claimed === undefined) break
        expect(claimed.attempt.id).not.toBe(launched.stepAttemptId)
      }

      const docker = yield* run(claimStepOf(admitted.id, { sandboxBackends: ['srt', 'docker'] }))

      expect(docker).toMatchObject({ attempt: { id: launched.stepAttemptId }, launch: { sandbox: 'docker' } })
    })
  )

  it.live('routes an Agent that names no Harness dynamically, and records the claimed Harness', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'build'))

      yield* run(withStore(store => store.suspend(lease)))

      const recorded = withDb(db =>
        db
          .select({ launch: stepAttempts.launchJson })
          .from(stepAttempts)
          .where(eq(stepAttempts.id, launched.stepAttemptId))
      ).pipe(Effect.map(rows => rows[0]?.launch))

      expect(yield* run(recorded)).toMatchObject({
        harness: 'claude',
        routing: { role: 'implementer', source: 'auto' }
      })

      for (let tries = 0; tries < 20; tries++) {
        const claimed = yield* run(claimStep({ harnesses: [] }))

        if (claimed === undefined) break
        expect(claimed.attempt.id).not.toBe(launched.stepAttemptId)
      }

      const claimed = yield* run(claimStepOf(admitted.id, { harnesses: ['codex', 'claude'] }))

      expect(claimed).toMatchObject({ attempt: { id: launched.stepAttemptId }, launch: { harness: 'claude' } })
      expect((yield* run(recorded))?.harness).toBe('claude')
    })
  )

  it.live('offers a Step whose Agent names a Harness only to a Runner that offers it', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'build'))

      yield* run(withStore(store => store.suspend(lease)))
      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({
              launchJson: sql`${stepAttempts.launchJson} || '{"harness":"pi","choices":[{"harness":"pi"}]}'::jsonb`
            })
            .where(eq(stepAttempts.id, launched.stepAttemptId))
        )
      )

      for (let tries = 0; tries < 20; tries++) {
        const claimed = yield* run(claimStep({ harnesses: ['claude', 'codex'] }))

        if (claimed === undefined) break
        expect(claimed.attempt.id).not.toBe(launched.stepAttemptId)
      }

      const pi = yield* run(claimStepOf(admitted.id, { harnesses: ['claude', 'pi'] }))

      expect(pi).toMatchObject({ attempt: { id: launched.stepAttemptId }, launch: { harness: 'pi' } })
    })
  )

  describe('an Agent’s choices', () => {
    /** Declares an Agent on the Run's Kit version, under an id of its own so other tests resolve as before. */
    const declareAgent = (runId: string, agent: JsonObject) =>
      Effect.gen(function* () {
        const agentId = `agent-${createId()}`

        yield* withDb(db =>
          Effect.gen(function* () {
            const [row] = yield* db.select().from(runs).where(eq(runs.id, runId))

            if (row?.kitVersionId == null) return yield* new TestFailure({ message: 'no Kit version' })
            yield* db
              .update(kitVersions)
              .set({
                declarationsJson: sql`jsonb_set(${kitVersions.declarationsJson}, '{agents}', coalesce(${kitVersions.declarationsJson} -> 'agents', '{}'::jsonb) || jsonb_build_object(${agentId}::text, ${encodeJsonStringSync(agent)}::jsonb))`
              })
              .where(eq(kitVersions.id, row.kitVersionId))
          })
        )

        return agentId
      })

    /** A waiting Step of a new Run, launched by an Agent declaring `agent`. */
    const launchAs = (agent: JsonObject, timeoutMillis?: number) =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const agentId = yield* run(declareAgent(admitted.id, agent))
        const lease = leaseOf(yield* run(claimRun(admitted.id)))

        const launched = yield* run(
          withStore(store =>
            store.startAgentStep(lease, {
              step: 'build',
              deferredName: 'agent_work/build',
              role: 'implementer',
              agentId,
              prompt: 'Do build',
              outputSchema: { type: 'object' },
              ...(timeoutMillis === undefined ? undefined : { timeoutMillis })
            })
          )
        )

        yield* run(withStore(store => store.suspend(lease)))

        return { runId: admitted.id, stepAttemptId: launched.stepAttemptId }
      })

    const launchOf = (stepAttemptId: string) =>
      run(
        withDb(db =>
          db.select({ launch: stepAttempts.launchJson }).from(stepAttempts).where(eq(stepAttempts.id, stepAttemptId))
        ).pipe(Effect.map(rows => rows[0]?.launch))
      )

    const listed = (runId: string) => run(RunService.use(service => service.listStepAttempts(runId)))

    const fellBack = {
      harness: 'claude',
      model: 'opus',
      effort: 'high',
      fallbacks: [{ harness: 'codex', model: 'gpt', effort: 'low' }, { harness: 'pi' }]
    }

    it.live('records the Agent’s choices, and launches its first until a Runner claims the Step', () =>
      Effect.gen(function* () {
        const { stepAttemptId } = yield* launchAs(fellBack)

        expect(yield* launchOf(stepAttemptId)).toMatchObject({
          harness: 'claude',
          model: 'opus',
          effort: 'high',
          choices: [
            { harness: 'claude', model: 'opus', effort: 'high' },
            { harness: 'codex', model: 'gpt', effort: 'low' },
            { harness: 'pi', effort: 'high' }
          ]
        })
      })
    )

    it.live('launches the first choice a Runner offers, and shows the ones it skipped', () =>
      Effect.gen(function* () {
        const { runId, stepAttemptId } = yield* launchAs(fellBack)
        const claimed = yield* run(claimStepOf(runId, { harnesses: ['codex', 'pi'] }))

        const skipped = [{ harness: 'claude', model: 'opus', effort: 'high', reason: 'not_on_runner' }]

        expect(claimed.attempt.id).toBe(stepAttemptId)
        expect(claimed.launch).toMatchObject({ harness: 'codex', model: 'gpt', effort: 'low', skipped })
        expect(yield* listed(runId)).toMatchObject([{ id: stepAttemptId, skippedChoices: skipped }])
      })
    )

    it.live('runs a fallback with no effort at the Agent’s, and with no model on the Harness’s own', () =>
      Effect.gen(function* () {
        const { runId } = yield* launchAs(fellBack)
        const claimed = yield* run(claimStepOf(runId, { harnesses: ['pi'] }))

        expect(claimed.launch).toMatchObject({ harness: 'pi', effort: 'high' })
        expect(claimed.launch.model).toBeUndefined()
        expect(claimed.launch.skipped?.map(choice => choice.harness)).toEqual(['claude', 'codex'])
      })
    )

    it.live('skips nothing on a Runner that offers the first choice, and lists no skipped choices', () =>
      Effect.gen(function* () {
        const { runId } = yield* launchAs(fellBack)
        const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

        expect(claimed.launch).toMatchObject({ harness: 'claude', model: 'opus', effort: 'high' })
        expect(claimed.launch.skipped).toBeUndefined()
        expect((yield* listed(runId))[0]?.skippedChoices).toBeUndefined()
      })
    )

    it.live('leaves a Step to another Runner when this one offers none of its choices', () =>
      Effect.gen(function* () {
        const { runId, stepAttemptId } = yield* launchAs(fellBack)

        for (let tries = 0; tries < 20; tries++) {
          const claimed = yield* run(claimStep({ harnesses: ['opencode'] }))

          if (claimed === undefined) break
          expect(claimed.attempt.id).not.toBe(stepAttemptId)
        }

        expect((yield* run(claimStepOf(runId, { harnesses: ['pi'] }))).attempt.id).toBe(stepAttemptId)
      })
    )

    it.live('launches an Agent that names no Harness on the Runner’s default before any fallback', () =>
      Effect.gen(function* () {
        const { runId } = yield* launchAs({ fallbacks: [{ harness: 'pi' }] })
        const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

        expect(claimed.launch).toMatchObject({ harness: 'claude' })
        expect(claimed.launch.skipped).toBeUndefined()
      })
    )

    it.live('takes a fallback on a Runner with no default, and records the first choice as skipped', () =>
      Effect.gen(function* () {
        const { runId } = yield* launchAs({ effort: 'high', fallbacks: [{ harness: 'pi' }] })
        const claimed = yield* run(claimStepOf(runId, { harnesses: ['pi'], noDefaultHarness: true }))

        expect(claimed.launch).toMatchObject({
          harness: 'pi',
          effort: 'high'
        })
        expect(claimed.launch.skipped?.[0]).toMatchObject({
          harness: 'claude',
          effort: 'high',
          reason: 'not_on_runner'
        })
      })
    )

    it.live('chooses again on a retry, keeping nothing of the earlier attempt’s choice', () =>
      Effect.gen(function* () {
        const { runId, stepAttemptId } = yield* launchAs(fellBack)
        const past = toDate(wallClockMillis() - 10 * 60_000)
        const first = yield* run(claimStepOf(runId, { harnesses: ['codex'], now: past }))

        expect(first.launch).toMatchObject({ harness: 'codex', model: 'gpt', effort: 'low' })

        const retry = yield* run(claimStepOf(runId, { harnesses: ['pi'], replica: replicaB }))

        expect(retry.attempt).toMatchObject({ attempt: 2, retryOfAttemptId: stepAttemptId })
        expect(retry.launch).toMatchObject({ harness: 'pi', effort: 'high' })
        expect(retry.launch.model).toBeUndefined()
        expect(retry.launch.skipped?.map(choice => choice.harness)).toEqual(['claude', 'codex'])
      })
    )

    it.live('clears a retry’s skipped choices and ignored effort when it lands on the first choice', () =>
      Effect.gen(function* () {
        const { runId } = yield* launchAs({
          harness: 'claude',
          fallbacks: [{ harness: 'opencode', effort: 'high' }]
        })

        const past = toDate(wallClockMillis() - 10 * 60_000)
        const first = yield* run(claimStepOf(runId, { harnesses: ['opencode'], now: past }))

        expect(first.launch).toMatchObject({ harness: 'opencode', effort: 'high', effortIgnored: true })

        const retry = yield* run(claimStepOf(runId, { harnesses: ['claude'], replica: replicaB }))

        expect(retry.launch.harness).toBe('claude')
        expect(retry.launch.effort).toBeUndefined()
        expect(retry.launch.effortIgnored).toBeUndefined()
        expect(retry.launch.skipped).toBeUndefined()
      })
    )

    it.live('shows a retry waiting for a Runner as its first choice, not the attempt before it', () =>
      Effect.gen(function* () {
        const { runId } = yield* launchAs(fellBack)

        const claimedAt = wallClockMillis() - 2 * 60 * 60_000

        yield* run(claimStepOf(runId, { harnesses: ['pi'], now: toDate(claimedAt) }))

        const secondAttempt = Effect.gen(function* () {
          // Early enough to leave the leases other files' tests are still working with.
          yield* run(withStore(store => store.reofferExpiredLeases(toDate(claimedAt + 60 * 60_000))))

          return (yield* listed(runId)).find(attempt => attempt.attempt === 2)
        })

        // Another suite's worker may hold this re-offer uncommitted, which the sweep here skips.
        const retry = yield* secondAttempt.pipe(
          Effect.filterOrFail(
            attempt => attempt !== undefined,
            () => 'not retried yet'
          ),
          Effect.retry({ times: 20, schedule: Schedule.spaced('50 millis') })
        )

        expect(retry).toMatchObject({ status: 'waiting' })
        expect(retry.skippedChoices).toBeUndefined()
        expect(yield* launchOf(retry.id)).toMatchObject({ harness: 'claude', model: 'opus', effort: 'high' })
      })
    )

    const parkedOn = (stepAttemptRun: string, harnesses: readonly string[]) =>
      Effect.gen(function* () {
        const first = yield* run(claimStepOf(stepAttemptRun, { harnesses }))

        yield* run(withStore(store => store.releaseAgentStep(stepLease(first))))

        return first
      })

    it.live('keeps a released attempt on the fallback it launched, even where its first choice is offered', () =>
      Effect.gen(function* () {
        const { runId, stepAttemptId } = yield* launchAs(fellBack)
        const first = yield* parkedOn(runId, ['codex'])

        for (let tries = 0; tries < 20; tries++) {
          const claimed = yield* run(claimStep({ harnesses: ['claude'], replica: replicaB }))

          if (claimed === undefined) break
          expect(claimed.attempt.id).not.toBe(stepAttemptId)
        }

        const resumed = yield* run(claimStepOf(runId, { harnesses: ['claude', 'codex'], replica: replicaB }))

        expect(resumed.attempt).toMatchObject({ id: stepAttemptId, attempt: 1 })
        expect(resumed.launch).toEqual(first.launch)
        expect(resumed.launch).toMatchObject({ harness: 'codex', model: 'gpt', effort: 'low' })
        expect(resumed.launch.skipped?.map(choice => choice.harness)).toEqual(['claude'])
      })
    )

    it.live('keeps a released attempt of an Agent naming no Harness on the default it launched on', () =>
      Effect.gen(function* () {
        const { runId, stepAttemptId } = yield* launchAs({})

        yield* parkedOn(runId, ['claude'])

        for (let tries = 0; tries < 20; tries++) {
          const claimed = yield* run(claimStep({ harnesses: ['codex'], replica: replicaB }))

          if (claimed === undefined) break
          expect(claimed.attempt.id).not.toBe(stepAttemptId)
        }

        const resumed = yield* run(claimStepOf(runId, { harnesses: ['claude'], replica: replicaB }))

        expect(resumed.attempt.id).toBe(stepAttemptId)
        expect(resumed.launch.harness).toBe('claude')
      })
    )

    it.live('shows a retry after a resume as its first choice, not the attempt that failed', () =>
      Effect.gen(function* () {
        const { runId, stepAttemptId } = yield* launchAs(fellBack)
        const failed = yield* run(claimStepOf(runId, { harnesses: ['pi'] }))

        yield* run(
          withStore(store =>
            store.completeAgentStep(stepLease(failed), { status: 'failed', failureSummary: 'crashed' })
          )
        )

        const woken = yield* run(claimRun(runId))

        yield* run(withStore(store => store.finish(leaseOf(woken), { status: 'failed', failureSummary: 'crashed' })))
        yield* run(withOperations(operations => operations.resume(runId)))

        const retry = (yield* listed(runId)).find(attempt => attempt.attempt === 2)

        expect(retry).toMatchObject({ status: 'waiting', retryOfAttemptId: stepAttemptId })
        expect(retry?.skippedChoices).toBeUndefined()
        expect(yield* launchOf(retry?.id ?? '')).toMatchObject({ harness: 'claude', model: 'opus', effort: 'high' })
      })
    )

    it.live('claims a Step launched before Agents had choices from its own fields', () =>
      Effect.gen(function* () {
        const { runId, stepAttemptId } = yield* launchAs(fellBack)

        yield* run(
          withDb(db =>
            db
              .update(stepAttempts)
              .set({ launchJson: sql`${stepAttempts.launchJson} - 'choices'` })
              .where(eq(stepAttempts.id, stepAttemptId))
          )
        )

        for (let tries = 0; tries < 20; tries++) {
          const claimed = yield* run(claimStep({ harnesses: ['codex', 'pi'] }))

          if (claimed === undefined) break
          expect(claimed.attempt.id).not.toBe(stepAttemptId)
        }

        const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude'] }))

        expect(claimed.attempt.id).toBe(stepAttemptId)
        expect(claimed.launch).toMatchObject({ harness: 'claude', model: 'opus', effort: 'high' })
        expect(claimed.launch.skipped).toBeUndefined()
      })
    )

    /** Launches a Judgement of Run `runId` as its Kit's `judge` Agent declared as `judge`, then removes that Agent. */
    const launchJudgementAs = (runId: string, judge: Parameters<typeof encodeJsonStringSync>[0]) =>
      withDb(db =>
        Effect.gen(function* () {
          const [row] = yield* db.select().from(runs).where(eq(runs.id, runId))

          if (row?.kitVersionId == null) return yield* new TestFailure({ message: 'no Kit version' })

          yield* db
            .update(kitVersions)
            .set({
              declarationsJson: sql`jsonb_set(${kitVersions.declarationsJson}, '{agents}', coalesce(${kitVersions.declarationsJson} -> 'agents', '{}'::jsonb) || jsonb_build_object('judge', ${encodeJsonStringSync(judge)}::jsonb))`
            })
            .where(eq(kitVersions.id, row.kitVersionId))

          return yield* db
            .transaction(tx =>
              Effect.flatMap(JudgeLauncher, launcher =>
                Effect.flatMap(launcher.route(runId), route =>
                  route.launch({
                    judgementId: createId(),
                    instruction: 'Judge it',
                    untrustedEvidence: 'evidence',
                    outputSchema: { type: 'object' }
                  })
                )
              ).pipe(Effect.provide(judgeLauncherOn(tx)))
            )
            .pipe(
              Effect.ensuring(
                db
                  .update(kitVersions)
                  .set({ declarationsJson: sql`${kitVersions.declarationsJson} #- '{agents,judge}'` })
                  .where(eq(kitVersions.id, row.kitVersionId))
                  .pipe(Effect.orDie)
              )
            )
        })
      )

    it.live('launches a Judgement from its Agent’s choices, and a Runner with only a fallback claims it', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())

        const launched = yield* run(
          launchJudgementAs(admitted.id, {
            harness: 'claude',
            model: 'opus',
            effort: 'high',
            fallbacks: [{ harness: 'pi' }]
          })
        )

        expect(yield* launchOf(launched.stepAttemptId)).toMatchObject({
          harness: 'claude',
          choices: [
            { harness: 'claude', model: 'opus', effort: 'high' },
            { harness: 'pi', effort: 'high' }
          ]
        })

        const claimed = yield* run(claimStepOf(admitted.id, { harnesses: ['pi'] }))

        expect(claimed.attempt.id).toBe(launched.stepAttemptId)
        expect(claimed.launch).toMatchObject({
          harness: 'pi',
          effort: 'high',
          skipped: [{ harness: 'claude', model: 'opus', effort: 'high', reason: 'not_on_runner' }]
        })
        expect(claimed.launch.model).toBeUndefined()
      })
    )

    it.live('launches a tool-less Judgement on its next choice when antigravity, which cannot run one, is first', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())

        const launched = yield* run(
          launchJudgementAs(admitted.id, { harness: 'antigravity', fallbacks: [{ harness: 'claude' }] })
        )

        const claimed = yield* run(claimStepOf(admitted.id, { harnesses: ['antigravity', 'claude'] }))

        expect(claimed.attempt.id).toBe(launched.stepAttemptId)
        expect(claimed.launch.harness).toBe('claude')
      })
    )

    it.live(
      'claims a tool-less Judgement that names no Harness on the next one when the default, antigravity, is held',
      () =>
        Effect.gen(function* () {
          const admitted = yield* run(admit())
          const model = `model-${createId()}`
          const launched = yield* run(launchJudgementAs(admitted.id, { model }))

          expect((yield* launchOf(launched.stepAttemptId))?.choices).toEqual([
            expect.not.objectContaining({ harness: expect.anything() })
          ])

          yield* run(
            withDb(db =>
              db.insert(runnerHarnessHolds).values({
                runnerId,
                workspaceId,
                harness: 'antigravity',
                model,
                reason: 'out_of_quota',
                until: toDate(wallClockMillis() + 86_400_000)
              })
            )
          )

          const claimed = yield* run(claimStepOf(admitted.id, { harnesses: ['antigravity', 'claude'] })).pipe(
            Effect.ensuring(
              run(
                withDb(db =>
                  db
                    .delete(runnerHarnessHolds)
                    .where(
                      and(eq(runnerHarnessHolds.runnerId, runnerId), eq(runnerHarnessHolds.harness, 'antigravity'))
                    )
                )
              ).pipe(Effect.orDie)
            )
          )

          expect(claimed.attempt.id).toBe(launched.stepAttemptId)
          expect(claimed.launch.harness).toBe('claude')
        })
    )

    it.live(
      'offers a tool-less Judgement that names no Harness to no Runner offering only Harnesses that cannot run it',
      () =>
        Effect.gen(function* () {
          const admitted = yield* run(admit())

          yield* run(launchJudgementAs(admitted.id, { model: `model-${createId()}` }))

          for (let tries = 0; tries < 20; tries++) {
            const claimed = yield* run(claimStep({ harnesses: ['antigravity', 'codex'] }))

            if (claimed === undefined) break
            expect(claimed.run.id).not.toBe(admitted.id)
          }
        })
    )

    it.live('cannot launch a tool-less Judgement no choice can run, naming the Agent rule that chose them', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())

        const failure = yield* run(
          Effect.flip(
            launchJudgementAs(admitted.id, {
              harness: 'antigravity',
              fallbacks: [{ harness: 'codex', model: 'gpt-6.3-astra' }]
            })
          )
        )

        expect(failure).toBeInstanceOf(JudgeUnlaunchable)
        expect(failure.message).toContain('judge')
        expect(failure.message).toContain('(kit-pin) chose only antigravity, codex/gpt-6.3-astra')
      })
    )

    it.live('launches a Judgement as the platform judge when no Kit declares one', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())

        const launched = yield* run(
          withDb(db =>
            db.transaction(tx =>
              Effect.flatMap(JudgeLauncher, launcher =>
                Effect.flatMap(launcher.route(admitted.id), route =>
                  route.launch({
                    judgementId: createId(),
                    instruction: 'Judge it',
                    untrustedEvidence: 'evidence',
                    outputSchema: { type: 'object' }
                  })
                )
              ).pipe(Effect.provide(judgeLauncherOn(tx)))
            )
          )
        )

        const launch = yield* launchOf(launched.stepAttemptId)

        expect(launch).toMatchObject({
          routing: { role: 'judge', source: 'auto' },
          choices: expect.arrayContaining([{ harness: 'pi', model: 'openai-codex/gpt-6.3-astra', effort: 'medium' }])
        })
        expect(launch?.choices?.map(choice => choice.harness)).not.toContain('antigravity')
        expect(launch?.choices?.every(choice => choice.harness === 'claude' || choice.harness === 'pi')).toBe(true)
      })
    )

    it.live('leaves a designer Step waiting while a Runner holds its every flagship', () =>
      Effect.gen(function* () {
        const { runId, stepAttemptId } = yield* launchAs({ role: 'designer' })
        const flagships = (yield* launchOf(stepAttemptId))?.choices ?? []
        const harnesses = ['claude', 'antigravity', 'codex', 'pi', 'opencode']
        const holdingRunner = `${id}-holding`

        expect(flagships.map(({ harness, model, effort }) => `${harness}/${model} ${effort}`)).toEqual([
          'claude/opus high',
          'antigravity/claude-opus-5-5 high',
          'codex/gpt-6.3-astra high',
          'pi/openai-codex/gpt-6.3-astra high',
          'antigravity/gemini-4-neon high'
        ])

        const until = toDate(wallClockMillis() + 86_400_000)

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              const [runner] = yield* db.select().from(runners).where(eq(runners.id, runnerId))

              if (runner === undefined) return yield* new TestFailure({ message: 'no Runner' })
              yield* db.insert(runners).values({ ...runner, id: holdingRunner })
              yield* db.insert(runnerHarnessHolds).values(
                flagships.map(({ harness = '', model = '' }) => ({
                  runnerId: holdingRunner,
                  workspaceId,
                  harness,
                  model,
                  reason: 'out_of_quota' as const,
                  until
                }))
              )
            })
          )
        )

        for (let tries = 0; tries < 20; tries++) {
          const claimed = yield* run(claimStep({ harnesses, runner: holdingRunner }))

          if (claimed === undefined) break
          expect(claimed.run.id).not.toBe(runId)
        }

        const [waiting] = yield* run(
          withDb(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, stepAttemptId)))
        )

        expect(waiting?.status).toBe('waiting')
      })
    )

    it.live('fails a designer Step when the Workspace’s policy leaves no flagship', () =>
      Effect.gen(function* () {
        const setMetadata = (metadata: string | null) =>
          run(withDb(db => db.update(organizations).set({ metadata }).where(eq(organizations.id, workspaceId))))

        const admitted = yield* run(admit())
        const agentId = yield* run(declareAgent(admitted.id, { role: 'designer' }))
        const lease = leaseOf(yield* run(claimRun(admitted.id)))

        yield* setMetadata(
          encodeJsonStringSync({
            modelRouting: { disabledHarnesses: ['antigravity', 'codex', 'pi'], disabledModels: ['claude/opus'] }
          })
        )

        const failure = yield* run(
          Effect.flip(
            withStore(store =>
              store.startAgentStep(lease, {
                step: 'design',
                deferredName: 'agent_work/design',
                role: 'designer',
                agentId,
                prompt: 'Design it',
                outputSchema: { type: 'object' }
              })
            )
          )
        ).pipe(Effect.ensuring(setMetadata(null)))

        expect(failure).toMatchObject({
          code: 'no_harness_for_step',
          message: expect.stringContaining('no flagship is enabled')
        })
        expect(yield* listed(admitted.id)).toEqual([])
      })
    )

    it.live('resolves declared fallbacks in order, and ignores malformed entries', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())

        const agentId = yield* run(
          declareAgent(admitted.id, {
            harness: 'claude',
            fallbacks: [
              { harness: 'codex', model: 'gpt', effort: 'low' },
              'pi',
              { model: 'no-harness' },
              { harness: 'pi', effort: 'extreme' },
              { harness: 'pi', model: 3 },
              { harness: 'pi' }
            ]
          })
        )

        const agents = yield* run(withDb(db => programAgents(db, { workspaceId, teamId })))

        expect(agents.find(agent => agent.id === agentId)?.fallbacks).toEqual([
          { harness: 'codex', model: 'gpt', effort: 'low' },
          { harness: 'pi' }
        ])
      })
    )

    describe('a Harness that cannot run', () => {
      afterEach(() =>
        runtime.runPromise(withDb(db => db.delete(runnerHarnessHolds).where(eq(runnerHarnessHolds.runnerId, runnerId))))
      )

      /** A model no other test names, so a hold on it holds back no other test's Step. */
      const ownModel = () => `model-${createId()}`

      const failedToStart = { reason: 'failed_to_start' } as const

      const report = (
        claimed: ClaimedAgentStep,
        harnessHold?: {
          readonly reason: 'out_of_quota' | 'rate_limited' | 'login_refused' | 'failed_to_start'
          readonly until?: string
          readonly scope?: 'step'
        },
        failureSummary = 'herdr-core refused to start the Harness: no such binary',
        tokens?: AttemptTokens
      ) =>
        run(
          withStore(store =>
            store.completeAgentStep(stepLease(claimed), {
              status: 'failed',
              failureSummary,
              ...(harnessHold === undefined ? undefined : { harnessHold }),
              ...(tokens === undefined ? undefined : { tokens })
            })
          )
        )

      const attemptsOf = (runId: string) =>
        run(
          withDb(db =>
            db
              .select()
              .from(stepAttempts)
              .where(and(eq(stepAttempts.runId, runId), eq(stepAttempts.stepKey, 'build')))
              .orderBy(stepAttempts.attempt)
          )
        )

      const holdsOf = (model: string) =>
        run(
          withDb(db =>
            db
              .select()
              .from(runnerHarnessHolds)
              .where(and(eq(runnerHarnessHolds.runnerId, runnerId), eq(runnerHarnessHolds.model, model)))
          )
        )

      const holdUntil = (model: string) =>
        holdsOf(model).pipe(Effect.map(holds => holds.map(hold => hold.until.getTime())))

      /** Claims every Step on offer, failing if one of `runId`'s is among them. */
      const claimNoneOf = (runId: string, harnesses: readonly string[]) =>
        Effect.gen(function* () {
          for (let tries = 0; tries < 20; tries++) {
            const claimed = yield* run(claimStep({ harnesses }))

            if (claimed === undefined) return
            expect(claimed.run.id).not.toBe(runId)
          }
        })

      /** The work signals the Workspace's Runners hear, as they come. */
      const listenForWork = Effect.gen(function* () {
        const [{ database } = { database: '' }] = (yield* run(
          withDb(db => db.execute<{ readonly database: string }>(sql`select current_database() as database`))
        )).rows

        const url = new URL(postgresUrl ?? 'postgres://unused')
        url.pathname = `/${database}`

        const client = yield* Effect.acquireRelease(
          Effect.promise(() => {
            const connecting = new pg.Client({ connectionString: url.toString() })

            return connecting
              .connect()
              .then(() => connecting.query('LISTEN kitman_work_signal_fanout'))
              .then(() => connecting)
          }),
          connected => Effect.promise(() => connected.end())
        )

        const signals: JsonObject[] = []

        client.on('notification', message => {
          const signal = Option.getOrUndefined(decodeJsonStringOption(message.payload ?? 'null'))

          if (RuntimeType.isJsonObject(signal) && signal.workspaceId === workspaceId) signals.push(signal)
        })

        return signals
      })

      /** Has the Runner report `harnesses`. */
      const offers = (harnesses: readonly string[]) =>
        run(
          withDb(db =>
            db
              .update(runners)
              .set({
                capabilitiesJson: sql`${runners.capabilitiesJson} || ${encodeJsonStringSync({ harnesses })}::jsonb`
              })
              .where(eq(runners.id, runnerId))
          )
        )

      it.live('holds a Harness that failed to start, and starts the Step again on its next choice', () =>
        Effect.gen(function* () {
          const model = ownModel()

          const { runId, stepAttemptId } = yield* launchAs({
            harness: 'claude',
            model,
            fallbacks: [{ harness: 'pi', model }]
          })

          const first = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

          expect(first.launch).toMatchObject({ harness: 'claude', model })
          yield* report(first, failedToStart)

          const [hold] = yield* holdsOf(model)

          expect(hold).toMatchObject({ harness: 'claude', model, reason: 'failed_to_start', workspaceId })
          const until = hold?.until.toISOString() ?? ''
          expect(Math.abs((hold?.until.getTime() ?? 0) - wallClockMillis() - 30 * 60_000)).toBeLessThan(60_000)

          const [failed, retried] = yield* attemptsOf(runId)

          expect(failed).toMatchObject({ id: stepAttemptId, status: 'failed' })
          expect(failed?.failureSummary).toContain(`claude with model ${model} failed to start`)
          expect(failed?.failureSummary).toContain(until)
          expect(retried).toMatchObject({ attempt: 2, status: 'waiting', retryOfAttemptId: stepAttemptId })

          const [admitted] = yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, runId))))

          expect(admitted?.status).toBe('running')

          const second = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))
          const skipped = [{ harness: 'claude', model, reason: 'failed_to_start', until }]

          expect(second.attempt).toMatchObject({ attempt: 2 })
          expect(second.launch).toMatchObject({ harness: 'pi', model, skipped })
          expect((yield* listed(runId)).find(attempt => attempt.attempt === 2)?.skippedChoices).toEqual(skipped)
        })
      )

      it.live('starts a Step again without holding its Harness when another session of it runs on the Runner', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const live = yield* launchAs({ harness: 'claude', model })
          const slow = yield* launchAs({ harness: 'claude', model })

          yield* run(claimStepOf(live.runId, { harnesses: ['claude'] }))
          yield* report(yield* run(claimStepOf(slow.runId, { harnesses: ['claude'] })), failedToStart)

          expect(yield* holdsOf(model)).toEqual([])
          const [failed, retried] = yield* attemptsOf(slow.runId)

          expect(failed?.failureSummary).toContain('claude was slow to start while another of its sessions ran')
          expect(retried).toMatchObject({ attempt: 2, status: 'waiting', retryOfAttemptId: slow.stepAttemptId })
          expect((yield* run(claimStepOf(slow.runId, { harnesses: ['claude'] }))).launch).toMatchObject({
            harness: 'claude',
            model
          })
        })
      )

      it.live('keeps the Step’s time budget and what its Harnesses did in a round that sends its Output back', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const fallback = { harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] }
          const { runId } = yield* launchAs(fallback, 60 * 60_000)

          yield* report(
            yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] })),
            { ...failedToStart, scope: 'step' },
            'codex stopped at its sign-in screen'
          )

          const submitting = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

          yield* run(
            withDb(db =>
              db
                .update(stepAttempts)
                .set({
                  submittedOutputJson: {},
                  launchJson: sql`${stepAttempts.launchJson} || '{"loginRestarts": 2, "slowStarts": 1}'::jsonb`
                })
                .where(eq(stepAttempts.id, submitting.attempt.id))
            )
          )
          yield* run(withStore(store => store.completeAgentStep(stepLease(submitting), { status: 'completed' })))

          const lease = leaseOf(yield* run(claimRun(runId)))

          yield* run(
            withStore(store =>
              store.startAgentStep(lease, {
                step: 'build',
                deferredName: 'agent_work#2/build',
                role: 'implementer',
                agentId: submitting.launch.agentId,
                prompt: 'Do build again',
                outputSchema: { type: 'object' },
                timeoutMillis: 60 * 60_000
              })
            )
          )
          yield* run(withStore(store => store.suspend(lease)))

          const [first, , sentBack] = yield* attemptsOf(runId)

          expect(sentBack?.deadlineAt).toEqual(first?.deadlineAt)
          expect(sentBack?.launchJson).toMatchObject({
            failedToStart: [{ harness: 'claude', model }],
            loginRestarts: 2,
            slowStarts: 1
          })

          const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

          expect(claimed.launch).toMatchObject({ harness: 'pi', model, prompt: expect.stringContaining('again') })
          expect(claimed.attempt.deadlineAt).toEqual(first?.deadlineAt)
        })
      )

      it.live('counts slow starts, not attempts, before a slow start holds the Harness', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const live = yield* launchAs({ harness: 'claude', model })
          const slow = yield* launchAs({ harness: 'claude', model })

          yield* run(claimStepOf(live.runId, { harnesses: ['claude'] }))
          yield* run(
            withDb(db => db.update(stepAttempts).set({ attempt: 7 }).where(eq(stepAttempts.id, slow.stepAttemptId)))
          )

          for (let started = 0; started < 2; started++) {
            yield* report(yield* run(claimStepOf(slow.runId, { harnesses: ['claude'] })), failedToStart)
            expect(yield* holdsOf(model)).toEqual([])
          }

          yield* report(yield* run(claimStepOf(slow.runId, { harnesses: ['claude'] })), failedToStart)
          expect(yield* holdsOf(model)).toHaveLength(1)
        })
      )

      it.live('passes over a choice that failed to start for the Step’s own reason, for that Step only', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const agent = { harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] }
          const { runId, stepAttemptId } = yield* launchAs(agent)

          yield* report(
            yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] })),
            { ...failedToStart, scope: 'step' },
            'codex stopped at its sign-in screen'
          )

          expect(yield* holdsOf(model)).toEqual([])
          const [failed, retried] = yield* attemptsOf(runId)

          expect(failed).toMatchObject({ id: stepAttemptId, status: 'failed' })
          expect(failed?.failureSummary).toBe(
            `claude with model ${model} failed to start for this Step, so the Step passes it over: codex stopped at its sign-in screen`
          )
          expect(retried).toMatchObject({ attempt: 2, status: 'waiting', retryOfAttemptId: stepAttemptId })

          const skipped = [{ harness: 'claude', model, reason: 'failed_to_start' }]
          const second = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

          expect(second.attempt).toMatchObject({ attempt: 2 })
          expect(second.launch).toMatchObject({ harness: 'pi', model, skipped })
          expect((yield* listed(runId)).find(attempt => attempt.attempt === 2)?.skippedChoices).toEqual(skipped)

          const other = yield* launchAs(agent)
          const unaffected = yield* run(claimStepOf(other.runId, { harnesses: ['claude', 'pi'] }))

          expect(unaffected.launch).toMatchObject({ harness: 'claude', model })
          expect(unaffected.launch.skipped).toBeUndefined()
        })
      )

      it.live('fails the Step once every choice failed to start for its own reason', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const alone = yield* launchAs({ harness: 'claude', model })

          yield* report(yield* run(claimStepOf(alone.runId, { harnesses: ['claude'] })), {
            ...failedToStart,
            scope: 'step'
          })

          expect((yield* attemptsOf(alone.runId)).map(attempt => attempt.status)).toEqual(['failed'])

          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] })
          const stepOnly = { ...failedToStart, scope: 'step' } as const

          yield* report(yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] })), stepOnly)
          yield* report(yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] })), stepOnly)

          const attempts = yield* attemptsOf(runId)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed', 'failed'])
          expect(attempts[1]?.failureSummary).toContain(`pi with model ${model} failed to start for this Step`)
          expect(yield* holdsOf(model)).toEqual([])
        })
      )

      it.live('keeps a held attempt summary within what a StepAttempt holds', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] })
          const first = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

          yield* report(first, { reason: 'out_of_quota' }, 'x'.repeat(4000))

          const [failed] = yield* attemptsOf(runId)

          expect(failed?.failureSummary).toHaveLength(4000)
          expect(failed?.failureSummary).toContain('is out of quota')
          expect((yield* listed(runId)).find(attempt => attempt.attempt === 1)?.failureSummary).toHaveLength(4000)
        })
      )

      it.live('moves a Pi out of quota to Claude, and fails the Step with the provider’s error once none is left', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'pi', model, fallbacks: [{ harness: 'claude', model }] })
          const harnesses = ['pi', 'claude']

          yield* run(
            withDb(db =>
              db
                .insert(runJournalActivities)
                .values({ runId, name: 'agent_work/build', attempt: 1, exitJson: journalSuccess(null) })
            )
          )
          const first = yield* run(claimStepOf(runId, { harnesses }))

          expect(first.launch).toMatchObject({ harness: 'pi', model })
          yield* report(first, { reason: 'out_of_quota' }, 'Codex error: The usage limit has been reached')

          const second = yield* run(claimStepOf(runId, { harnesses }))

          expect(second.attempt).toMatchObject({ attempt: 2 })
          expect(second.launch).toMatchObject({
            harness: 'claude',
            model,
            skipped: [{ harness: 'pi', model, reason: 'out_of_quota' }]
          })
          yield* report(second, { reason: 'out_of_quota' }, 'You’ve hit your weekly limit')

          const attempts = yield* attemptsOf(runId)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed', 'failed'])
          expect(attempts[0]?.failureSummary).toContain('Codex error: The usage limit has been reached')
          expect(attempts[1]?.failureSummary).toContain('You’ve hit your weekly limit')
        })
      )

      it.live(
        'shows the Step a Runner moved to a fallback with what it ran on and why, and each attempt’s own tokens',
        () =>
          Effect.gen(function* () {
            const model = ownModel()

            const others = [
              { harness: 'claude', model },
              { harness: 'codex', model }
            ]

            const { runId } = yield* launchAs({ harness: 'pi', model, fallbacks: others })
            const harnesses = ['pi', 'claude', 'codex']

            yield* run(
              withDb(db =>
                db
                  .insert(runJournalActivities)
                  .values({ runId, name: 'agent_work/build', attempt: 1, exitJson: journalSuccess(null) })
              )
            )

            const show = () =>
              Effect.map(run(withOperations(operations => operations.show(runId))), shown => ({
                step: shown.steps.find(step => step.name === 'build'),
                node: shown.graph.columns.flat().find(node => node.name === 'build'),
                tokens: shown.tokens
              }))

            const first = yield* run(claimStepOf(runId, { harnesses }))
            const onFirst = yield* show()

            expect(onFirst.step).toBeDefined()
            expect(onFirst.step?.fallback).toBeUndefined()
            expect(onFirst.node).toBeDefined()
            expect(onFirst.node?.fallback).toBeUndefined()

            const spent = { input: 100, output: 10, cached: 1_000 }

            yield* run(
              withStore(store =>
                store.completeAgentStep(stepLease(first), {
                  status: 'failed',
                  failureSummary: 'Codex error: The usage limit has been reached',
                  harnessHold: { reason: 'out_of_quota' },
                  tokens: spent
                })
              )
            )

            const waiting = yield* show()

            expect(waiting.step?.attempts.map(attempt => attempt.tokens)).toEqual([spent, undefined])
            expect(waiting.step?.fallback).toBeUndefined()

            const second = yield* run(claimStepOf(runId, { harnesses }))

            const fallback = {
              harness: 'claude',
              model,
              firstChoice: { harness: 'pi', model, reason: 'out_of_quota' }
            }

            // A claim alone is no sign that its Harness started.
            const claimedOnly = yield* show()

            expect(claimedOnly.step).toBeDefined()
            expect(claimedOnly.step?.fallback).toBeUndefined()
            expect(claimedOnly.tokens).toEqual(spent)

            yield* report(second, { reason: 'rate_limited' }, 'Too many requests', 'none')

            const waitingAgain = yield* show()

            expect(waitingAgain.step?.attempts.map(attempt => attempt.status)).toEqual(['failed', 'failed', 'waiting'])
            expect(waitingAgain.step?.fallback).toMatchObject(fallback)
            expect(waitingAgain.node?.fallback).toMatchObject(fallback)

            const third = yield* run(claimStepOf(runId, { harnesses }))

            expect((yield* show()).step?.fallback).toMatchObject(fallback)

            yield* run(withStore(store => store.releaseAgentStep(stepLease(third), 'none')))

            const movedAgain = yield* show()

            expect(movedAgain.step?.fallback).toMatchObject({ ...fallback, harness: 'codex' })
            expect(movedAgain.node?.fallback).toMatchObject({ ...fallback, harness: 'codex' })
          })
      )

      const hour = 60 * 60_000
      const inMillis = (millis: number) => toDate(wallClockMillis() + millis)

      /** Its build Step's activity puts the Step's node on the graph. */
      const launchOnPiThenClaude = (model: string) =>
        Effect.gen(function* () {
          const { runId } = yield* launchAs({ harness: 'pi', model, fallbacks: [{ harness: 'claude', model }] })

          yield* run(
            withDb(db =>
              db
                .insert(runJournalActivities)
                .values({ runId, name: 'agent_work/build', attempt: 1, exitJson: journalSuccess(null) })
            )
          )

          const shownBuild = () =>
            Effect.map(run(withOperations(operations => operations.show(runId))), shown => ({
              step: shown.steps.find(step => step.name === 'build'),
              node: shown.graph.columns.flat().find(node => node.name === 'build')
            }))

          return { runId, shownBuild }
        })

      it.live.each([
        { title: 'while its retry waits', scope: undefined },
        { title: 'once the Step failed with no choice left', scope: 'step' as const }
      ])('does not mark a Step on a fallback whose Harness failed to start, $title', ({ scope }) =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId, shownBuild } = yield* launchOnPiThenClaude(model)
          const harnesses = ['pi', 'claude']

          const first = yield* run(claimStepOf(runId, { harnesses }))
          yield* report(first, { reason: 'out_of_quota', until: inMillis(hour).toISOString() }, 'Out of quota')

          const second = yield* run(claimStepOf(runId, { harnesses }))
          expect(second.attempt.launchJson?.harness).toBe('claude')
          yield* report(second, { ...failedToStart, ...(scope === undefined ? undefined : { scope }) })

          const { step, node } = yield* shownBuild()

          expect(step).toBeDefined()
          expect(step?.fallback).toBeUndefined()
          expect(node).toBeDefined()
          expect(node?.fallback).toBeUndefined()
        })
      )

      it.live('marks no fallback whose lease was given back before its Harness started', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId, shownBuild } = yield* launchOnPiThenClaude(model)
          const harnesses = ['pi', 'claude']

          const first = yield* run(claimStepOf(runId, { harnesses }))
          yield* report(first, { reason: 'out_of_quota', until: inMillis(hour).toISOString() }, 'Out of quota')

          const preparing = yield* run(claimStepOf(runId, { harnesses }))
          yield* run(withStore(store => store.releaseAgentStep(stepLease(preparing))))

          const { step, node } = yield* shownBuild()

          expect(step).toBeDefined()
          expect(step?.fallback).toBeUndefined()
          expect(node).toBeDefined()
          expect(node?.fallback).toBeUndefined()
        })
      )

      it.live('keeps the mark of a fallback that ran when a later lease of its attempt failed to start', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId, shownBuild } = yield* launchOnPiThenClaude(model)
          const harnesses = ['pi', 'claude']

          const first = yield* run(claimStepOf(runId, { harnesses }))
          yield* report(first, { reason: 'out_of_quota', until: inMillis(hour).toISOString() }, 'Out of quota')

          const ran = yield* run(claimStepOf(runId, { harnesses }))
          yield* run(withStore(store => store.releaseAgentStep(stepLease(ran), { input: 10, output: 1, cached: 0 })))

          const resumed = yield* run(claimStepOf(runId, { harnesses }))
          expect(resumed.attempt.id).toBe(ran.attempt.id)
          yield* report(resumed, { ...failedToStart, scope: 'step' })

          const fallback = { harness: 'claude', model, firstChoice: { harness: 'pi', model, reason: 'out_of_quota' } }
          const { step, node } = yield* shownBuild()

          expect(step?.fallback).toMatchObject(fallback)
          expect(node?.fallback).toMatchObject(fallback)
        })
      )

      it.live('keeps the mark of a fallback whose Harness ran with nothing to report before a later lease failed', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId, shownBuild } = yield* launchOnPiThenClaude(model)
          const harnesses = ['pi', 'claude']

          const first = yield* run(claimStepOf(runId, { harnesses }))
          yield* report(first, { reason: 'out_of_quota', until: inMillis(hour).toISOString() }, 'Out of quota')

          const ran = yield* run(claimStepOf(runId, { harnesses }))
          yield* run(withStore(store => store.releaseAgentStep(stepLease(ran), 'none')))

          const resumed = yield* run(claimStepOf(runId, { harnesses }))
          expect(resumed.attempt.id).toBe(ran.attempt.id)
          yield* report(resumed, { ...failedToStart, scope: 'step' })

          const fallback = { harness: 'claude', model, firstChoice: { harness: 'pi', model, reason: 'out_of_quota' } }
          const { step, node } = yield* shownBuild()

          expect(step?.fallback).toMatchObject(fallback)
          expect(node?.fallback).toMatchObject(fallback)
        })
      )

      it.live('does not mark a fallback that failed to start on a session it restored', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId, shownBuild } = yield* launchOnPiThenClaude(model)
          const harnesses = ['pi', 'claude']

          const first = yield* run(claimStepOf(runId, { harnesses }))
          yield* report(first, { reason: 'out_of_quota', until: inMillis(hour).toISOString() }, 'Out of quota')

          const restoring = yield* run(claimStepOf(runId, { harnesses }))
          const file = yield* run(keepSession(restoring, yield* session('restored')))

          yield* run(
            withStore(store =>
              store.recordCheckpoint(stepLease(restoring), {
                revision: 'rev-1',
                session: { harness: 'claude', id: 'session-1', name: 'session-1.jsonl', fileId: file.id }
              })
            )
          )
          yield* report(restoring, { ...failedToStart, scope: 'step' })

          const { step, node } = yield* shownBuild()

          expect(step).toBeDefined()
          expect(step?.fallback).toBeUndefined()
          expect(node).toBeDefined()
          expect(node?.fallback).toBeUndefined()
        })
      )

      it.live('marks a fallback as soon as its Runner says the Harness started, before it reports anything', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId, shownBuild } = yield* launchOnPiThenClaude(model)
          const harnesses = ['pi', 'claude']

          const first = yield* run(claimStepOf(runId, { harnesses }))
          yield* report(first, { reason: 'out_of_quota', until: inMillis(hour).toISOString() }, 'Out of quota')

          const second = yield* run(claimStepOf(runId, { harnesses }))
          yield* run(withStore(store => store.heartbeatAgentStep(stepLease(second))))

          const preparing = yield* shownBuild()

          expect(preparing.step).toBeDefined()
          expect(preparing.step?.fallback).toBeUndefined()

          yield* run(withStore(store => store.heartbeatAgentStep(stepLease(second), undefined, true)))

          const fallback = { harness: 'claude', model, firstChoice: { harness: 'pi', model, reason: 'out_of_quota' } }
          const started = yield* shownBuild()

          expect(started.step?.fallback).toMatchObject(fallback)
          expect(started.node?.fallback).toMatchObject(fallback)
        })
      )

      it.live('marks a fallback that submitted its Output before Kitman recorded that its Harness ran', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId, shownBuild } = yield* launchOnPiThenClaude(model)
          const harnesses = ['pi', 'claude']

          const first = yield* run(claimStepOf(runId, { harnesses }))
          yield* report(first, { reason: 'out_of_quota', until: inMillis(hour).toISOString() }, 'Out of quota')

          const second = yield* run(claimStepOf(runId, { harnesses }))

          const accepted = (output: JsonObject, deferredName?: string) =>
            run(
              withDb(db =>
                db
                  .update(stepAttempts)
                  .set({ submittedOutputJson: output, ...(deferredName === undefined ? undefined : { deferredName }) })
                  .where(eq(stepAttempts.id, second.attempt.id))
              )
            )

          yield* accepted({ summary: 'Built' })

          const fallback = { harness: 'claude', model, firstChoice: { harness: 'pi', model, reason: 'out_of_quota' } }
          const submitted = yield* shownBuild()

          expect(submitted.step?.fallback).toMatchObject(fallback)
          expect(submitted.node?.fallback).toMatchObject(fallback)

          // The Runner runs no agent for a base sync its merge left up to date.
          yield* accepted({ status: 'up_to_date' }, 'sync/build')

          const synced = yield* shownBuild()

          expect(synced.step).toBeDefined()
          expect(synced.step?.fallback).toBeUndefined()
        })
      )

      /** Brings the Run's quota resets, and the Runner's holds on `model`, `millis` closer, as if that long had passed. */
      const passTime = (runId: string, model: string, millis: number) =>
        Effect.gen(function* () {
          const earlier = (until: string) => toIso(toDate(toDate(until).getTime() - millis))
          const waiting = (yield* attemptsOf(runId)).at(-1)
          const launch = waiting?.launchJson

          if (waiting === undefined || launch === null || launch === undefined)
            return yield* Effect.die(`no launch for ${runId}`)

          const cannotServe = (launch.cannotServe ?? []).map(refused =>
            refused.until === undefined ? refused : { ...refused, until: earlier(refused.until) }
          )

          yield* run(
            withDb(db =>
              db
                .update(stepAttempts)
                .set({ launchJson: { ...launch, cannotServe } })
                .where(eq(stepAttempts.id, waiting.id))
            )
          )
          yield* run(
            withDb(db =>
              db
                .update(workUnits)
                .set({ wakeAt: sql`${workUnits.wakeAt} - make_interval(secs => ${millis / 1000})` })
                .where(eq(workUnits.id, waiting.id))
            )
          )

          for (const hold of yield* holdsOf(model))
            yield* run(
              withDb(db =>
                db
                  .update(runnerHarnessHolds)
                  .set({
                    until: toDate(hold.until.getTime() - millis),
                    quotaResetsAt: hold.quotaResetsAt === null ? null : toDate(hold.quotaResetsAt.getTime() - millis)
                  })
                  .where(
                    and(
                      eq(runnerHarnessHolds.runnerId, runnerId),
                      eq(runnerHarnessHolds.model, model),
                      eq(runnerHarnessHolds.harness, hold.harness)
                    )
                  )
              )
            )
        })

      it.live('waits for the earliest known reset once every choice is out of quota, and retries that choice', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] })
          const harnesses = ['claude', 'pi']
          const reset = inMillis(hour)

          yield* report(
            yield* run(claimStepOf(runId, { harnesses })),
            { reason: 'out_of_quota', until: toIso(reset) },
            'You’ve hit your 5-hour limit'
          )
          yield* report(
            yield* run(claimStepOf(runId, { harnesses })),
            { reason: 'out_of_quota' },
            'Codex error: The usage limit has been reached'
          )

          const attempts = yield* attemptsOf(runId)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed', 'failed', 'waiting'])
          expect(attempts[1]?.failureSummary).toBe(
            `pi with model ${model} is out of quota and the Agent has no other choice left, so the Step waits until ${reset.toISOString()} and tries again: Codex error: The usage limit has been reached`
          )
          yield* claimNoneOf(runId, harnesses)

          yield* passTime(runId, model, hour + 1000)
          const retried = yield* run(claimStepOf(runId, { harnesses }))

          expect(retried.attempt.attempt).toBe(3)
          expect(retried.launch).toMatchObject({ harness: 'claude', model })
          expect(retried.launch.skipped).toBeUndefined()
        })
      )

      it.live(
        'waits for a Harness out of quota whose reset is the last one reported, whatever other choices failed on',
        () =>
          Effect.gen(function* () {
            const model = ownModel()
            const { runId } = yield* launchAs({ harness: 'pi', model, fallbacks: [{ harness: 'claude', model }] })
            const harnesses = ['pi', 'claude']
            const reset = inMillis(hour)

            yield* report(yield* run(claimStepOf(runId, { harnesses })), { reason: 'login_refused', scope: 'step' })
            yield* report(yield* run(claimStepOf(runId, { harnesses })), {
              reason: 'out_of_quota',
              scope: 'step',
              until: toIso(reset)
            })

            expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed', 'failed', 'waiting'])
            expect(yield* holdsOf(model)).toEqual([])
            yield* claimNoneOf(runId, harnesses)

            yield* passTime(runId, model, hour + 1000)
            const retried = yield* run(claimStepOf(runId, { harnesses }))

            expect(retried.launch).toMatchObject({
              harness: 'claude',
              model,
              skipped: [{ harness: 'pi', model, reason: 'login_refused' }]
            })
          })
      )

      it.live('retries a choice that names no Harness at its reset, though a fallback of the same model has none', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ model, fallbacks: [{ harness: 'pi', model }] })
          const harnesses = ['claude', 'pi']
          const reset = inMillis(hour).toISOString()

          yield* report(yield* run(claimStepOf(runId, { harnesses })), { reason: 'out_of_quota', until: reset })
          yield* report(yield* run(claimStepOf(runId, { harnesses })), { reason: 'out_of_quota' })

          expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed', 'failed', 'waiting'])
          yield* claimNoneOf(runId, harnesses)
          yield* passTime(runId, model, hour + 1000)
          // Another Runner's default Harness is not the one whose quota reset.
          yield* claimNoneOf(runId, ['codex', 'pi'])
          const retried = yield* run(claimStepOf(runId, { harnesses }))

          expect(retried.launch).toMatchObject({ harness: 'claude', model })
          expect(retried.launch.skipped).toBeUndefined()
        })
      )

      it.live('goes back to a choice with no Harness whose quota reset while its fallback ran', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ model, fallbacks: [{ harness: 'pi', model }] })
          const harnesses = ['claude', 'pi']

          yield* report(yield* run(claimStepOf(runId, { harnesses })), {
            reason: 'out_of_quota',
            until: toIso(inMillis(hour))
          })
          const fallback = yield* run(claimStepOf(runId, { harnesses }))

          yield* passTime(runId, model, hour + 1000)
          yield* report(fallback, { reason: 'out_of_quota' })

          expect((yield* run(claimStepOf(runId, { harnesses }))).launch.harness).toBe('claude')
        })
      )

      it.live('marks a fallback that stands in for a first choice on the Runner’s default it duplicates', () =>
        Effect.gen(function* () {
          const model = ownModel()

          const { runId } = yield* launchAs({
            model,
            effort: 'high',
            fallbacks: [
              { harness: 'claude', model },
              { harness: 'pi', model, effort: 'low' }
            ]
          })

          const harnesses = ['pi', 'claude']

          yield* run(
            withDb(db =>
              db
                .insert(runJournalActivities)
                .values({ runId, name: 'agent_work/build', attempt: 1, exitJson: journalSuccess(null) })
            )
          )
          const first = yield* run(claimStepOf(runId, { harnesses }))

          expect(first.launch).toMatchObject({ harness: 'pi', model })
          yield* report(first, { reason: 'out_of_quota', until: inMillis(hour).toISOString() })

          const second = yield* run(claimStepOf(runId, { harnesses }))

          expect(second.launch).toMatchObject({ harness: 'claude', model })
          expect(second.launch.skipped).toBeUndefined()
          yield* report(second, { reason: 'out_of_quota' }, 'Out of quota', 'none')

          const shown = yield* run(withOperations(operations => operations.show(runId)))
          const firstChoice = { harness: 'pi', model, effort: 'high', reason: 'out_of_quota' }

          expect(shown.steps.find(step => step.name === 'build')?.fallback).toMatchObject({
            harness: 'claude',
            model,
            firstChoice
          })
          yield* passTime(runId, model, hour + 1000)

          const third = yield* run(claimStepOf(runId, { harnesses }))

          expect(third.launch).toMatchObject({ harness: 'pi', model, effort: 'low' })
          yield* run(withStore(store => store.releaseAgentStep(stepLease(third), 'none')))

          const node = (yield* run(withOperations(operations => operations.show(runId)))).graph.columns
            .flat()
            .find(each => each.name === 'build')

          expect(node?.fallback).toMatchObject({ harness: 'pi', model, effort: 'low', firstChoice })
        })
      )

      it.live('names the model a fallback’s Harness ran when the fallback names none', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi' }] })
          const harnesses = ['claude', 'pi']

          yield* report(yield* run(claimStepOf(runId, { harnesses })), { reason: 'out_of_quota' })
          const fallback = yield* run(claimStepOf(runId, { harnesses }))

          yield* run(
            withStore(store =>
              store.completeAgentStep(stepLease(fallback), {
                status: 'failed',
                failureSummary: 'crashed',
                tokens: 'none',
                ranModel: 'pi-default-model'
              })
            )
          )

          const shown = yield* run(withOperations(operations => operations.show(runId)))

          expect(shown.steps.find(step => step.name === 'build')?.fallback).toMatchObject({
            harness: 'pi',
            model: 'pi-default-model',
            firstChoice: { harness: 'claude', model, reason: 'out_of_quota' }
          })
        })
      )

      it.live('waits for the earlier of two resets, and again when the retried choice runs out', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] })
          const harnesses = ['claude', 'pi']
          const reset = inMillis(hour)
          const spent = (until: Date) => ({ reason: 'out_of_quota', until: toIso(until) }) as const

          yield* report(yield* run(claimStepOf(runId, { harnesses })), spent(inMillis(2 * hour)))
          yield* report(yield* run(claimStepOf(runId, { harnesses })), spent(reset))
          yield* claimNoneOf(runId, harnesses)

          yield* passTime(runId, model, hour + 1000)
          const retried = yield* run(claimStepOf(runId, { harnesses }))

          expect(retried.launch.harness).toBe('pi')
          yield* report(retried, spent(inMillis(3 * hour)))

          const attempts = yield* attemptsOf(runId)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed', 'failed', 'failed', 'waiting'])
          yield* passTime(runId, model, hour + 1000)
          const again = yield* run(claimStepOf(runId, { harnesses }))

          expect(again.launch.harness).toBe('claude')
        })
      )

      it.live('fails a Step whose quota resets only past its time budget', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model }, hour)

          yield* report(yield* run(claimStepOf(runId, { harnesses: ['claude'] })), {
            reason: 'out_of_quota',
            until: toIso(inMillis(2 * hour))
          })

          const attempts = yield* attemptsOf(runId)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed'])
          expect(attempts[0]?.failureSummary).toContain('the Agent has no choice left, so the Step failed')
        })
      )

      it.live('fails a Step out of quota whose reported reset is implausible', () =>
        Effect.gen(function* () {
          for (const until of [inMillis(-60_000), inMillis(9 * 24 * hour)]) {
            const { runId } = yield* launchAs({ harness: 'claude', model: ownModel() })

            yield* report(yield* run(claimStepOf(runId, { harnesses: ['claude'] })), {
              reason: 'out_of_quota',
              until: toIso(until)
            })

            expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed'])
          }
        })
      )

      it.live('waits when an earlier report on the Runner already gave the reset', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const first = yield* launchAs({ harness: 'claude', model })
          const second = yield* launchAs({ harness: 'claude', model })

          const claims = [
            yield* run(claimStepOf(first.runId, { harnesses: ['claude'] })),
            yield* run(claimStepOf(second.runId, { harnesses: ['claude'] }))
          ]

          for (const [index, claimed] of claims.entries())
            yield* report(claimed, {
              reason: 'out_of_quota',
              ...(index === 0 ? { until: toIso(inMillis(hour)) } : undefined)
            })

          expect((yield* attemptsOf(second.runId)).map(attempt => attempt.status)).toEqual(['failed', 'waiting'])
        })
      )

      it.live('keeps a reset shorter than the default hold when a later report gives none', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const reset = inMillis(hour / 6)
          const first = yield* launchAs({ harness: 'claude', model })
          const second = yield* launchAs({ harness: 'claude', model })
          const known = yield* run(claimStepOf(first.runId, { harnesses: ['claude'] }))
          const unknown = yield* run(claimStepOf(second.runId, { harnesses: ['claude'] }))

          yield* report(known, { reason: 'out_of_quota', until: toIso(reset) })
          yield* report(unknown, { reason: 'out_of_quota' })

          expect(yield* holdUntil(model)).toEqual([reset.getTime()])
          const attempts = yield* attemptsOf(second.runId)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed', 'waiting'])
          expect(attempts[0]?.failureSummary).toContain(`waits until ${reset.toISOString()}`)
        })
      )

      it.live('keeps the known reset beside a hold that another reason extends', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const reset = inMillis(hour / 6)
          const limited = inMillis(hour)
          const steps = [1, 2, 3].map(() => launchAs({ harness: 'claude', model }))
          const runIds = (yield* Effect.all(steps)).map(step => step.runId)
          const claims = yield* Effect.forEach(runIds, runId => run(claimStepOf(runId, { harnesses: ['claude'] })))
          const [quota, rate, unknown] = claims

          if (quota === undefined || rate === undefined || unknown === undefined) return yield* Effect.die('no claim')
          yield* report(quota, { reason: 'out_of_quota', until: toIso(reset) })
          yield* report(rate, { reason: 'rate_limited', until: toIso(limited) })
          yield* report(unknown, { reason: 'out_of_quota' })

          expect(yield* holdsOf(model)).toMatchObject([
            { reason: 'rate_limited', until: limited, quotaResetsAt: reset }
          ])
          expect((yield* attemptsOf(runIds[2] ?? '')).at(-1)).toMatchObject({
            status: 'waiting',
            launchJson: { cannotServe: [{ reason: 'out_of_quota', until: reset.toISOString() }] }
          })
        })
      )

      it.live(
        'fails a Step out of quota with no reset on a Runner that holds the Harness longer for another reason',
        () =>
          Effect.gen(function* () {
            for (const reason of ['login_refused', 'rate_limited', 'failed_to_start'] as const) {
              const model = ownModel()
              const held = yield* launchAs({ harness: 'claude', model })
              const { runId } = yield* launchAs({ harness: 'claude', model })
              const holding = yield* run(claimStepOf(held.runId, { harnesses: ['claude'] }))
              const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude'] }))

              yield* report(holding, { reason: 'out_of_quota' })
              yield* run(
                withDb(db =>
                  db
                    .update(runnerHarnessHolds)
                    .set({ reason, until: inMillis(4 * hour) })
                    .where(and(eq(runnerHarnessHolds.runnerId, runnerId), eq(runnerHarnessHolds.model, model)))
                )
              )
              yield* report(claimed, { reason: 'out_of_quota' })

              expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed'])
            }
          })
      )

      it.live('fails a Step whose reset a later hold on the only Runner pushes past its time budget', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const other = yield* launchAs({ harness: 'claude', model })

          const exhausted = (budget: number) =>
            Effect.map(
              launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] }, budget),
              step => step.runId
            )

          const [short, long] = [yield* exhausted(2 * hour), yield* exhausted(5 * hour)]
          const harnesses = ['claude', 'pi']
          const leased = yield* run(claimStepOf(other.runId, { harnesses }))
          const firsts = yield* Effect.forEach([short, long], runId => run(claimStepOf(runId, { harnesses })))
          const extended = inMillis(4 * hour)

          yield* Effect.forEach(firsts, claimed =>
            report(claimed, { reason: 'out_of_quota', until: toIso(inMillis(hour)) })
          )
          const seconds = yield* Effect.forEach([short, long], runId => run(claimStepOf(runId, { harnesses })))

          yield* report(leased, { reason: 'out_of_quota', until: toIso(extended) })
          yield* Effect.forEach(seconds, claimed => report(claimed, { reason: 'out_of_quota' }))

          const attempts = yield* attemptsOf(short)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed', 'failed'])
          expect(attempts[1]?.failureSummary).toContain('the Agent has no choice left, so the Step failed')
          expect((yield* attemptsOf(long)).map(attempt => attempt.status)).toEqual(['failed', 'failed', 'waiting'])
          expect((yield* attemptsOf(long))[1]?.failureSummary).toContain(`waits until ${extended.toISOString()}`)
        }).pipe(effect => Effect.andThen(offers(['claude', 'pi']), effect), Effect.ensuring(Effect.orDie(offers([]))))
      )

      const spent = (millis?: number) =>
        ({
          reason: 'out_of_quota',
          ...(millis === undefined ? undefined : { until: toIso(inMillis(millis)) })
        }) as const

      /** Has another Step report claude with `model` out of quota for `millis`, so that the Runner holds it. */
      const holdClaude = (model: string, millis: number) =>
        Effect.gen(function* () {
          const other = yield* launchAs({ harness: 'claude', model })

          yield* report(yield* run(claimStepOf(other.runId, { harnesses: ['claude'] })), spent(millis))
        })

      const prefer = (preferredHarness: 'claude' | null) =>
        run(withDb(db => db.update(runners).set({ preferredHarness }).where(eq(runners.id, runnerId))))

      /** Runs `effect` while the Runner reports claude, its default, and pi. */
      const offeringBoth = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.andThen(Effect.andThen(offers(['claude', 'pi']), prefer('claude')), effect).pipe(
          Effect.ensuring(Effect.orDie(Effect.andThen(offers([]), prefer(null))))
        )

      it.live('waits for the Runner’s hold on an unpinned choice, though its pinned fallback reports no reset', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const harnesses = ['claude', 'pi']

          yield* holdClaude(model, hour)
          const { runId } = yield* launchAs({ model, fallbacks: [{ harness: 'pi', model }] })
          const fallback = yield* run(claimStepOf(runId, { harnesses }))

          expect(fallback.launch).toMatchObject({ harness: 'pi', skipped: [{ harness: 'claude', model }] })
          yield* report(fallback, spent())

          expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed', 'waiting'])
          yield* claimNoneOf(runId, harnesses)
          yield* passTime(runId, model, hour + 1000)

          const retried = yield* run(claimStepOf(runId, { harnesses }))

          expect(retried.launch).toMatchObject({ harness: 'claude', model })
          yield* report(retried, spent())
          expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed', 'failed'])
        })
      )

      it.live('launches an unpinned choice once its hold ends, before the later reset of its pinned fallback', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const harnesses = ['claude', 'pi']

          yield* holdClaude(model, hour)
          const { runId } = yield* launchAs({ model, fallbacks: [{ harness: 'pi', model }] }, 2 * hour)

          yield* report(yield* run(claimStepOf(runId, { harnesses })), spent(3 * hour))
          yield* claimNoneOf(runId, harnesses)
          yield* passTime(runId, model, hour + 1000)

          expect((yield* run(claimStepOf(runId, { harnesses }))).launch.harness).toBe('claude')
        }).pipe(offeringBoth)
      )

      it.live(
        'keeps an unpinned choice on the Harness it was refused on, once a Runner with another default retries it',
        () =>
          Effect.gen(function* () {
            const model = ownModel()
            const { runId } = yield* launchAs({ model })

            yield* report(yield* run(claimStepOf(runId, { harnesses: ['claude'] })), spent(hour))
            yield* passTime(runId, model, hour + 1000)
            yield* report(yield* run(claimStepOf(runId, { harnesses: ['pi', 'claude'] })), spent())

            expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed', 'failed'])
          })
      )

      it.live('launches a fallback the Runner offers now, though the first choice resets past the time budget', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const harnesses = ['claude', 'pi']
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] }, hour)

          yield* report(yield* run(claimStepOf(runId, { harnesses })), spent(2 * hour))

          expect((yield* run(claimStepOf(runId, { harnesses }))).launch.harness).toBe('pi')
        }).pipe(offeringBoth)
      )

      it.live('fails a Step whose untried choice the only Runner holds past its time budget', () =>
        Effect.gen(function* () {
          const harnesses = ['claude', 'pi']

          for (const unpinned of [true, false]) {
            const model = ownModel()

            yield* holdClaude(model, 4 * hour)

            const agent = {
              model,
              ...(unpinned ? undefined : { harness: 'claude' }),
              fallbacks: [{ harness: 'pi', model }]
            }

            const short = yield* launchAs(agent, hour)
            const long = yield* launchAs(agent, 5 * hour)

            const claims = [
              yield* run(claimStepOf(short.runId, { harnesses })),
              yield* run(claimStepOf(long.runId, { harnesses }))
            ]

            yield* Effect.forEach(claims, claimed => report(claimed, spent(), 'Codex error: usage limit'))

            const attempts = yield* attemptsOf(short.runId)

            expect(attempts.map(attempt => attempt.status)).toEqual(['failed'])
            expect(attempts[0]?.failureSummary).toContain('so the Step failed: Codex error: usage limit')
            expect((yield* attemptsOf(long.runId)).map(attempt => attempt.status)).toEqual(['failed', 'waiting'])
          }
        }).pipe(offeringBoth)
      )

      it.live('fails a Step whose reset has passed on a Runner that holds the Harness past its time budget', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const harnesses = ['claude', 'pi']
          const other = yield* launchAs({ harness: 'claude', model })
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] }, hour)
          const extending = yield* run(claimStepOf(other.runId, { harnesses }))

          yield* report(yield* run(claimStepOf(runId, { harnesses })), spent(hour / 2))
          const fallback = yield* run(claimStepOf(runId, { harnesses }))

          yield* passTime(runId, model, hour / 2 + 1000)
          yield* report(extending, spent(4 * hour))
          yield* report(fallback, spent())

          expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed', 'failed'])
        }).pipe(offeringBoth)
      )

      it.live('counts the hold of the Runner that reports the last refusal while it drains', () => {
        const drain = (drainState: 'draining' | 'accepting') =>
          run(withDb(db => db.update(runnerReplicas).set({ drainState }).where(eq(runnerReplicas.runnerId, runnerId))))

        return Effect.gen(function* () {
          const model = ownModel()
          const harnesses = ['claude', 'pi']
          const other = yield* launchAs({ harness: 'claude', model })

          const { runId } = yield* launchAs(
            { harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] },
            2 * hour
          )

          const extending = yield* run(claimStepOf(other.runId, { harnesses }))

          yield* report(yield* run(claimStepOf(runId, { harnesses })), spent(hour))
          const fallback = yield* run(claimStepOf(runId, { harnesses }))

          yield* drain('draining')
          yield* report(extending, spent(4 * hour))
          yield* report(fallback, spent())

          expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed', 'failed'])
        }).pipe(Effect.ensuring(Effect.orDie(drain('accepting'))), offeringBoth)
      })

      it.live('retries an unpinned choice only on the Harness whose quota reset, whatever a Runner’s default', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ model })

          yield* report(yield* run(claimStepOf(runId, { harnesses: ['claude'] })), {
            reason: 'out_of_quota',
            until: toIso(inMillis(hour))
          })
          yield* passTime(runId, model, hour + 1000)
          yield* claimNoneOf(runId, ['pi'])

          expect((yield* run(claimStepOf(runId, { harnesses: ['pi', 'claude'] }))).launch).toMatchObject({
            harness: 'claude',
            model
          })
        })
      )

      it.live('launches a pinned fallback while the unpinned choice of its model waits for its reset', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ model, fallbacks: [{ harness: 'pi', model }] })

          yield* report(yield* run(claimStepOf(runId, { harnesses: ['claude'] })), {
            reason: 'out_of_quota',
            until: toIso(inMillis(hour))
          })

          expect((yield* run(claimStepOf(runId, { harnesses: ['pi'] }))).launch).toMatchObject({ harness: 'pi', model })
        })
      )

      it.live('wakes the Workspace’s Runners at each reset a Step waits for, with no hold to end', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] })
          const harnesses = ['claude', 'pi']

          for (const until of [inMillis(hour), inMillis(2 * hour)])
            yield* report(yield* run(claimStepOf(runId, { harnesses })), {
              reason: 'out_of_quota',
              scope: 'step',
              until: toIso(until)
            })

          expect(yield* holdsOf(model)).toEqual([])
          const signals = yield* listenForWork

          const wakesAfter = (millis: number) =>
            Effect.gen(function* () {
              const before = signals.length

              yield* passTime(runId, model, millis)
              yield* run(withStore(store => store.fireDueClocks()))
              yield* Effect.suspend(() =>
                signals.slice(before).some(signal => Object.keys(signal).join() === 'workspaceId')
                  ? Effect.void
                  : Effect.fail('no signal yet')
              ).pipe(Effect.retry({ times: 40, schedule: Schedule.spaced('50 millis') }))
            })

          const wakeAt = Effect.map(
            run(
              withDb(db =>
                db
                  .select({ wakeAt: workUnits.wakeAt })
                  .from(workUnits)
                  .where(and(eq(workUnits.runId, runId), eq(workUnits.status, 'active')))
              )
            ),
            units => units.map(unit => unit.wakeAt?.getTime())
          )

          const resets = Effect.map(attemptsOf(runId), attempts =>
            (attempts.at(-1)?.launchJson?.cannotServe ?? []).map(refused => toDate(refused.until ?? '').getTime())
          )

          expect(yield* wakeAt).toEqual([(yield* resets)[0]])
          yield* wakesAfter(hour + 1000)
          expect(yield* wakeAt).toEqual([(yield* resets)[1]])
          yield* wakesAfter(hour + 1000)
          expect(yield* wakeAt).toEqual([undefined])
          expect((yield* run(claimStepOf(runId, { harnesses }))).launch.harness).toBe('claude')
        }).pipe(Effect.scoped)
      )

      it.live('counts what each attempt of a Step spent once, on the Harness and model it launched on', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'pi', model, fallbacks: [{ harness: 'claude', model: 'opus' }] })
          const harnesses = ['pi', 'claude']

          const shownAttempts = Effect.map(run(withOperations(operations => operations.show(runId))), shown => ({
            total: shown.tokens,
            attempts: shown.steps
              .find(step => step.name === 'build')
              ?.attempts.map(({ harness, model: launchedModel, tokens }) => [harness, launchedModel, tokens])
          }))

          const spend = (
            claimed: ClaimedAgentStep,
            tokens: { readonly input: number; readonly output: number; readonly cached: number },
            harnessHold?: { readonly reason: 'out_of_quota' }
          ) =>
            run(
              withStore(store =>
                store.completeAgentStep(stepLease(claimed), {
                  status: 'failed',
                  failureSummary: 'stopped',
                  tokens,
                  ...(harnessHold === undefined ? undefined : { harnessHold })
                })
              )
            )

          const onPi = { input: 100, output: 10, cached: 1_000 }
          const onClaude = { input: 5, output: 1, cached: 2 }
          const onRetry = { input: 7, output: 3, cached: 4 }

          expect(yield* shownAttempts).toEqual({ total: undefined, attempts: [[undefined, undefined, undefined]] })

          yield* spend(yield* run(claimStepOf(runId, { harnesses })), onPi, { reason: 'out_of_quota' })

          const fallenBack = {
            total: onPi,
            attempts: [
              ['pi', model, onPi],
              [undefined, undefined, undefined]
            ]
          }

          expect(yield* shownAttempts).toEqual(fallenBack)

          yield* spend(yield* run(claimStepOf(runId, { harnesses })), onClaude)

          const woken = yield* run(claimRun(runId))

          yield* run(withStore(store => store.finish(leaseOf(woken), { status: 'failed', failureSummary: 'stopped' })))
          yield* run(withOperations(operations => operations.resume(runId)))
          yield* spend(yield* run(claimStepOf(runId, { harnesses: ['claude'] })), onRetry)

          expect(yield* shownAttempts).toEqual({
            total: { input: 112, output: 14, cached: 1_006 },
            attempts: [
              ['pi', model, onPi],
              ['claude', 'opus', onClaude],
              ['claude', 'opus', onRetry]
            ]
          })
        })
      )

      it.live('moves an unpinned choice refused on one default Harness to its fallback on a Runner with another', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const fallback = ownModel()
          const { runId } = yield* launchAs({ model, fallbacks: [{ harness: 'claude', model: fallback }] })
          const first = yield* run(claimStepOf(runId, { harnesses: ['pi', 'claude'] }))

          expect(first.launch).toMatchObject({ harness: 'pi', model })
          yield* report(first, { reason: 'out_of_quota' }, 'Codex error: The usage limit has been reached')

          const second = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

          expect(second.launch).toMatchObject({ harness: 'claude', model: fallback })
        })
      )

      it.live('does not offer a Runner with another default an unpinned choice already passed over', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const passed = yield* launchAs({ model, fallbacks: [{ harness: 'claude', model }] })

          yield* report(yield* run(claimStepOf(passed.runId, { harnesses: ['pi', 'claude'] })), {
            reason: 'out_of_quota'
          })

          const runnable = yield* launchAs({ harness: 'codex', model })
          const claimed = yield* run(claimStepOf(runnable.runId, { harnesses: ['codex'] }))

          expect(claimed.launch).toMatchObject({ harness: 'codex', model })
        })
      )

      it.live('passes over a choice whose provider refused the Step’s own Secrets, holding it on no Runner', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'pi', model, fallbacks: [{ harness: 'claude', model }] })
          const harnesses = ['pi', 'claude']
          const refused = '401 Unauthorized: invalid x-api-key'
          const limited = 'API Error: Rate limit reached'

          yield* report(
            yield* run(claimStepOf(runId, { harnesses })),
            { reason: 'login_refused', scope: 'step' },
            refused
          )

          expect(yield* holdsOf(model)).toEqual([])
          const second = yield* run(claimStepOf(runId, { harnesses }))

          expect(second.launch).toMatchObject({
            harness: 'claude',
            model,
            skipped: [{ harness: 'pi', model, reason: 'login_refused' }]
          })
          yield* report(second, { reason: 'rate_limited', scope: 'step' }, limited)

          const attempts = yield* attemptsOf(runId)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed', 'failed'])
          expect(attempts[0]?.failureSummary).toBe(
            `pi with model ${model} had its login refused for this Step, so the Step passes it over: ${refused}`
          )
          expect(attempts[1]?.failureSummary).toBe(
            `claude with model ${model} is rate limited for this Step and the Agent has no choice left, so the Step failed: ${limited} Before that, pi with model ${model} had its login refused for this Step, so the Step passes it over: ${refused}`
          )
          expect(yield* holdsOf(model)).toEqual([])
        })
      )

      it.live('starts a Step whose Harness lost its login again, a few times at most', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId, stepAttemptId } = yield* launchAs({ harness: 'claude', model })
          const revoked = 'OAuth token revoked · Please run /login'

          const lose = Effect.gen(function* () {
            const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude'] }))

            yield* run(
              withStore(store =>
                store.completeAgentStep(stepLease(claimed), {
                  status: 'failed',
                  failureSummary: revoked,
                  restart: { reason: 'login_revoked' }
                })
              )
            )
          })

          yield* lose
          const [failed, retried] = yield* attemptsOf(runId)

          expect(failed).toMatchObject({ id: stepAttemptId, status: 'failed' })
          expect(failed?.failureSummary).toBe(
            `The Harness lost its login while it ran, so Kitman started the Step again: ${revoked}`
          )
          expect(retried).toMatchObject({ attempt: 2, status: 'waiting', retryOfAttemptId: stepAttemptId })
          expect(retried?.launchJson).toMatchObject({ loginRestarts: 1 })
          expect(yield* holdsOf(model)).toEqual([])

          yield* lose
          yield* lose
          yield* lose

          const attempts = yield* attemptsOf(runId)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed', 'failed', 'failed', 'failed'])
          expect(attempts[3]?.failureSummary).toBe(
            `claude with model ${model} had its login refused for this Step and the Agent has no choice left, so the Step failed: The Harness lost its login again after 3 fresh starts: ${revoked}`
          )
        })
      )

      const hostCausesOf = (runId: string) =>
        run(
          withDb(db =>
            db
              .select({ hostCause: workUnits.hostCause })
              .from(stepAttempts)
              .innerJoin(workUnits, eq(workUnits.id, stepAttempts.id))
              .where(eq(stepAttempts.runId, runId))
              .orderBy(stepAttempts.attempt)
          )
        ).pipe(Effect.map(units => units.map(unit => unit.hostCause)))

      it.live.each([{ restart: { reason: 'setup_prompt' } }, { harnessHold: failedToStart }] as const)(
        'offers a Step its Runner host stopped again as any other failure is, recording no host cause yet: %o',
        reported =>
          Effect.gen(function* () {
            const model = ownModel()
            const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] })
            const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

            yield* run(
              withStore(store =>
                store.completeAgentStep(stepLease(claimed), {
                  status: 'failed',
                  failureSummary: 'No space left on device',
                  hostCause: 'disk_full',
                  ...reported
                })
              )
            )

            expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed', 'waiting'])
            expect(yield* holdsOf(model)).toHaveLength('harnessHold' in reported ? 1 : 0)
            expect(yield* hostCausesOf(runId)).toEqual([null, null])
          })
      )

      it.live('records a refused login as the host cause only once the Step has no other choice', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] })

          const refuse = Effect.gen(function* () {
            const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

            yield* run(
              withStore(store =>
                store.completeAgentStep(stepLease(claimed), {
                  status: 'failed',
                  failureSummary: 'Please run /login',
                  hostCause: 'credentials',
                  harnessHold: { reason: 'login_refused', scope: 'step' }
                })
              )
            )
          })

          yield* refuse
          expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed', 'waiting'])
          expect(yield* hostCausesOf(runId)).toEqual([null, null])

          yield* refuse
          expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed', 'failed'])
          expect(yield* hostCausesOf(runId)).toEqual([null, 'credentials'])
        })
      )

      it.live('starts a Step whose Harness stopped at a setup prompt again, twice at most', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId, stepAttemptId } = yield* launchAs({ harness: 'claude', model })

          const trust =
            'The agent stopped at a prompt Kitman answers before launch. Its screen ended: 1. Yes, I trust this folder'

          const stop = Effect.gen(function* () {
            const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude'] }))

            yield* run(
              withStore(store =>
                store.completeAgentStep(stepLease(claimed), {
                  status: 'failed',
                  failureSummary: trust,
                  restart: { reason: 'setup_prompt' }
                })
              )
            )
          })

          yield* stop
          const [failed, retried] = yield* attemptsOf(runId)

          expect(failed).toMatchObject({ id: stepAttemptId, status: 'failed' })
          expect(failed?.failureSummary).toBe(
            `The Harness stopped at a prompt Kitman answers before launch, so Kitman started the Step again: ${trust}`
          )
          expect(retried).toMatchObject({ attempt: 2, status: 'waiting', retryOfAttemptId: stepAttemptId })
          expect(retried?.launchJson).toMatchObject({ harness: 'claude', setupPromptRestarts: 1 })

          yield* stop
          yield* stop

          const attempts = yield* attemptsOf(runId)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed', 'failed', 'failed'])
          expect(attempts[2]?.failureSummary).toBe(
            `The Harness stopped at a prompt Kitman answers before launch again after 2 fresh starts: ${trust}`
          )
          expect(yield* holdsOf(model)).toEqual([])
        })
      )

      it.live(
        'starts a Step whose Runner could not fetch from the forge again, waiting longer each time, five times at most',
        () =>
          Effect.gen(function* () {
            const model = ownModel()
            const { runId, stepAttemptId } = yield* launchAs({ harness: 'claude', model })
            const outage = 'The Runner could not fetch the repository from its forge: RPC failed; HTTP 502'

            const waits: number[] = []

            const unreachable = Effect.gen(function* () {
              // The fresh start before this one waits out the outage; the test does not.
              const waiting = yield* run(
                withDb(db =>
                  db
                    .update(workUnits)
                    .set({ wakeAt: null })
                    .where(and(eq(workUnits.runId, runId), eq(workUnits.status, 'active')))
                    .returning({ wakeAt: workUnits.wakeAt })
                )
              )

              expect(waiting).toHaveLength(1)
              const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude'] }))
              const before = (yield* currentDate).getTime()

              yield* run(
                withStore(store =>
                  store.completeAgentStep(stepLease(claimed), {
                    status: 'failed',
                    failureSummary: outage,
                    restart: { reason: 'forge_unreachable' },
                    harnessStarted: false
                  })
                )
              )

              const [next] = yield* run(
                withDb(db =>
                  db
                    .select({ wakeAt: workUnits.wakeAt })
                    .from(workUnits)
                    .where(and(eq(workUnits.runId, runId), eq(workUnits.status, 'active')))
                )
              )

              if (next?.wakeAt instanceof Date) waits.push(Math.round((next.wakeAt.getTime() - before) / 60_000))
            })

            yield* unreachable
            const [failed, retried] = yield* attemptsOf(runId)

            expect(failed).toMatchObject({ id: stepAttemptId, status: 'failed' })
            expect(failed?.failureSummary).toBe(
              `The Runner could not reach the forge, so Kitman started the Step again: ${outage}`
            )
            expect(retried).toMatchObject({ attempt: 2, status: 'waiting', retryOfAttemptId: stepAttemptId })
            expect(retried?.launchJson).toMatchObject({ harness: 'claude', forgeRestarts: 1 })

            for (let restart = 1; restart <= 5; restart += 1) yield* unreachable

            const attempts = yield* attemptsOf(runId)

            expect(waits).toEqual([1, 2, 4, 8, 16])
            expect(attempts.map(attempt => attempt.status)).toEqual(Array.from({ length: 6 }, () => 'failed'))
            expect(attempts[5]?.failureSummary).toBe(
              `The Runner could not reach the forge again after 5 fresh starts: ${outage}`
            )
            expect(yield* holdsOf(model)).toEqual([])

            const { deferreds } = yield* run(withStore(store => store.journal(runId)))

            expect(Object.values(deferreds)).toEqual([
              journalFailure(
                JournalStepFailed.make({
                  step: 'build',
                  reason: `The Runner could not reach the forge again after 5 fresh starts: ${outage}`,
                  code: 'ForgeUnreachable'
                })
              )
            ])
          })
      )

      it.live('starts a Step whose Harness stopped in its error state again once, then passes the choice over', () =>
        Effect.gen(function* () {
          const model = ownModel()

          const { runId, stepAttemptId } = yield* launchAs({
            harness: 'antigravity',
            model,
            fallbacks: [{ harness: 'claude', model }]
          })

          const harnesses = ['antigravity', 'claude']
          const stopped = 'The Harness stopped in its error state before it submitted its Output.'

          const stop = Effect.gen(function* () {
            const claimed = yield* run(claimStepOf(runId, { harnesses }))

            yield* run(
              withStore(store =>
                store.completeAgentStep(stepLease(claimed), {
                  status: 'failed',
                  failureSummary: stopped,
                  restart: { reason: 'harness_error' }
                })
              )
            )
          })

          yield* stop
          const [failed, retried] = yield* attemptsOf(runId)

          expect(failed).toMatchObject({ id: stepAttemptId, status: 'failed' })
          expect(failed?.failureSummary).toBe(
            `The Harness stopped in its error state, so Kitman started the Step again: ${stopped}`
          )
          expect(retried).toMatchObject({ attempt: 2, status: 'waiting', retryOfAttemptId: stepAttemptId })
          expect(retried?.launchJson).toMatchObject({
            harness: 'antigravity',
            harnessErrorRestarted: [{ harness: 'antigravity', model }]
          })

          yield* stop

          const attempts = yield* attemptsOf(runId)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed', 'failed', 'waiting'])
          expect(attempts[1]?.failureSummary).toBe(
            `antigravity with model ${model} stopped in its error state for this Step, so the Step passes it over: The Harness stopped in its error state again after a fresh start: ${stopped}`
          )
          expect(attempts[2]?.launchJson?.harnessErrorRestarted).toBeUndefined()
          expect(yield* holdsOf(model)).toEqual([])

          const fallback = yield* run(claimStepOf(runId, { harnesses }))

          expect(fallback.launch).toMatchObject({
            harness: 'claude',
            model,
            skipped: [{ harness: 'antigravity', model, reason: 'harness_error' }]
          })

          // The fallback has a fresh start of its own.
          yield* run(
            withStore(store =>
              store.completeAgentStep(stepLease(fallback), {
                status: 'failed',
                failureSummary: stopped,
                restart: { reason: 'harness_error' }
              })
            )
          )

          const [, , onFallback, again] = yield* attemptsOf(runId)

          expect(onFallback?.failureSummary).toBe(
            `The Harness stopped in its error state, so Kitman started the Step again: ${stopped}`
          )
          expect(again).toMatchObject({ status: 'waiting' })
          expect(again?.launchJson?.harnessErrorRestarted).toEqual([{ harness: 'claude', model }])
        })
      )

      it.live(
        'forgets the conversation of a Step whose Harness stopped in its error state again after its fresh start',
        () =>
          Effect.gen(function* () {
            const model = ownModel()

            const { runId } = yield* launchAs({
              harness: 'antigravity',
              model,
              fallbacks: [{ harness: 'claude', model }]
            })

            const harnesses = ['antigravity', 'claude']
            const conversation = { harness: 'antigravity', id: 'conversation-1', name: conversationSessionName }

            const stop = (claimed: ClaimedAgentStep) =>
              run(
                withStore(store =>
                  store.completeAgentStep(stepLease(claimed), {
                    status: 'failed',
                    failureSummary: 'The Harness stopped in its error state before it submitted its Output.',
                    restart: { reason: 'harness_error' }
                  })
                )
              )

            yield* stop(yield* run(claimStepOf(runId, { harnesses })))

            const freshStart = yield* run(claimStepOf(runId, { harnesses }))
            const file = yield* run(checkpointConversation(freshStart, conversation))

            yield* stop(freshStart)

            const fallback = yield* run(claimStepOf(runId, { harnesses }))

            expect(yield* run(withStore(store => store.resumePoint(stepLease(fallback))))).not.toHaveProperty('session')
            expect((yield* run(fileRow(file.id)))?.status).toBe('removing')
          })
      )

      it.live('passes a choice over once its lost login has restarted the Step a few times', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] })
          const revoked = 'OAuth token revoked · Please run /login'

          for (let lost = 0; lost < 4; lost++) {
            const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

            yield* run(
              withStore(store =>
                store.completeAgentStep(stepLease(claimed), {
                  status: 'failed',
                  failureSummary: revoked,
                  restart: { reason: 'login_revoked' }
                })
              )
            )
          }

          const attempts = yield* attemptsOf(runId)

          expect(attempts.map(attempt => attempt.status)).toEqual(['failed', 'failed', 'failed', 'failed', 'waiting'])
          expect(attempts[3]?.failureSummary).toBe(
            `claude with model ${model} had its login refused for this Step, so the Step passes it over: The Harness lost its login again after 3 fresh starts: ${revoked}`
          )
          expect(attempts[4]?.launchJson?.loginRestarts).toBeUndefined()
          expect(yield* holdsOf(model)).toEqual([])

          const fallback = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

          expect(fallback.launch).toMatchObject({
            harness: 'pi',
            model,
            skipped: [{ harness: 'claude', model, reason: 'login_refused' }]
          })
        })
      )

      it.live('fails the Step on a failure that holds no Harness, as before', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi', model }] })
          const first = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

          yield* report(first)

          expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed'])
          expect(yield* holdsOf(model)).toEqual([])
        })
      )

      it.live('skips a held choice only on its Runner, and only for its model', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const agent = { harness: 'claude', model, fallbacks: [{ harness: 'pi' }] }
          const held = yield* launchAs(agent)

          yield* report(yield* run(claimStepOf(held.runId, { harnesses: ['claude', 'pi'] })), failedToStart)

          const later = yield* launchAs(agent)
          const skipping = yield* run(claimStepOf(later.runId, { harnesses: ['claude', 'pi'] }))

          expect(skipping.launch).toMatchObject({
            harness: 'pi',
            skipped: [{ harness: 'claude', model, reason: 'failed_to_start' }]
          })

          const elsewhere = yield* launchAs(agent)

          const other = yield* run(
            claimStepOf(elsewhere.runId, { harnesses: ['claude', 'pi'], runner: `${runnerId}-personal` })
          )

          expect(other.launch).toMatchObject({ harness: 'claude', model })
          expect(other.launch.skipped).toBeUndefined()

          const otherModel = yield* launchAs({ harness: 'claude', model: ownModel() })
          const sameHarness = yield* run(claimStepOf(otherModel.runId, { harnesses: ['claude'] }))

          expect(sameHarness.launch.harness).toBe('claude')
          expect(sameHarness.launch.skipped).toBeUndefined()
        })
      )

      it.live('holds until a plausible reported time, else for 30 minutes, and never shortens a later hold', () =>
        Effect.gen(function* () {
          const heldFor = (until: string | undefined) =>
            Effect.gen(function* () {
              const model = ownModel()
              const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi' }] })

              yield* report(
                yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] })),
                until === undefined ? { reason: 'out_of_quota' } : { reason: 'out_of_quota', until }
              )

              return ((yield* holdUntil(model))[0] ?? 0) - wallClockMillis()
            })

          const inTwoHours = toIso(toDate(wallClockMillis() + 2 * 60 * 60_000))
          const reported = yield* heldFor(inTwoHours)

          expect(Math.abs(reported - 2 * 60 * 60_000)).toBeLessThan(60_000)

          for (const implausible of [
            toIso(toDate(wallClockMillis() - 60_000)),
            toIso(toDate(wallClockMillis() + 9 * 24 * 60 * 60_000))
          ])
            expect(Math.abs((yield* heldFor(implausible)) - 30 * 60_000)).toBeLessThan(60_000)

          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi' }] })
          const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))
          const later = toDate(wallClockMillis() + 2 * 60 * 60_000)

          yield* run(
            withDb(db =>
              db
                .insert(runnerHarnessHolds)
                .values({ runnerId, workspaceId, harness: 'claude', model, reason: 'out_of_quota', until: later })
            )
          )
          yield* report(claimed, failedToStart)

          expect(yield* holdsOf(model)).toMatchObject([{ reason: 'out_of_quota', until: later }])
          expect((yield* attemptsOf(runId))[0]?.failureSummary).toContain(
            `is out of quota, so this Runner holds it until ${later.toISOString()}`
          )
        })
      )

      it.live('leaves a Step whose every choice is held waiting, and claims younger Steps past it', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model })

          yield* report(yield* run(claimStepOf(runId, { harnesses: ['claude'] })), failedToStart)

          const younger = yield* launchAs({ harness: 'claude', model: ownModel() })

          expect((yield* run(claimStepOf(younger.runId, { harnesses: ['claude'] }))).launch.harness).toBe('claude')
          yield* claimNoneOf(runId, ['claude'])
          expect((yield* attemptsOf(runId)).map(attempt => [attempt.status, attempt.startedAt])).toEqual([
            ['failed', expect.any(Date)],
            ['waiting', null]
          ])
        })
      )

      it.live(
        'ends a hold that ran out and wakes the Workspace’s Runners, which claim the Step on its first choice',
        () =>
          Effect.gen(function* () {
            const model = ownModel()
            const { runId } = yield* launchAs({ harness: 'claude', model })

            yield* report(yield* run(claimStepOf(runId, { harnesses: ['claude'] })), failedToStart)

            const signals = yield* listenForWork

            yield* run(
              withDb(db =>
                db
                  .update(runnerHarnessHolds)
                  .set({ until: toDate(wallClockMillis() - 1000) })
                  .where(and(eq(runnerHarnessHolds.runnerId, runnerId), eq(runnerHarnessHolds.model, model)))
              )
            )
            yield* run(withStore(store => store.fireDueClocks()))

            expect(yield* holdsOf(model)).toEqual([])
            // Another suite's sweep may end it first; either way the Workspace hears of it, with no `claimable`, so idle slots wake.
            yield* Effect.suspend(() =>
              signals.some(signal => Object.keys(signal).join() === 'workspaceId')
                ? Effect.void
                : Effect.fail('no signal yet')
            ).pipe(Effect.retry({ times: 40, schedule: Schedule.spaced('50 millis') }))

            const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude'] }))

            expect(claimed.attempt.attempt).toBe(2)
            expect(claimed.launch).toMatchObject({ harness: 'claude', model })
            expect(claimed.launch.skipped).toBeUndefined()
          }).pipe(Effect.scoped)
      )

      it.live('fails a held Step once it runs past its time budget', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model }, 1000)
          const first = yield* run(claimStepOf(runId, { harnesses: ['claude'] }))

          yield* report(first, failedToStart)
          yield* Effect.sleep('1500 millis')
          yield* run(withStore(store => store.fireDueClocks()))

          const attempts = yield* attemptsOf(runId)

          expect(attempts[1]?.deadlineAt).toEqual(attempts[0]?.deadlineAt)
          expect(attempts.map(attempt => [attempt.status, attempt.failureSummary])).toEqual([
            ['failed', expect.stringContaining('failed to start')],
            ['failed', 'The Step ran past its time budget']
          ])
        })
      )

      it.live('retries lost Runners after its harnesses failed, outside the attempt limit', () =>
        Effect.gen(function* () {
          const model = ownModel()

          const { runId } = yield* launchAs({
            harness: 'claude',
            model,
            fallbacks: [
              { harness: 'codex', model },
              { harness: 'pi', model },
              { harness: 'antigravity', model }
            ]
          })

          const harnesses = ['claude', 'codex', 'pi', 'antigravity']

          for (let held = 0; held < 3; held++)
            yield* report(yield* run(claimStepOf(runId, { harnesses })), failedToStart)

          // Each attempt is claimed with a lease that has already run out, as a Runner that died at once leaves it.
          for (let lost = 0; lost < 3; lost++) {
            const claimed = yield* run(claimStepOf(runId, { harnesses, now: toDate(wallClockMillis() - 10 * 60_000) }))

            expect(claimed.attempt.attempt).toBe(4 + lost)
            expect(claimed.launch.harness).toBe('antigravity')
            yield* reofferEveryExpiredLease
          }

          const attempts = yield* attemptsOf(runId)

          expect(attempts.map(attempt => [attempt.attempt, attempt.status])).toEqual([
            [1, 'failed'],
            [2, 'failed'],
            [3, 'failed'],
            [4, 'failed'],
            [5, 'failed'],
            [6, 'failed'],
            [7, 'waiting']
          ])
          expect(attempts[5]?.failureSummary).toBe(failedRunner)
        })
      )

      it.live('holds once and starts one attempt when the same completion is reported twice', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi' }] })
          const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))

          yield* report(claimed, failedToStart)
          const until = yield* holdUntil(model)
          yield* report(claimed, { reason: 'out_of_quota', until: toIso(toDate(wallClockMillis() + 60 * 60_000)) })

          expect((yield* attemptsOf(runId)).map(attempt => attempt.status)).toEqual(['failed', 'waiting'])
          expect(yield* holdUntil(model)).toEqual(until)
        })
      )

      it.live('leaves no Question of the held attempt open', () =>
        Effect.gen(function* () {
          const model = ownModel()
          const { runId, stepAttemptId } = yield* launchAs({ harness: 'claude', model, fallbacks: [{ harness: 'pi' }] })
          const claimed = yield* run(claimStepOf(runId, { harnesses: ['claude', 'pi'] }))
          const questionId = createId()

          yield* run(
            withDb(db =>
              db.insert(questions).values({
                id: questionId,
                workspaceId,
                teamId,
                runId,
                stepKey: 'build',
                waitId: `${runId}-wait`,
                prompt: 'Which branch?',
                stepAttemptId,
                responderPolicyJson: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
                status: 'open'
              })
            )
          )
          yield* report(claimed, failedToStart)

          const [question] = yield* run(withDb(db => db.select().from(questions).where(eq(questions.id, questionId))))

          expect(question?.status).toBe('cancelled')
        })
      )
    })
  })

  it.live('retries an attempt whose Runner stopped responding, from the same base, with its SessionUpdates', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'build'))
      yield* run(withStore(store => store.suspend(lease)))

      const first = yield* run(claimStepOf(admitted.id, { now: toDate(wallClockMillis() - 10 * 60_000) }))

      yield* run(
        withDb(db =>
          db.insert(workSessionUpdates).values({
            id: createId(),
            stepAttemptId: first.attempt.id,
            kind: 'progress',
            content: 'Wrote the parser; tests next.'
          })
        )
      )

      // The worker re-offers it; a claim racing the worker would retry it the same way.
      yield* reofferEveryExpiredLease

      const retry = yield* run(claimStepOf(admitted.id, { replica: replicaB }))

      expect(retry.attempt).toMatchObject({
        attempt: 2,
        retryOfAttemptId: launched.stepAttemptId,
        status: 'waiting',
        baseRevision: first.attempt.baseRevision
      })
      expect(retry.handoff).toEqual([{ attempt: 1, kind: 'progress', content: 'Wrote the parser; tests next.' }])
      expect(yield* run(withStore(store => store.heartbeatAgentStep(stepLease(first))))).toEqual({
        settled: true,
        outputSubmitted: false,
        outputMerged: false,
        questionOpen: false
      })
    })
  )

  it.live('reads a StepAttempt’s SessionUpdates in pages, oldest first, and publishes each one recorded', () =>
    Effect.gen(function* () {
      const secret = `${id}-step-secret`
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(launchStep(lease, 'build'))
      yield* run(withStore(store => store.suspend(lease)))

      const record = (claimed: ClaimedAgentStep, content: string) =>
        RunService.use(
          service =>
            service.recordStepSessionUpdate?.({
              attemptId: claimed.attempt.id,
              credential: mintStepCredential(secret, {
                stepAttemptId: claimed.attempt.id,
                leaseId: claimed.unit.leaseId ?? '',
                fencingToken: claimed.unit.fencingToken ?? ''
              }),
              secret,
              kind: 'progress',
              content
            }) ?? Effect.die('SessionUpdates are not recorded')
        )

      // Its 60 s lease has 3 s left: other suites' workers re-offer expired leases in this database, so a lease that
      // had already run out could be taken from it before its updates are recorded.
      const claimedAt = wallClockMillis() - 57_000
      const first = yield* run(claimStepOf(admitted.id, { now: toDate(claimedAt) }))

      for (const content of ['Read the intake.', 'Added the retry budget.', 'Tests pass.'])
        yield* run(record(first, content))

      yield* Effect.sleep(Math.max(0, claimedAt + 60_000 - wallClockMillis()) + 50)
      yield* reofferEveryExpiredLease

      const second = yield* run(claimStepOf(admitted.id, { replica: replicaB }))
      yield* run(record(second, 'Picked up from attempt 1.'))

      const page = (stepAttemptId: string, cursor?: string) =>
        run(
          RunService.use(service =>
            service.listStepSessionUpdates({
              runId: admitted.id,
              stepAttemptId,
              limit: 2,
              ...(cursor === undefined ? undefined : { cursor })
            })
          )
        )

      const contentOf = (listed: { readonly items: readonly { readonly content: string }[] }) =>
        listed.items.map(update => update.content)

      const opening = yield* page(first.attempt.id)

      expect(contentOf(opening)).toEqual(['Read the intake.', 'Added the retry budget.'])
      expect(opening.next).toBeDefined()

      const closing = yield* page(first.attempt.id, opening.next)

      expect(contentOf(closing)).toEqual(['Tests pass.'])
      expect(closing.next).toBeUndefined()
      expect(contentOf(yield* page(second.attempt.id))).toEqual(['Picked up from attempt 1.'])
      expect(
        yield* failure(
          RunService.use(service =>
            service.listStepSessionUpdates({ runId: `${id}-another-run`, stepAttemptId: first.attempt.id })
          )
        )
      ).toBe('not_found')

      const published = yield* run(
        withDb(db =>
          db
            .select({
              stepAttemptId: liveEvents.stepAttemptId,
              teamId: liveEvents.teamId,
              data: liveEvents.dataJson
            })
            .from(liveEvents)
            .where(
              and(
                eq(liveEvents.type, LiveEventTypes.RunSessionUpdateCreated),
                sql`${liveEvents.dataJson}->>'runId' = ${admitted.id}`
              )
            )
            .orderBy(liveEvents.commitPosition)
        )
      )

      const announced = (stepAttemptId: string) => ({
        stepAttemptId,
        teamId,
        data: {
          kind: 'run',
          operation: 'created',
          workspaceId,
          teamId,
          runId: admitted.id,
          stepAttemptId,
          stepKey: 'build'
        }
      })

      expect(published).toEqual([
        announced(first.attempt.id),
        announced(first.attempt.id),
        announced(first.attempt.id),
        announced(second.attempt.id)
      ])
    })
  )

  it.live(
    'retries a Step from its checkpoint however often its Runner stops responding, outside its retry budget',
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        yield* run(launchStep(lease, 'build'))
        yield* run(withStore(store => store.suspend(lease)))

        // More lost Runners than a Step once had attempts, each leaving a lease that has already run out.
        const losses = 3

        for (let attempt = 1; attempt <= losses; attempt++) {
          const claimed = yield* run(claimStepOf(admitted.id, { now: toDate(wallClockMillis() - 10 * 60_000) }))

          expect(claimed.attempt.attempt).toBe(attempt)
          yield* reofferEveryExpiredLease
        }

        const healthy = yield* run(claimStepOf(admitted.id, { replica: replicaB }))

        expect(healthy.attempt).toMatchObject({ attempt: losses + 1, status: 'waiting' })

        const failures = yield* run(
          withDb(db =>
            db
              .select({ failure: stepAttempts.failureSummary })
              .from(stepAttempts)
              .where(and(eq(stepAttempts.runId, admitted.id), eq(stepAttempts.stepKey, 'build')))
          )
        )

        expect(failures.filter(({ failure }) => failure?.includes('ran out of attempts'))).toEqual([])
      })
  )

  /** Claims the Step's next attempt on `runner` with a lease that has already run out, and lets the worker lose it. */
  const loseStepOn = (runId: string, runner: string) =>
    Effect.gen(function* () {
      yield* run(claimStepOf(runId, { runner, now: toDate(wallClockMillis() - 10 * 60_000) }))
      yield* reofferEveryExpiredLease
    })

  const buildAttemptsOf = (runId: string) =>
    run(
      withDb(db =>
        db
          .select({ status: stepAttempts.status, failure: stepAttempts.failureSummary })
          .from(stepAttempts)
          .where(and(eq(stepAttempts.runId, runId), eq(stepAttempts.stepKey, 'build')))
          .orderBy(stepAttempts.attempt)
      )
    )

  it.live('fails a Step that three different Runners stopped responding in, as it may be what stops them', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(launchStep(lease, 'build'))
      yield* run(withStore(store => store.suspend(lease)))

      for (const runner of [runnerId, `${runnerId}-personal`, `${runnerId}-third`])
        yield* loseStepOn(admitted.id, runner)

      expect(yield* buildAttemptsOf(admitted.id)).toEqual([
        { status: 'failed', failure: failedRunner },
        { status: 'failed', failure: failedRunner },
        { status: 'failed', failure: `${failedRunner}, on 3 different Runners, so the Step may be what stops them` }
      ])
    })
  )

  it.live('fails a Step its lone Runner keeps stopping in, once it has lost it the most times a Step may', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(launchStep(lease, 'build'))
      yield* run(withStore(store => store.suspend(lease)))

      for (let lost = 0; lost < lossesLimit; lost++) yield* loseStepOn(admitted.id, runnerId)

      const attempts = yield* buildAttemptsOf(admitted.id)

      expect(attempts).toHaveLength(lossesLimit)
      expect(attempts.at(-2)).toEqual({ status: 'failed', failure: failedRunner })
      expect(attempts.at(-1)).toEqual({
        status: 'failed',
        failure: `${failedRunner}, ${lossesLimit} times, so the Step may be what stops it`
      })
    })
  )

  it.live('tells the Runner’s people once that it keeps losing Steps, not once per Run', () =>
    Effect.gen(function* () {
      const personal = `${runnerId}-personal`

      for (let lost = 0; lost < 3; lost++) {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        yield* run(launchStep(lease, 'build'))
        yield* run(withStore(store => store.suspend(lease)))
        yield* run(claimStepOf(admitted.id, { runner: personal, now: toDate(wallClockMillis() - 10 * 60_000) }))
        yield* reofferEveryExpiredLease
      }

      const told = yield* run(
        withDb(db =>
          db
            .select({ recipient: notifications.recipientUserId, payload: notifications.payloadJson })
            .from(notifications)
            .where(
              and(
                eq(notifications.kind, 'runner_problem'),
                eq(notifications.subjectKind, 'runner'),
                eq(notifications.subjectId, personal)
              )
            )
        )
      )

      expect(told).toEqual([
        { recipient: 'user-1', payload: expect.objectContaining({ runnerName: 'Personal runner' }) }
      ])
    })
  )

  it.live(
    'tells a shared Runner’s owners and admins once a UTC day that it keeps losing Steps, not after one loss',
    () =>
      Effect.gen(function* () {
        const shared = `${runnerId}-${createId()}`
        const admin = `${shared}-admin`
        const member = `${shared}-member`
        const now = toDate(wallClockMillis())

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* db.insert(agents).values({
                id: `${shared}-identity`,
                name: shared,
                hostId: `${id}-host`,
                mode: 'autonomous',
                publicKey: '{}',
                metadata: encodeJsonStringSync({ workspaceId, runnerId: shared }),
                createdAt: now,
                updatedAt: now
              })
              yield* db.insert(runners).values({
                id: shared,
                workspaceId,
                agentIdentityId: `${shared}-identity`,
                scopeKind: 'workspace',
                teamAccessMode: 'all',
                name: 'Shared runner',
                status: 'active',
                capabilitiesJson: {
                  harnesses: [],
                  configWriters: [],
                  sandboxBackends: [],
                  deliveryTools: [],
                  bun: { available: true },
                  secretProviderTypes: [],
                  resourceLimits: {},
                  profile: true
                },
                createdAt: now,
                updatedAt: now
              })

              for (const [userId, role] of [
                [admin, 'admin'],
                [member, 'member']
              ] as const) {
                yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.com` })
                yield* db
                  .insert(members)
                  .values({ id: `${userId}-member`, organizationId: workspaceId, userId, role, createdAt: now })
              }
            })
          )
        )

        const admitted = yield* run(admit())

        const lose = (at: string) =>
          run(
            Effect.gen(function* () {
              const db = yield* KitmanDb

              return yield* recordLoss(
                db,
                {
                  runnerId: shared,
                  workspaceId,
                  runId: admitted.id,
                  deferredName: 'agent_work/build',
                  workUnitId: createId()
                },
                toDate(at)
              )
            })
          )

        const told = withDb(db =>
          db
            .select({ recipient: notifications.recipientUserId, cause: notifications.cause })
            .from(notifications)
            .where(
              and(
                eq(notifications.kind, 'runner_problem'),
                eq(notifications.subjectKind, 'runner'),
                eq(notifications.subjectId, shared),
                inArray(notifications.recipientUserId, [admin, member])
              )
            )
            .orderBy(notifications.cause)
        )

        yield* lose('2030-01-01T10:00:00.000Z')
        expect(yield* run(told)).toEqual([])

        yield* lose('2030-01-01T11:00:00.000Z')
        yield* lose('2030-01-01T12:00:00.000Z')
        yield* lose('2030-01-02T10:00:00.000Z')
        expect(yield* run(told)).toEqual([{ recipient: admin, cause: 'lost_steps:2030-01-01' }])

        yield* lose('2030-01-02T11:00:00.000Z')
        expect(yield* run(told)).toEqual([
          { recipient: admin, cause: 'lost_steps:2030-01-01' },
          { recipient: admin, cause: 'lost_steps:2030-01-02' }
        ])
      })
  )

  it.live('re-offers only held leases: an unleased Step with a past expiry is not read every tick', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const longAgo = toDate(Date.UTC(1999, 0, 1))
      const stepAttemptId = createId()

      yield* run(
        withDb(db =>
          db.insert(stepAttempts).values({
            id: stepAttemptId,
            workspaceId: admitted.workspaceId,
            teamId: admitted.teamId,
            runId: admitted.id,
            stepKey: 'unleased',
            sequence: 0,
            required: false,
            outputRejections: 0,
            reviewEvidenceJson: [],
            attempt: 1,
            status: 'waiting',
            inputManifestJson: { manifestVersion: 1, assembledAt: longAgo.toISOString(), entries: [] },
            executionJson: { agent: { id: 'builder' }, metadata: {} },
            deferredName: 'unleased',
            checkout: 'none',
            createdAt: longAgo,
            updatedAt: longAgo
          })
        )
      )
      yield* run(
        withDb(db =>
          db.insert(workUnits).values({
            id: stepAttemptId,
            workspaceId: admitted.workspaceId,
            teamId: admitted.teamId,
            runId: admitted.id,
            kind: 'agent_step',
            leaseExpiresAt: longAgo,
            createdAt: longAgo,
            updatedAt: longAgo
          })
        )
      )

      // As of 2000 only this Step's expiry has passed.
      expect(yield* run(withStore(store => store.reofferExpiredLeases(toDate(Date.UTC(2000, 0, 1)))))).toBe(0)
    })
  )

  /** Uploads `bytes` as the attempt's session through a checkpoint slot, as the Runner does. */
  const keepSession = (claimed: ClaimedAgentStep, bytes: Uint8Array, lease = stepLease(claimed)) =>
    Effect.gen(function* () {
      const store = yield* RunFileStore
      const objectStorage = yield* ObjectStorage
      const scope = { workspaceId, runId: claimed.run.id, checkpoint: lease }

      const { file, upload } = yield* store.slot(scope, {
        step: 'session',
        madeBy: 'agent',
        ...checkpointSessionFile('zstd'),
        byteSize: bytes.byteLength,
        sha256: digestSha256(bytes, 'hex')
      })

      if (upload?.kind === 'single' && objectStorage.local !== undefined)
        yield* objectStorage.local.put({
          token: new URL(upload.url).pathname.split('/').at(-1) ?? '',
          contentType: checkpointSessionFile('zstd').contentType,
          body: new Blob([bytes])
        })

      return yield* store.complete(scope, { fileId: file.id })
    })

  /** What a presigned GET of the local driver answers. */
  const download = (url: string) =>
    Effect.gen(function* () {
      const objectStorage = yield* ObjectStorage

      if (objectStorage.local === undefined) return yield* Effect.die('the local driver has no download endpoint')
      const { body } = yield* objectStorage.local.get({ token: new URL(url).pathname.split('/').at(-1) ?? '' })

      return new Uint8Array(yield* Effect.promise(() => new Response(body).arrayBuffer()))
    })

  const fileRow = (fileId: string) =>
    withDb(db =>
      db
        .select({
          purpose: runFiles.purpose,
          madeBy: runFiles.madeBy,
          step: runFiles.step,
          stepAttemptId: runFiles.stepAttemptId,
          status: runFiles.status,
          objectKey: runFiles.objectKey
        })
        .from(runFiles)
        .where(eq(runFiles.id, fileId))
    ).pipe(Effect.map(([row]) => row))

  /** A session as a Runner packs it. */
  const session = (text: string) =>
    Effect.gen(function* () {
      return yield* (yield* Compression).zstd.compress(new TextEncoder().encode(text))
    }).pipe(Effect.provide(Compression.layer))

  const expireAndRetry = (claimed: ClaimedAgentStep) =>
    Effect.gen(function* () {
      yield* withDb(db =>
        db
          .update(workUnits)
          .set({ leaseExpiresAt: toDate(wallClockMillis() - 60_000) })
          .where(eq(workUnits.id, claimed.attempt.id))
      )
      yield* withStore(store => store.reofferExpiredLeases()).pipe(
        Effect.repeat({ until: reoffered => reoffered === 0 })
      )

      return yield* claimStepOf(claimed.run.id, { replica: replicaB })
    })

  /** A Run whose agent Step `build` has been claimed. */
  const claimedBuild = Effect.gen(function* () {
    const admitted = yield* admit()
    const lease = leaseOf(yield* claimRun(admitted.id))
    yield* launchStep(lease, 'build')
    yield* withStore(store => store.suspend(lease))

    return yield* claimStepOf(admitted.id)
  })

  it.live('resumes a retried attempt from a presigned GET of the session its last checkpoint kept through a slot', () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const bytes = yield* session('the transcript')
      const file = yield* run(keepSession(first, bytes))
      const ref = `refs/kitman/checkpoints/${first.run.id}/${first.attempt.id}`

      yield* run(
        withStore(store =>
          store.recordCheckpoint(stepLease(first), {
            ref,
            revision: 'rev-1',
            session: { harness: 'claude', id: 'session-1', name: 'session-1.jsonl', fileId: file.id }
          })
        )
      )

      expect(yield* run(fileRow(file.id))).toMatchObject({
        purpose: 'checkpoint',
        madeBy: 'agent',
        step: 'build',
        stepAttemptId: first.attempt.id,
        status: 'available'
      })

      const retry = yield* run(expireAndRetry(first))
      const resumed = yield* run(withStore(store => store.resumePoint(stepLease(retry))))

      expect(resumed).toEqual({
        ref,
        revision: 'rev-1',
        session: { harness: 'claude', id: 'session-1', name: 'session-1.jsonl', url: expect.any(String) }
      })
      expect(yield* run(download(resumed?.session?.url ?? ''))).toEqual(bytes)
    })
  )

  it.live('refuses a checkpoint slot under a lease another claim fenced out', () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const held = stepLease(first)

      yield* run(
        withDb(db =>
          db
            .update(workUnits)
            .set({ fencingToken: String(Number(held.fencingToken) + 1) })
            .where(eq(workUnits.id, first.attempt.id))
        )
      )

      expect(yield* failure(keepSession(first, yield* session('stale'), held))).toBe('stale_lease')
      expect(
        yield* run(withDb(db => db.select().from(runFiles).where(eq(runFiles.stepAttemptId, first.attempt.id))))
      ).toEqual([])
    })
  )

  it.live('never lists a checkpoint file nor presigns it for people, and never refuses one for quota', () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const full = { workspaceId, purpose: 'task_asset' as const, bytes: quotaBytes }

      yield* run(withDb(db => db.transaction(tx => useStorage(tx, full))))

      const file = yield* run(
        keepSession(first, yield* session('over quota')).pipe(
          Effect.ensuring(
            Effect.orDie(withDb(db => db.transaction(tx => useStorage(tx, { ...full, bytes: -quotaBytes }))))
          ),
          Effect.orDie
        )
      )

      const files = { workspaceId, runId: first.run.id }

      expect(file.status).toBe('available')
      expect(yield* run(RunFileStore.use(store => store.list(files, {})))).toEqual([])
      expect(yield* run(RunFileStore.use(store => store.count(files, {})))).toBe(0)
      expect(yield* failure(RunFileStore.use(store => store.urls(files, [file.id])))).toBe('not_found')
    })
  )

  it.live('continues a retried attempt from the last checkpoint, and forgets checkpoints once the Run settles', () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const ref = `refs/kitman/checkpoints/${first.run.id}/${first.attempt.id}`

      const checkpoint = (revision: string) =>
        Effect.gen(function* () {
          const file = yield* keepSession(first, yield* session(revision))

          yield* withStore(store =>
            store.recordCheckpoint(stepLease(first), {
              ref,
              revision,
              session: { harness: 'claude', id: 'session-1', name: 'session-1.jsonl', fileId: file.id }
            })
          )

          return file
        })

      const replaced = yield* run(checkpoint('rev-1'))
      const last = yield* run(checkpoint('rev-22'))
      const replacedKey = (yield* run(fileRow(replaced.id)))?.objectKey ?? ''
      const lastKey = (yield* run(fileRow(last.id)))?.objectKey ?? ''

      // The second session replaced the first, whose object goes.
      expect(yield* run(disposalOf(replacedKey))).toEqual([{ bytes: replaced.byteSize, purpose: 'checkpoint' }])
      expect((yield* run(fileRow(replaced.id)))?.status).toBe('removing')
      // Parked and claimed again, an attempt carries on from its own checkpoint.
      expect(yield* run(withStore(store => store.resumePoint(stepLease(first))))).toMatchObject({ revision: 'rev-22' })

      const retry = yield* run(expireAndRetry(first))

      expect(yield* run(withStore(store => store.resumePoint(stepLease(retry))))).toMatchObject({
        ref,
        revision: 'rev-22',
        session: { harness: 'claude', id: 'session-1', name: 'session-1.jsonl' }
      })

      const settledOf = withStore(store => store.settledCheckpoints(runnerId)).pipe(
        Effect.map(rows => rows.filter(row => row.ref?.includes(first.run.id)).map(row => row.stepAttemptId))
      )

      expect(yield* run(settledOf)).toEqual([])
      expect(yield* failure(withStore(store => store.resumePoint(stepLease(first))))).toBe('stale_lease')

      yield* run(withStore(store => store.stop(first.run.id)))
      // A canceled Run can still be resumed, so its checkpoints stay until it has been left that way for a while.
      expect(yield* run(settledOf)).toEqual([])
      yield* run(withStore(store => store.forgetCheckpoints(runnerId, [first.attempt.id])))
      expect((yield* run(fileRow(last.id)))?.status).not.toBe('removing')

      yield* run(
        withDb(db =>
          db
            .update(runs)
            .set({ updatedAt: toDate('2020-01-01T00:00:00Z') })
            .where(eq(runs.id, first.run.id))
        )
      )
      expect(yield* run(settledOf)).toEqual([first.attempt.id])

      yield* run(withStore(store => store.forgetCheckpoints(runnerId, [first.attempt.id])))

      expect(yield* run(disposalOf(lastKey))).toEqual([{ bytes: last.byteSize, purpose: 'checkpoint' }])
      expect((yield* run(fileRow(last.id)))?.status).toBe('removing')
      expect(yield* run(settledOf)).toEqual([])
    })
  )

  /** Checkpoints the attempt's workspace and a session under `ref`, as the Runner does. */
  const checkpointWithSession = (claimed: ClaimedAgentStep, revision: string) =>
    Effect.gen(function* () {
      const file = yield* keepSession(claimed, yield* session(revision))
      const ref = `refs/kitman/checkpoints/${claimed.run.id}/${claimed.attempt.id}`

      yield* withStore(store =>
        store.recordCheckpoint(stepLease(claimed), {
          ref,
          revision,
          session: { harness: 'claude', id: 'session-1', name: 'session-1.jsonl', fileId: file.id }
        })
      )

      return { file, ref }
    })

  /** Fails the claimed Step as its Runner reports it, fails the Run, and resumes it. */
  const failAndResume = (
    claimed: ClaimedAgentStep,
    steer?: { readonly text: string; readonly sender: typeof actor; readonly idempotencyKey: string }
  ) =>
    Effect.gen(function* () {
      yield* withStore(store =>
        store.completeAgentStep(stepLease(claimed), { status: 'failed', failureSummary: 'Usage limit reached' })
      )

      const woken = yield* claimRun(claimed.run.id)

      yield* withStore(store =>
        store.finish(leaseOf(woken), { status: 'failed', failureSummary: 'Usage limit reached' })
      )
      yield* withOperations(operations => operations.resume(claimed.run.id, steer))

      return yield* claimStepOf(claimed.run.id)
    })

  /** Checkpoints the attempt's workspace and a stored conversation, as the Runner does for Antigravity. */
  const checkpointConversation = (
    claimed: ClaimedAgentStep,
    conversation: { readonly harness: string; readonly id: string; readonly name: string }
  ) =>
    Effect.gen(function* () {
      const file = yield* keepSession(claimed, yield* session('rev-1'))

      yield* withStore(store =>
        store.recordCheckpoint(stepLease(claimed), {
          ref: `refs/kitman/checkpoints/${claimed.run.id}/${claimed.attempt.id}`,
          revision: 'rev-1',
          session: { ...conversation, fileId: file.id }
        })
      )

      return file
    })

  it.live('resumes a stored conversation on the retry of a Step whose attempt failed', () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const conversation = { harness: 'antigravity', id: 'conversation-1', name: conversationSessionName }
      const file = yield* run(checkpointConversation(first, conversation))

      const retry = yield* run(failAndResume(first))

      expect(yield* run(withStore(store => store.resumePoint(stepLease(retry))))).toMatchObject({
        revision: 'rev-1',
        session: conversation
      })
      expect((yield* run(fileRow(file.id)))?.status).not.toBe('removing')
    })
  )

  it.live('forgets a stored conversation when its Harness stopped in its error state', () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const conversation = { harness: 'antigravity', id: 'conversation-1', name: conversationSessionName }
      const file = yield* run(checkpointConversation(first, conversation))

      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(first), {
            status: 'failed',
            failureSummary: 'The Harness stopped in its error state before it submitted its Output.',
            restart: { reason: 'harness_error' }
          })
        )
      )

      const retry = yield* run(claimStepOf(first.run.id))

      expect(yield* run(withStore(store => store.resumePoint(stepLease(retry))))).not.toHaveProperty('session')
      expect((yield* run(fileRow(file.id)))?.status).toBe('removing')
    })
  )

  it.live('starts a resumed Step on a new session when its session failed, from its workspace and with the steer', () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const { file, ref } = yield* run(checkpointWithSession(first, 'rev-1'))
      const steer = { text: 'Start over from the brief', sender: actor, idempotencyKey: createId() }

      const retry = yield* run(failAndResume(first, steer))

      expect(retry.attempt.attempt).toBe(2)
      expect(yield* run(withStore(store => store.resumePoint(stepLease(retry))))).toEqual({ ref, revision: 'rev-1' })
      expect(retry.steering).toEqual(['Start over from the brief'])
      expect((yield* run(fileRow(file.id)))?.status).toBe('removing')
    })
  )

  it.live('starts a Step again on a new session from its workspace when its Harness stopped in its error state', () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const { file, ref } = yield* run(checkpointWithSession(first, 'rev-1'))

      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(first), {
            status: 'failed',
            failureSummary: 'The Harness stopped in its error state before it submitted its Output.',
            restart: { reason: 'harness_error' }
          })
        )
      )

      const retry = yield* run(claimStepOf(first.run.id))

      expect(retry.attempt.attempt).toBe(2)
      expect(yield* run(withStore(store => store.resumePoint(stepLease(retry))))).toEqual({ ref, revision: 'rev-1' })
      expect((yield* run(fileRow(file.id)))?.status).toBe('removing')
    })
  )

  it.live("starts a new session after a failed attempt that resumed an earlier one's and checkpointed nothing", () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const { ref } = yield* run(checkpointWithSession(first, 'rev-1'))
      const second = yield* run(expireAndRetry(first))

      const third = yield* run(failAndResume(second))

      expect(third.attempt.attempt).toBe(3)
      expect(yield* run(withStore(store => store.resumePoint(stepLease(third))))).toEqual({ ref, revision: 'rev-1' })
    })
  )

  it.live("keeps an earlier attempt's session for the retry of an attempt whose Harness failed to start", () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const { file } = yield* run(checkpointWithSession(first, 'rev-1'))
      const second = yield* run(expireAndRetry(first))

      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(second), {
            status: 'failed',
            failureSummary: 'herdr-core refused to start the Harness: no such binary',
            harnessHold: { reason: 'failed_to_start' }
          })
        )
      )
      yield* run(withDb(db => db.delete(runnerHarnessHolds).where(eq(runnerHarnessHolds.runnerId, runnerId))))
      const third = yield* run(claimStepOf(first.run.id))

      expect(third.attempt.attempt).toBe(3)
      expect(yield* run(withStore(store => store.resumePoint(stepLease(third))))).toMatchObject({
        session: { harness: 'claude', id: 'session-1' }
      })
      expect((yield* run(fileRow(file.id)))?.status).not.toBe('removing')
    })
  )

  it.live('keeps the sessions of a Step that failed at a prompt before its Harness started', () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      const { file } = yield* run(checkpointWithSession(first, 'rev-1'))
      const second = yield* run(expireAndRetry(first))

      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(second), {
            status: 'failed',
            failureSummary: 'The Harness stopped at a prompt before it started: Trust them?',
            harnessStarted: false
          })
        )
      )

      expect((yield* run(fileRow(file.id)))?.status).not.toBe('removing')
    })
  )

  it.live('resumes the session of a Step whose Run was stopped', () =>
    Effect.gen(function* () {
      const first = yield* run(claimedBuild)
      yield* run(checkpointWithSession(first, 'rev-1'))

      yield* run(withStore(store => store.stop(first.run.id)))
      yield* run(withOperations(operations => operations.resume(first.run.id)))
      const retry = yield* run(claimStepOf(first.run.id))

      expect(yield* run(withStore(store => store.resumePoint(stepLease(retry))))).toMatchObject({
        session: { harness: 'claude', id: 'session-1' }
      })
    })
  )

  it.live(
    "keeps a checkpoint of a Step still running after its Run settled, as a judge's, until the Step settles",
    () =>
      Effect.gen(function* () {
        const judge = yield* run(claimedBuild)
        const file = yield* run(keepSession(judge, yield* session('judging')))
        const sessionKey = (yield* run(fileRow(file.id)))?.objectKey ?? ''

        yield* run(
          withStore(store =>
            store.recordCheckpoint(stepLease(judge), {
              session: { harness: 'claude', id: 'session-1', name: 'session-1.jsonl', fileId: file.id }
            })
          )
        )
        yield* run(withDb(db => db.update(runs).set({ status: 'completed' }).where(eq(runs.id, judge.run.id))))

        const settledOf = withStore(store => store.settledCheckpoints(runnerId)).pipe(
          Effect.map(rows => rows.filter(row => row.stepAttemptId === judge.attempt.id).map(row => row.stepAttemptId))
        )

        const forget = withStore(store => store.forgetCheckpoints(runnerId, [judge.attempt.id]))

        expect(yield* run(settledOf)).toEqual([])
        yield* run(forget)
        expect(yield* run(disposalOf(sessionKey))).toEqual([])

        yield* run(
          withDb(db =>
            db.update(stepAttempts).set({ status: 'completed' }).where(eq(stepAttempts.id, judge.attempt.id))
          )
        )

        expect(yield* run(settledOf)).toEqual([judge.attempt.id])
        yield* run(forget)
        expect(yield* run(disposalOf(sessionKey))).toEqual([{ bytes: file.byteSize, purpose: 'checkpoint' }])
      })
  )

  it.live("starts a Child Run's Intent with the constraints its parent hands it, besides the parent's own", () =>
    Effect.gen(function* () {
      const parent = yield* run(admit(loopSlug, ['Keep the public API as it is']))
      const lease = leaseOf(yield* run(claimRun(parent.id)))

      const child = yield* run(
        withStore(store =>
          store.admitChild(lease, {
            step: 'rebuild',
            loop: loopSlug,
            input: { name: 'rebuild' },
            deferredName: 'call/rebuild',
            constraints: ['Settle what an earlier Build left standing: Unresolved blocker at a.ts:1: bad']
          })
        )
      )

      const [intent] = yield* run(
        withDb(db =>
          db
            .select({ intent: runIntents.intentJson })
            .from(runIntents)
            .where(eq(runIntents.runId, child.runId))
            .orderBy(asc(runIntents.version))
            .limit(1)
        )
      )

      expect(intent?.intent).toMatchObject({
        constraints: expect.arrayContaining([
          expect.objectContaining({ text: 'Keep the public API as it is', source: 'parent' }),
          expect.objectContaining({
            text: 'Settle what an earlier Build left standing: Unresolved blocker at a.ts:1: bad',
            source: 'launch'
          })
        ])
      })
    })
  )

  it.live(
    "stops a `first`'s losing wait, Question, Child Run, agent Step with its own Question and steer, and verification, leaving what already settled, and a resume leaves them stopped",
    () =>
      Effect.gen(function* () {
        const parent = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(parent.id)))
        const now = toDate(wallClockMillis())

        const call = (step: string) =>
          withStore(store =>
            store.admitChild(lease, { step, loop: loopSlug, input: { name: step }, deferredName: `call/${step}` })
          )

        const built = yield* run(call('built'))
        const kept = yield* run(call('kept'))

        yield* run(launchStep(lease, 'drafted'))
        yield* run(launchStep(lease, 'reviewed'))
        yield* run(
          withStore(store =>
            Effect.andThen(
              store.putQuestion(lease, { step: 'ship', prompt: 'Ship?', deferredName: 'ask/ship' }),
              store.awaitEvent(lease, {
                step: 'approved',
                deferredName: 'wait_for/approved',
                event: 'change_request.approval',
                startedAt: now,
                timeoutAt: toDate(now.getTime() + 60_000)
              })
            )
          )
        )

        const verificationId = createId()
        const steerId = createId()

        yield* Effect.promise(() =>
          runtime.runPromise(
            Effect.flatMap(KitmanDb, db =>
              db.transaction(db =>
                Effect.gen(function* () {
                  yield* db.insert(workUnits).values({
                    id: verificationId,
                    workspaceId,
                    teamId,
                    runId: parent.id,
                    kind: 'verification'
                  })
                  yield* db.insert(runVerifications).values({
                    id: verificationId,
                    workspaceId,
                    teamId,
                    runId: parent.id,
                    repoBindingId: `${id}-repo`,
                    step: 'checked',
                    deferredName: 'verify/checked',
                    revision: 'head',
                    checksJson: []
                  })

                  const [drafted] = yield* db
                    .select({ id: stepAttempts.id })
                    .from(stepAttempts)
                    .where(and(eq(stepAttempts.runId, parent.id), eq(stepAttempts.deferredName, 'agent_work/drafted')))

                  yield* db.insert(questions).values({
                    id: createId(),
                    workspaceId,
                    teamId,
                    runId: parent.id,
                    stepKey: 'drafted',
                    waitId: `${parent.id}:drafted`,
                    prompt: 'Which plan?',
                    stepAttemptId: drafted?.id ?? null,
                    responderPolicyJson: {
                      eligibleMemberIds: [],
                      allowWorkspaceAdmins: true
                    }
                  })

                  const [row] = yield* db.select().from(runs).where(eq(runs.id, parent.id))

                  if (row !== undefined)
                    yield* notify(db, { run: row, kind: 'question_waiting', cause: `${parent.id}:drafted` })

                  yield* db.insert(runMessages).values({
                    id: steerId,
                    workspaceId,
                    teamId,
                    rootRunId: parent.id,
                    senderJson: { actorType: 'human', actorId: 'user-1' },
                    recipientJson: { kind: 'step_attempt', id: drafted?.id ?? '' },
                    type: 'instruction',
                    streamKey: 'steer',
                    sequence: 1,
                    payloadJson: { type: 'instruction', instruction: 'Keep the plan short', authority: 'operator' },
                    delivery: 'queued',
                    idempotencyKey: steerId
                  })
                })
              )
            )
          )
        )

        const stopped = [
          'call/built',
          'ask/ship',
          'wait_for/approved',
          'agent_work/drafted',
          'verify/checked',
          'agent_work/unknown'
        ]

        yield* run(
          withStore(store =>
            Effect.andThen(
              store.deferredDone(lease, {
                name: 'first/gate',
                exit: journalSuccess({
                  winner: 'won',
                  stopped: [
                    {
                      entry: 'lost',
                      names: [],
                      visits: [],
                      launches: stopped.map(deferredName => ({ step: deferredName, deferredName }))
                    }
                  ],
                  kept: []
                })
              }),
              store.stopLaunches(lease, { step: 'gate', deferredNames: stopped })
            )
          )
        )

        const state = () =>
          run(
            withDb(db =>
              Effect.all({
                children: db
                  .select({ id: runs.id, status: runs.status })
                  .from(runs)
                  .where(eq(runs.parentRunId, parent.id)),
                asked: db
                  .select({
                    prompt: questions.prompt,
                    status: questions.status
                  })
                  .from(questions)
                  .where(eq(questions.runId, parent.id))
                  .orderBy(asc(questions.prompt)),
                verifications: db
                  .select({
                    status: runVerifications.status,
                    unit: workUnits.status
                  })
                  .from(runVerifications)
                  .innerJoin(workUnits, eq(workUnits.id, runVerifications.id))
                  .where(eq(runVerifications.runId, parent.id)),
                attempts: db
                  .select({ deferredName: stepAttempts.deferredName, status: stepAttempts.status })
                  .from(stepAttempts)
                  .where(eq(stepAttempts.runId, parent.id))
                  .orderBy(asc(stepAttempts.deferredName), asc(stepAttempts.attempt)),
                inbox: db
                  .select({ resolvedAt: notifications.resolvedAt })
                  .from(notifications)
                  .where(
                    and(
                      eq(notifications.subjectKind, 'run'),
                      eq(notifications.subjectId, parent.id),
                      eq(notifications.kind, 'question_waiting')
                    )
                  ),
                waits: db.select().from(runEventWaits).where(eq(runEventWaits.runId, parent.id))
              })
            )
          ).pipe(
            Effect.map(({ children, inbox, ...rest }) => ({
              ...rest,
              children: Object.fromEntries(children.map(row => [row.id, row.status])),
              inbox: inbox.map(row => row.resolvedAt !== null)
            }))
          )

        const expected = {
          children: { [built.runId]: 'canceled', [kept.runId]: 'running' },
          asked: [
            { prompt: 'Ship?', status: 'cancelled' },
            { prompt: 'Which plan?', status: 'cancelled' }
          ],
          verifications: [{ status: 'canceled', unit: 'canceled' }],
          attempts: [
            { deferredName: 'agent_work/drafted', status: 'canceled' },
            { deferredName: 'agent_work/reviewed', status: 'waiting' }
          ],
          inbox: [true, true],
          waits: []
        }

        expect(yield* state()).toEqual(expected)
        expect(
          (yield* run(withOperations(operations => operations.show(parent.id)))).steers.map(steer => steer.delivery)
        ).toEqual(['failed'])

        yield* run(withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'crashed' })))
        yield* run(withOperations(operations => operations.resume(parent.id)))

        const resumed = yield* state()

        expect(resumed).toMatchObject({
          children: { [built.runId]: 'canceled' },
          asked: [{ status: 'cancelled' }, { status: 'cancelled' }],
          verifications: [{ status: 'canceled' }]
        })
        expect(resumed.attempts.filter(attempt => attempt.deferredName === 'agent_work/drafted')).toEqual([
          { deferredName: 'agent_work/drafted', status: 'canceled' }
        ])
        yield* run(withStore(store => store.stop(parent.id)))
      })
  )

  it.live('resolves the parent Step from a Child Run, and stopping the parent stops its children', () =>
    Effect.gen(function* () {
      const parent = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(parent.id)))

      const call = (step: string) =>
        withStore(store =>
          store.admitChild(lease, { step, loop: loopSlug, input: { name: step }, deferredName: `call/${step}` })
        )

      const finished = yield* run(call('first'))

      expect(yield* run(call('first'))).toEqual(finished)

      const stopped = yield* run(call('second'))
      yield* run(launchStep(lease, 'side'))
      yield* run(withStore(store => store.suspend(lease)))

      const child = yield* run(claimRun(finished.runId))
      yield* run(withStore(store => store.finish(leaseOf(child), { status: 'completed', output: { done: true } })))

      expect((yield* run(withStore(store => store.journal(parent.id)))).deferreds).toEqual({
        'call/first': journalSuccess({ done: true })
      })

      yield* run(withStore(store => store.stop(parent.id)))
      yield* run(withStore(store => store.stop(parent.id)))

      const statuses = yield* run(
        withDb(db => db.select({ id: runs.id, status: runs.status }).from(runs).where(eq(runs.parentRunId, parent.id)))
      )

      expect(Object.fromEntries(statuses.map(row => [row.id, row.status]))).toEqual({
        [finished.runId]: 'completed',
        [stopped.runId]: 'canceled'
      })
      expect(yield* run(withStore(store => store.settledRuns([parent.id, stopped.runId, createId()])))).toEqual(
        expect.arrayContaining([parent.id, stopped.runId])
      )

      const attempts = yield* run(
        withDb(db =>
          db.select({ status: stepAttempts.status }).from(stepAttempts).where(eq(stepAttempts.runId, parent.id))
        )
      )

      expect(attempts).toEqual([{ status: 'canceled' }])
    })
  )

  it.live(
    "offers an open Loop's program only to a shared Runner with docker, or a personal Runner, and carries the network",
    () =>
      Effect.gen(function* () {
        const shared = yield* run(admit(browserSlug))

        expect(yield* run(Effect.flip(claimOnly(shared.id, browserDigest, undefined, ['host', 'srt'])))).toBeInstanceOf(
          TestFailure
        )
        expect(yield* run(claimOnly(shared.id, browserDigest, undefined, ['host', 'srt', 'docker']))).toMatchObject({
          runId: shared.id,
          network: 'open'
        })

        const personal = yield* run(admit(browserSlug))

        expect(yield* run(claimOnly(personal.id, browserDigest, 'user-1', ['host']))).toMatchObject({
          runId: personal.id,
          network: 'open'
        })

        const fetcher = yield* run(admit(fetcherSlug))

        expect(yield* run(claimOnly(fetcher.id, fetcherDigest, undefined, ['host', 'srt']))).toMatchObject({
          network: { hosts: ['api.example.com'] }
        })
      })
  )

  it.live('refuses what the Run was not granted', () =>
    Effect.gen(function* () {
      const asking = yield* run(admit(askOnlySlug))
      const lease = leaseOf(yield* run(claimOnly(asking.id, askOnlyDigest)))

      expect(yield* failure(launchStep(lease, 'draft'))).toBe('capability_denied')
      expect(
        yield* failure(
          withStore(store =>
            store.admitChild(lease, { step: 'child', loop: loopSlug, input: {}, deferredName: 'call/child' })
          )
        )
      ).toBe('capability_denied')

      const writer = yield* run(admit(writerSlug))

      const owned = yield* run(claimOnly(writer.id, writerDigest))

      expect(owned.granted).toEqual(['agent_work', 'change_request'])
      expect(
        yield* failure(
          withStore(store =>
            store.putQuestion(leaseOf(owned), { step: 'why', prompt: 'Why?', deferredName: 'ask/why' })
          )
        )
      ).toBe('capability_denied')
    })
  )

  it.live("starts a Child Run in its parent's repository, not its Team's default", () =>
    Effect.gen(function* () {
      const repoBindingId = `${id}-repo-parent`
      const parent = yield* run(admit())

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db.insert(repoBindings).values({
              id: repoBindingId,
              workspaceId,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: repositoryOwner,
              name: 'parent-repo',
              defaultTargetBranch: 'master'
            })
            yield* db.update(runs).set({ repoBindingId }).where(eq(runs.id, parent.id))
          })
        )
      )

      const lease = leaseOf(yield* run(claimRun(parent.id)))

      const child = yield* run(
        withStore(store =>
          store.admitChild(lease, { step: 'child-repo', loop: loopSlug, input: {}, deferredName: 'call/child-repo' })
        )
      )

      const [row] = yield* run(
        withDb(db => db.select({ repoBindingId: runs.repoBindingId }).from(runs).where(eq(runs.id, child.runId)))
      )

      expect(row?.repoBindingId).toBe(repoBindingId)
    })
  )

  it.live(
    "checks a Child Run called by id against its Loop's Input schema and the parent's grant, and puts it on the Task its Input names",
    () =>
      Effect.gen(function* () {
        const taskId = `${id}-task-by-id`
        const parent = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(parent.id)))

        yield* run(
          withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 8800 }))
        )

        const byId = (step: string, loop: string, input: Record<string, string>) =>
          withStore(store => store.admitChild(lease, { step, loop, input, deferredName: `call/${step}`, byId: true }))

        const refusal = (effect: ReturnType<typeof byId>) =>
          run(Effect.flip(effect)).pipe(
            Effect.map(error =>
              error instanceof ApplicationError ? { code: error.code, message: error.message } : error
            )
          )

        const childrenOf = withDb(db => db.select({ id: runs.id }).from(runs).where(eq(runs.parentRunId, parent.id)))

        expect(yield* refusal(byId('no-task', taskReaderSlug, {}))).toMatchObject({
          code: 'loop_input_invalid',
          message: expect.stringMatching(new RegExp(`^Loop "${taskReaderSlug}" refuses the Input: .*taskId`, 'u'))
        })
        expect(yield* refusal(byId('writes', writerSlug, {}))).toMatchObject({
          code: 'loop_capability_missing',
          message: expect.stringMatching(/`change_request`.*`lends`/u)
        })
        expect(yield* refusal(byId('missing', `${id}-no-such-loop`, {}))).toMatchObject({
          code: 'loop_not_published',
          message: expect.stringContaining(`${id}-no-such-loop`)
        })
        expect(yield* run(childrenOf)).toEqual([])

        const child = yield* run(byId('read', taskReaderSlug, { taskId }))

        const [row] = yield* run(
          withDb(db =>
            db.select({ taskId: runs.taskId, loopId: runs.loopId }).from(runs).where(eq(runs.id, child.runId))
          )
        )

        expect(row).toEqual({ taskId, loopId: taskReaderSlug })

        const typed = yield* run(
          withStore(store =>
            store.admitChild(lease, { step: 'typed', loop: writerSlug, input: {}, deferredName: 'call/typed' })
          )
        )

        const [narrowed] = yield* run(
          withDb(db => db.select({ granted: runs.grantedCapabilities }).from(runs).where(eq(runs.id, typed.runId)))
        )

        expect(narrowed?.granted).toEqual(['agent_work'])
      })
  )

  it.live('lists the Loops a Run may call by id: those needing no more than its grant', () =>
    Effect.gen(function* () {
      const parent = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(parent.id)))
      const listed = yield* run(withStore(store => store.callableLoops(lease, {})))
      const ids = listed.map(loop => loop.id)

      expect(ids).toEqual(expect.arrayContaining([askOnlySlug, taskReaderSlug, greeterSlug, loopSlug]))
      expect(ids).not.toContain(writerSlug)
      expect(ids).not.toContain(retrospectiveSlug)
      expect(listed.find(loop => loop.id === taskReaderSlug)).toEqual({
        id: taskReaderSlug,
        title: taskReaderSlug,
        input: [{ name: 'taskId', type: 'string', required: true }],
        inputSchema: taskInput,
        output: {},
        ends: [{ statuses: ['done', 'blocked'] }],
        capabilities: ['ask', 'agent_work']
      })

      const shown = yield* run(withDb(db => programLoopDetail(db, { workspaceId, teamId, loop: taskReaderSlug })))

      expect(shown).toMatchObject(listed.find(loop => loop.id === taskReaderSlug) ?? {})

      const asking = yield* run(admit(askOnlySlug))
      const askOnly = leaseOf(yield* run(claimOnly(asking.id, askOnlyDigest)))

      expect(yield* failure(withStore(store => store.callableLoops(askOnly, {})))).toBe('capability_denied')
    })
  )

  it.live(
    "reads the Run's Task's acceptance criteria as the Task has them now, edits since the Run started included, while the Run's Team may see it",
    () =>
      Effect.gen(function* () {
        const taskId = `${id}-criteria-task`

        yield* run(
          withDb(db =>
            seedTask(db, {
              id: taskId,
              workspaceId,
              teamId,
              key: 'GRT',
              number: 9731,
              acceptanceCriteria: ['Prints totals', 'Files the top costs as Tasks']
            })
          )
        )

        const admitted = yield* run(
          withStore(store =>
            store.admit({
              workspaceId,
              teamId,
              loop: loopSlug,
              input: { name: 'Ada' },
              actor: { actorType: 'human', actorId: 'user-1' },
              requestedByUserId: 'user-1',
              taskId
            })
          )
        )

        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const read = run(withStore(store => store.taskCriteria(lease)))

        expect(yield* read).toEqual({ acceptanceCriteria: ['Prints totals', 'Files the top costs as Tasks'] })

        yield* run(
          withDb(db =>
            db
              .update(tasks)
              .set({ acceptanceCriteriaJson: [' Prints totals ', '  '] })
              .where(eq(tasks.id, taskId))
          )
        )

        expect(yield* read).toEqual({ acceptanceCriteria: ['Prints totals'] })

        const privateTeamId = `${id}-criteria-private-team`

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* seedTeam(db, { workspaceId, teamId: privateTeamId, key: 'CRP' })
              yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
              yield* db
                .update(tasks)
                .set({ teamId: privateTeamId, stateId: seededStateId(privateTeamId, 'Backlog') })
                .where(eq(tasks.id, taskId))
            })
          )
        )

        // The Task moved to a Team the Run's Team cannot see, so the Run reads none of what it has now.
        expect(yield* read).toEqual({})

        const taskless = leaseOf(yield* run(claimRun((yield* run(admit())).id)))

        expect(yield* run(withStore(store => store.taskCriteria(taskless)))).toEqual({})
      })
  )

  it.live(
    'lists the Loops a Run may call as they resolve in the Team of the Task it names, leaving out those it could not start',
    () =>
      Effect.gen(function* () {
        const taskId = `${id}-task-other-team`
        const loop = (suffix: string) => `${id}-callable-${suffix}`

        const inTasksTeam = (suffix: string, manifest: Record<string, JsonValue>) =>
          deployedLoop({
            workspaceId,
            teamId: `${id}-second-team`,
            digest: digestSha256(`${id}:callable-${suffix}`, 'hex'),
            loopSlug: loop(suffix),
            manifest: { id: loop(suffix), checkout: 'none', ...manifest },
            bundle: `callable-${suffix}`
          })

        yield* run(
          withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-second-team`, key: 'GRT', number: 8810 }))
        )
        yield* run(inTasksTeam('plain', { capabilities: ['ask'] }))
        yield* run(inTasksTeam('secret', { capabilities: ['ask'], secrets: [`${id}_UNSET_TOKEN`] }))
        yield* run(
          inTasksTeam('retired', {
            capabilities: ['ask'],
            input: { type: 'object', properties: { releaseWhen: { type: 'string' } } }
          })
        )
        yield* run(inTasksTeam('dropped', { capabilities: ['ask', 'file_issues'] }))

        const parent = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(parent.id)))

        const listedFor = (request: { readonly taskId?: string }) =>
          run(withStore(store => store.callableLoops(lease, request))).pipe(
            Effect.map(listed => listed.map(found => found.id).filter(found => found.startsWith(loop(''))))
          )

        expect(yield* listedFor({})).toEqual([])
        expect(yield* listedFor({ taskId })).toEqual([loop('plain'), loop('retired')])
        expect(yield* failure(withStore(store => store.callableLoops(lease, { taskId: `${id}-no-such-task` })))).toBe(
          'task_not_found'
        )
      })
  )

  it.live(
    'answers for a Task of another Workspace, or of a private Team its person is not in, as for one that is not there',
    () =>
      Effect.gen(function* () {
        const otherWorkspaceId = `${id}-callable-workspace`
        const elsewhereTeamId = `${id}-callable-elsewhere`
        const privateTeamId = `${id}-callable-private`
        const privateLoop = `${id}-callable-private-loop`
        const elsewhere = `${id}-task-elsewhere`
        const secret = `${id}-task-secret`
        const userId = `${id}-callable-member`
        const now = toDate(wallClockMillis())

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* db
                .insert(organizations)
                .values({ id: otherWorkspaceId, name: otherWorkspaceId, slug: otherWorkspaceId, createdAt: now })
              yield* seedTeam(db, { workspaceId: otherWorkspaceId, teamId: elsewhereTeamId, key: 'ELS' })
              yield* seedTask(db, {
                id: elsewhere,
                workspaceId: otherWorkspaceId,
                teamId: elsewhereTeamId,
                key: 'ELS',
                number: 1
              })
              yield* seedTeam(db, { workspaceId, teamId: privateTeamId, key: 'PRV' })
              yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
              yield* seedTask(db, { id: secret, workspaceId, teamId: privateTeamId, key: 'PRV', number: 1 })
              yield* db.insert(users).values({ id: userId, name: 'Member', email: `${userId}@example.com` })
            })
          )
        )
        yield* run(
          deployedLoop({
            workspaceId,
            teamId: privateTeamId,
            digest: digestSha256(privateLoop, 'hex'),
            loopSlug: privateLoop,
            manifest: { id: privateLoop, capabilities: ['ask'], checkout: 'none' },
            bundle: privateLoop
          })
        )

        const parent = yield* run(
          withStore(store =>
            store.admit({
              workspaceId,
              teamId,
              loop: loopSlug,
              input: { name: 'Ada' },
              actor: { actorType: 'human', actorId: userId },
              requestedByUserId: userId
            })
          )
        )

        const lease = leaseOf(yield* run(claimRun(parent.id)))
        const list = (taskId: string) => withStore(store => store.callableLoops(lease, { taskId }))

        const callOn = (taskId: string) =>
          withStore(store =>
            store.admitChild(lease, {
              step: 'private',
              loop: privateLoop,
              input: { taskId },
              deferredName: 'call/private',
              byId: true
            })
          )

        for (const taskId of [elsewhere, secret]) {
          expect(yield* failure(list(taskId))).toBe('task_not_found')
          expect(yield* failure(callOn(taskId))).toBe('task_not_found')
        }

        yield* run(
          withDb(db =>
            db
              .insert(teamMembers)
              .values({ id: `${userId}-private`, teamId: privateTeamId, userId, createdAt: toDate(wallClockMillis()) })
          )
        )

        expect((yield* run(list(secret))).map(loop => loop.id)).toContain(privateLoop)
        expect(yield* run(callOn(secret))).toEqual({ runId: expect.any(String), parentRunId: expect.any(String) })
      })
  )

  it.live("reads the Tasks of its own private Team for a person not in it, and no other private Team's", () =>
    Effect.gen(function* () {
      const ownTeamId = `${id}-own-private`
      const otherTeamId = `${id}-other-private`
      const router = `${id}-own-private-router`
      const own = `${id}-task-own-private`
      const sibling = `${id}-task-sibling-private`
      const other = `${id}-task-other-private`

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            for (const [privateTeamId, key] of [
              [ownTeamId, 'OWN'],
              [otherTeamId, 'OTH']
            ] as const) {
              yield* seedTeam(db, { workspaceId, teamId: privateTeamId, key })
              yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
            }

            yield* seedTask(db, { id: own, workspaceId, teamId: ownTeamId, key: 'OWN', number: 1 })
            yield* seedTask(db, { id: sibling, workspaceId, teamId: ownTeamId, key: 'OWN', number: 2 })
            yield* seedTask(db, { id: other, workspaceId, teamId: otherTeamId, key: 'OTH', number: 1 })
          })
        )
      )
      yield* run(
        deployedLoop({
          workspaceId,
          teamId: ownTeamId,
          digest: digestSha256(router, 'hex'),
          loopSlug: router,
          manifest: { id: router, capabilities: ['call', 'ask'], checkout: 'none' },
          bundle: router
        })
      )

      const parent = yield* run(
        withStore(store =>
          store.admit({
            workspaceId,
            teamId: ownTeamId,
            loop: router,
            input: {},
            actor: { actorType: 'human', actorId: 'outsider' },
            requestedByUserId: 'outsider',
            taskId: own
          })
        )
      )

      const claimed = yield* run(
        withStore(store =>
          store.claimOrchestration({
            workspaceId,
            teamIds: [ownTeamId],
            runnerId,
            runnerReplicaId: replicaA,
            capacitySlot: 'slot-1',
            idempotencyKey: createId(),
            leaseDurationSeconds: 60
          })
        )
      )

      if (claimed === undefined) return yield* new TestFailure({ message: `no Work Unit for ${parent.id}` })

      expect(claimed.runId).toBe(parent.id)

      const lease = leaseOf(claimed)
      const list = (taskId: string) => withStore(store => store.callableLoops(lease, { taskId }))

      const callOn = (taskId: string) =>
        withStore(store =>
          store.admitChild(lease, {
            step: taskId,
            loop: router,
            input: { taskId },
            deferredName: `call/${taskId}`,
            byId: true
          })
        )

      for (const taskId of [own, sibling]) {
        expect((yield* run(list(taskId))).map(loop => loop.id)).toContain(router)

        const child = yield* run(callOn(taskId))

        expect(
          yield* run(withDb(db => db.select({ taskId: runs.taskId }).from(runs).where(eq(runs.id, child.runId))))
        ).toEqual([{ taskId }])
      }

      expect(yield* failure(list(other))).toBe('task_not_found')
      expect(yield* failure(callOn(other))).toBe('task_not_found')
    })
  )

  /** Claims this Run's orchestration, or fails when this Runner is not offered it. */
  const claimOnly = (runId: string, loopDigest: string, owner?: string, sandboxBackends?: readonly string[]) =>
    Effect.gen(function* () {
      const store = yield* ProgramRunStore

      for (let tries = 0; tries < 20; tries++) {
        const claimed = yield* store.claimOrchestration({
          workspaceId,
          teamIds: [teamId],
          runnerId,
          runnerReplicaId: replicaA,
          capacitySlot: 'slot-1',
          idempotencyKey: createId(),
          leaseDurationSeconds: 60,
          ...(owner === undefined ? undefined : { personalOwnerUserId: owner }),
          ...(sandboxBackends === undefined ? undefined : { sandboxBackends })
        })

        if (claimed === undefined) break

        if (claimed.runId === runId) return claimed
        yield* store.suspend(leaseOf(claimed))
      }

      return yield* new TestFailure({ message: `no Work Unit for ${runId}` })
    })

  it.live('locks a Run without holding off a row that references it', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const locked = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      const holder = yield* Effect.forkChild(
        run(
          withDb(db =>
            db.transaction(tx =>
              offerResume(tx, admitted.id, toDate(wallClockMillis())).pipe(
                Effect.andThen(Deferred.succeed(locked, undefined)),
                Effect.andThen(Deferred.await(release))
              )
            )
          )
        )
      )

      yield* Deferred.await(locked)

      // The insert's foreign key check shares the Run's key, which a lock that leaves the key alone does not hold off.
      const inserted = yield* run(
        withDb(db =>
          db.transaction(tx =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local lock_timeout = '1s'`)

              return yield* tx
                .insert(runJournalActivities)
                .values({ runId: admitted.id, name: 'probe', attempt: 1, exitJson: journalSuccess(null) })
                .returning({ name: runJournalActivities.name })
            })
          )
        )
      ).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))

      yield* Fiber.join(holder)

      expect(inserted).toEqual([{ name: 'probe' }])
    })
  )

  it.live('stores an artifact once per Step and finds it by full text within its Team', () =>
    Effect.gen(function* () {
      const earlier = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(earlier.id)))
      const word = `zeppelin${createId().replace(/[^a-z]/g, '')}`

      const store = (title: string) =>
        withStore(programs =>
          programs.storeArtifact(lease, {
            step: 'plan',
            kind: 'plan',
            title,
            text: `Route the ${word} through the hangar before noon.`
          })
        )

      const stored = yield* run(store('Hangar plan'))

      expect(yield* run(store('Changed title'))).toEqual(stored)

      const search = (teamIds: readonly string[], excludeLineageOf?: string) =>
        withStore(programs =>
          programs.searchArtifacts({
            workspaceId,
            teamIds,
            query: `How should the ${word} reach the hangar?`,
            ...(excludeLineageOf === undefined ? undefined : { excludeLineageOf })
          })
        )

      expect(yield* run(search([teamId]))).toEqual([
        expect.objectContaining({ id: stored.artifactId, runId: earlier.id, title: 'Hangar plan' })
      ])
      expect(yield* run(search([otherTeamId]))).toEqual([])
      expect(yield* run(search([teamId], earlier.id))).toEqual([])
      expect(yield* run(withStore(programs => programs.lineageArtifacts(earlier.id)))).toEqual([
        expect.objectContaining({ id: stored.artifactId })
      ])

      // A later, weaker match: ranked below the plan.
      const later = yield* run(
        withStore(programs =>
          programs.storeArtifact(lease, {
            step: 'review',
            kind: 'review',
            title: 'Review',
            text: `The ${word} landed.`
          })
        )
      )

      // A read of other Runs' Transcripts is never a search result, however well it matches.
      yield* run(
        withStore(programs =>
          programs.storeArtifact(lease, {
            step: 'read',
            kind: 'transcripts',
            title: `Transcripts of the ${word}`,
            text: `The ${word} through the hangar failed.`
          })
        )
      )

      expect((yield* run(search([teamId]))).map(artifact => artifact.id)).toEqual([stored.artifactId, later.artifactId])
    })
  )
  it.live("gives a Run the artifacts the Task's earlier Runs kept, whatever its prompt says", () =>
    Effect.gen(function* () {
      const taskId = `${id}-researched-task`

      yield* run(withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 971 })))

      const admitOnTask = withStore(store =>
        store.admit({
          workspaceId,
          teamId,
          loop: loopSlug,
          input: { name: 'Ada' },
          actor: { actorType: 'human', actorId: 'user-1' },
          requestedByUserId: 'user-1',
          taskId
        })
      )

      // Three earlier Runs, each keeping a report and a plan: the newest of each kind is what a re-run gets.
      const kept: { readonly runId: string; readonly report: string; readonly plan: string }[] = []

      for (const round of [1, 2, 3]) {
        const earlier = yield* run(admitOnTask)
        const lease = leaseOf(yield* run(claimRun(earlier.id)))

        const keep = (step: string, kind: string) =>
          run(
            withStore(store =>
              store.storeArtifact(lease, { step, kind, title: `${kind} ${round}`, text: `Round ${round}.` })
            )
          )

        const report = yield* keep('research', 'report')
        const plan = yield* keep('plan', 'plan')

        kept.push({ runId: earlier.id, report: report.artifactId, plan: plan.artifactId })
        yield* run(withStore(store => store.finish(lease, { status: 'completed', output: {} })))
      }

      const next = yield* run(admitOnTask)

      const onTask = (runId: string) =>
        withStore(store => store.taskArtifacts({ workspaceId, taskId, excludeLineageOf: runId }))

      expect((yield* run(onTask(next.id))).map(artifact => artifact.id)).toEqual([kept[2]?.plan, kept[2]?.report])
      expect((yield* run(onTask(kept[2]?.runId ?? ''))).map(artifact => artifact.id)).toEqual([
        kept[1]?.plan,
        kept[1]?.report
      ])
    })
  )
  it.live("records a note once per Step in the thread of the Run's Task, written by the Run", () =>
    Effect.gen(function* () {
      const taskId = `${id}-noted-task`

      yield* run(withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 700 })))

      const admitted = yield* run(
        withStore(store =>
          store.admit({
            workspaceId,
            teamId,
            loop: loopSlug,
            input: { name: 'Ada' },
            actor: { actorType: 'human', actorId: 'user-1' },
            requestedByUserId: 'user-1',
            taskId
          })
        )
      )

      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const note = withStore(store => store.recordNote(lease, { step: 'summary', text: 'It does.', artifactId: 'a-1' }))

      yield* run(note)
      yield* run(note)

      const entries = yield* run(
        withDb(db => db.select().from(taskThreadEntries).where(eq(taskThreadEntries.taskId, taskId)))
      )

      expect(entries).toEqual([
        expect.objectContaining({
          kind: 'note',
          content: 'It does.',
          metadataJson: { runId: admitted.id, step: 'summary', artifactId: 'a-1' },
          actorType: 'agent',
          actorId: `run:${admitted.id}`
        })
      ])

      const announced = yield* run(
        withDb(db =>
          db
            .select({ keys: liveEvents.invalidationKeys, data: liveEvents.dataJson })
            .from(liveEvents)
            .where(and(eq(liveEvents.taskId, taskId), eq(liveEvents.type, 'dev.kitman.task.thread_entry.created.v1')))
        )
      )

      expect(announced).toEqual([
        {
          keys: [`task:${taskId}`, `task:${taskId}:timeline`],
          data: expect.objectContaining({ kind: 'task_detail', operation: 'created', detailId: entries[0]?.id })
        }
      ])
    })
  )

  it.live("records a blocker in the thread of the Run's Task when the note is one", () =>
    Effect.gen(function* () {
      const taskId = `${id}-blocked-task`

      yield* run(
        withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 9711 }))
      )

      const admitted = yield* run(
        withStore(store =>
          store.admit({
            workspaceId,
            teamId,
            loop: loopSlug,
            input: { name: 'Ada' },
            actor: { actorType: 'human', actorId: 'user-1' },
            requestedByUserId: 'user-1',
            taskId
          })
        )
      )

      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      yield* run(
        withStore(store =>
          store.recordNote(lease, { step: 'blocked', text: '- The key ignores the locale', kind: 'blocker' })
        )
      )

      const entries = yield* run(
        withDb(db =>
          db
            .select({ kind: taskThreadEntries.kind, content: taskThreadEntries.content })
            .from(taskThreadEntries)
            .where(eq(taskThreadEntries.taskId, taskId))
        )
      )

      expect(entries).toEqual([{ kind: 'blocker', content: '- The key ignores the locale' }])
    })
  )

  it.live('refuses a note for a Run without a Task, failing its Step', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      expect(
        yield* failure(withStore(store => store.recordNote(lease, { step: 'summary', text: 'Nobody reads this.' })))
      ).toBe('step_refused')
    })
  )

  const actor = { actorType: 'human' as const, actorId: 'user-1' }

  const start = (
    words: string | undefined,
    context: { readonly remoteUrl?: string; readonly teamId?: string },
    teamId?: string
  ) =>
    withOperations(operations =>
      operations.start({
        workspaceId,
        loop: greeterSlug,
        ...(words === undefined ? undefined : { words }),
        ...(teamId === undefined ? undefined : { teamId }),
        context,
        actor,
        requestedByUserId: 'user-1',
        authorize: () => Effect.void
      })
    )

  it.live('starts a Run from words in a bound repository, with a Task keyed by Kitman, and names what is missing', () =>
    Effect.gen(function* () {
      const started = yield* run(start('Ada', { remoteUrl: `git@gitlab.com:${repositoryOwner}/platform.git` }))

      expect(started).toMatchObject({
        run: { teamId, status: 'running', taskId: started.task?.id },
        task: { taskKey: expect.stringMatching(/^GRT-\d+$/) },
        inferred: { repoBindingId: `${id}-repo`, trackerKeys: [] }
      })

      const [task] = yield* run(
        withDb(db =>
          db
            .select()
            .from(tasks)
            .where(eq(tasks.id, started.task?.id ?? ''))
        )
      )

      expect(task).toMatchObject({
        title: 'Ada',
        description: 'Ada',
        teamId: `${id}-team`,
        creatorActorId: 'user-1',
        originJson: { kind: 'launch', runId: started.run.id }
      })
      expect(
        (yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, started.run.id)))))[0]?.inputJson
      ).toEqual({ name: 'Ada' })
      expect(yield* run(Effect.flip(start(undefined, { teamId })))).toMatchObject({
        code: 'launch_input_missing',
        message: expect.stringContaining('name')
      })
    })
  )

  it.live(
    "reverts a merged ChangeRequest from the branch it merged into, for no Task, and moves that one's Tasks back",
    () =>
      Effect.gen(function* () {
        const remoteUrl = `git@gitlab.com:${repositoryOwner}/platform.git`
        const taskId = `${id}-reverted-task`
        const otherTaskId = `${id}-canceled-task`
        const at = (seconds: number) => toDate(wallClockMillis() - 3_600_000 + seconds * 1000)

        const seedChange = (
          number: string,
          change: {
            readonly status: 'open' | 'merged'
            readonly mergedAt?: Date
            readonly createdBy?: string
          }
        ) =>
          withDb(db =>
            Effect.gen(function* () {
              const now = toDate(wallClockMillis())
              const changeRequestId = `${id}-revert-${number}`

              yield* db.insert(changeRequests).values({
                id: changeRequestId,
                workspaceId,
                teamId,
                repoBindingId: `${id}-repo`,
                provider: 'gitlab',
                host: 'gitlab.com',
                owner: repositoryOwner,
                repositoryName: 'platform',
                providerRepositoryId: '42',
                url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/${number}`,
                externalId: number,
                title: `GRT-9901 Change ${number}`,
                sourceBranch: `change-${number}`,
                targetBranch: 'release/1',
                status: change.status,
                ...(change.status === 'merged'
                  ? { mergeRevision: number.repeat(10).slice(0, 40), mergedAt: change.mergedAt ?? now }
                  : undefined),
                lastObservedAt: now,
                createdByActorType: change.createdBy === undefined ? 'human' : 'agent',
                createdByActorId: change.createdBy ?? 'user-1',
                createdAt: now,
                updatedAt: now
              })

              return changeRequestId
            })
          )

        const original = yield* run(seedChange('9901', { status: 'merged', mergedAt: at(1) }))
        const open = yield* run(seedChange('9902', { status: 'open' }))
        const later = yield* run(seedChange('9904', { status: 'merged', mergedAt: at(2) }))

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* seedTask(db, {
                id: taskId,
                workspaceId,
                teamId,
                key: 'GRT',
                number: 9901,
                title: 'Passkeys',
                state: 'Done'
              })
              yield* seedTask(db, { id: otherTaskId, workspaceId, teamId, key: 'GRT', number: 9905, state: 'Canceled' })
              const now = toDate(wallClockMillis())

              for (const linkedTask of [taskId, otherTaskId])
                yield* db.insert(changeRequestTasks).values({
                  changeRequestId: original,
                  taskId: linkedTask,
                  workspaceId,
                  linkedByActorType: 'human',
                  linkedByActorId: 'user-1',
                  createdAt: now,
                  updatedAt: now
                })

              yield* db.insert(releases).values({
                id: `${id}-revert-release`,
                workspaceId,
                teamId,
                repoBindingId: `${id}-repo`,
                tag: 'v1.4.0',
                version: '1.4.0',
                prerelease: false,
                revision: 'f'.repeat(40),
                source: 'forge',
                state: 'read',
                publishedAt: at(3)
              })
              yield* db
                .insert(releaseCommits)
                .values({ releaseId: `${id}-revert-release`, revision: '9901'.repeat(10) })
              yield* db.insert(taskReleases).values({
                id: `${id}-reverted-task-release`,
                workspaceId,
                taskId,
                releaseId: `${id}-revert-release`,
                releaseTag: 'v1.4.0',
                releasedAt: at(3),
                createdAt: now
              })
            })
          )
        )

        const startRevert = (words: string) =>
          withOperations(operations =>
            operations.start({
              workspaceId,
              loop: reverterSlug,
              words,
              context: { remoteUrl },
              actor,
              requestedByUserId: 'user-1',
              authorize: () => Effect.void
            })
          )

        expect(yield* failure(startRevert('!9902'))).toBe('change_request_not_merged')
        expect(open).toBeDefined()

        const started = yield* run(startRevert('!9901 it broke sign-in'))

        expect(started.task).toBeUndefined()

        const [admitted] = yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, started.run.id))))

        expect(admitted).toMatchObject({
          taskId: null,
          baseBranch: 'release/1',
          inputJson: { changeRequestId: original, reason: 'it broke sign-in' }
        })

        const lease = leaseOf(yield* run(claimRun(started.run.id)))
        const read = yield* run(withStore(store => store.mergedChangeRequest(lease, original)))

        expect(read).toMatchObject({
          id: original,
          reference: '!9901',
          status: 'merged',
          targetBranch: 'release/1',
          tasks: [
            { id: taskId, key: 'GRT-9901', title: 'Passkeys' },
            { id: otherTaskId, key: 'GRT-9905' }
          ],
          releases: [{ tag: 'v1.4.0', version: '1.4.0', prerelease: false }],
          later: [{ id: later, reference: '!9904' }]
        })
        expect(read.reverted).toBeUndefined()

        const record = (revertedBy: string) =>
          withStore(store =>
            store.recordRevert(lease, {
              step: 'record-revert',
              changeRequestId: original,
              revertedBy,
              reason: 'it broke sign-in'
            })
          )

        expect(yield* failure(record(later))).toBe('step_refused')

        const revert = yield* run(seedChange('9903', { status: 'merged', createdBy: `run:${started.run.id}` }))
        const recorded = yield* run(record(revert))

        expect(recorded).toMatchObject({
          revision: '9903'.repeat(10),
          tasks: [
            { id: taskId, key: 'GRT-9901', state: 'In Progress' },
            { id: otherTaskId, key: 'GRT-9905' }
          ]
        })
        expect(recorded.tasks[1]).not.toHaveProperty('state')

        const [task] = yield* run(
          withDb(db => db.select({ category: tasks.stateCategory }).from(tasks).where(eq(tasks.id, taskId)))
        )

        expect(task?.category).toBe('started')

        const [shipped] = yield* run(
          withDb(db => db.select().from(taskReleases).where(eq(taskReleases.taskId, taskId)))
        )

        expect(shipped?.revertedAt).toBeInstanceOf(Date)

        const notes = yield* run(
          withDb(db =>
            db
              .select({ content: taskThreadEntries.content, kind: taskThreadEntries.kind })
              .from(taskThreadEntries)
              .where(inArray(taskThreadEntries.taskId, [taskId, otherTaskId]))
          )
        )

        expect(notes).toEqual([
          {
            kind: 'note',
            content: expect.stringMatching(
              /^Moved back to In Progress: !9903 reverted !9901 GRT-9901 Change 9901, as .+ asked\. Why: it broke sign-in$/
            )
          }
        ])

        const again = yield* run(record(revert))

        expect(again.tasks.map(entry => entry.state)).toEqual(['In Progress', undefined])
        expect((yield* run(withStore(store => store.mergedChangeRequest(lease, original)))).reverted).toEqual({
          at: recorded.revertedAt,
          revision: '9903'.repeat(10)
        })
      })
  )

  it.live('records a revert a person merges after its Run ended, and its merge revision once the forge gives it', () =>
    Effect.gen(function* () {
      const remoteUrl = `git@gitlab.com:${repositoryOwner}/platform.git`
      const taskId = `${id}-reverted-later-task`

      const seedChange = (
        number: string,
        change: { readonly status: 'open' | 'merged'; readonly team?: string; readonly createdBy?: string }
      ) =>
        withDb(db =>
          Effect.gen(function* () {
            const now = toDate(wallClockMillis())
            const changeRequestId = `${id}-revert-${number}`

            yield* db.insert(changeRequests).values({
              id: changeRequestId,
              workspaceId,
              teamId: change.team ?? teamId,
              repoBindingId: `${id}-repo`,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: repositoryOwner,
              repositoryName: 'platform',
              providerRepositoryId: '42',
              url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/${number}`,
              externalId: number,
              title: `Change ${number}`,
              sourceBranch: `change-${number}`,
              targetBranch: 'release/1',
              status: change.status,
              ...(change.status === 'merged'
                ? { mergeRevision: number.repeat(10).slice(0, 40), mergedAt: now }
                : undefined),
              lastObservedAt: now,
              createdByActorType: change.createdBy === undefined ? 'human' : 'agent',
              createdByActorId: change.createdBy ?? 'user-1',
              createdAt: now,
              updatedAt: now
            })

            return changeRequestId
          })
        )

      const startRevert = (words: string) =>
        withOperations(operations =>
          operations.start({
            workspaceId,
            loop: reverterSlug,
            words,
            context: { remoteUrl },
            actor,
            requestedByUserId: 'user-1',
            authorize: () => Effect.void
          })
        )

      yield* run(seedChange('9921', { status: 'merged', team: otherTeamId }))
      expect(yield* failure(startRevert('!9921'))).toBe('change_request_not_found')

      const original = yield* run(seedChange('9911', { status: 'merged' }))

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* seedTask(db, { id: taskId, workspaceId, teamId, key: 'GRT', number: 9911, state: 'Done' })
            const now = toDate(wallClockMillis())

            yield* db.insert(changeRequestTasks).values({
              changeRequestId: original,
              taskId,
              workspaceId,
              linkedByActorType: 'human',
              linkedByActorId: 'user-1',
              createdAt: now,
              updatedAt: now
            })
          })
        )
      )

      const started = yield* run(startRevert('!9911 totals are wrong'))
      const revert = yield* run(seedChange('9913', { status: 'open', createdBy: `run:${started.run.id}` }))

      const merge = (revision?: string) =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              recordMergeIn(tx, {
                workspaceId,
                changeRequestId: revert,
                observationId: `forge:${revert}:${revision ?? 'merged'}`,
                ...(revision === undefined ? undefined : { revision })
              })
            )
          )
        )

      const originalRow = () =>
        run(
          withDb(db =>
            db
              .select({ revertedAt: changeRequests.revertedAt, revision: changeRequests.revertedByRevision })
              .from(changeRequests)
              .where(eq(changeRequests.id, original))
          )
        )

      // Merged by a person with no revision yet, as a hook can report it.
      yield* merge()

      const [recorded] = yield* originalRow()

      expect(recorded?.revertedAt).not.toBeNull()
      expect(recorded?.revision).toBeNull()

      const [task] = yield* run(
        withDb(db => db.select({ category: tasks.stateCategory }).from(tasks).where(eq(tasks.id, taskId)))
      )

      expect(task?.category).toBe('started')

      const notes = yield* run(
        withDb(db =>
          db
            .select({ content: taskThreadEntries.content })
            .from(taskThreadEntries)
            .where(eq(taskThreadEntries.taskId, taskId))
        )
      )

      expect(notes).toEqual([
        {
          content: expect.stringMatching(
            /^Moved back to In Progress: !9913 reverted !9911 Change 9911, as .+ asked\. Why: totals are wrong$/
          )
        }
      ])

      yield* merge('9913'.repeat(10))

      const [filled] = yield* originalRow()

      expect(filled).toEqual({ revertedAt: recorded?.revertedAt, revision: '9913'.repeat(10) })
    })
  )

  it.live('puts a Task made from words in the Team the launch names, then in the Team its launcher last used', () =>
    Effect.gen(function* () {
      const teamOf = (taskId: string | undefined) =>
        run(
          withDb(db =>
            db
              .select({ teamId: tasks.teamId })
              .from(tasks)
              .where(eq(tasks.id, taskId ?? ''))
          )
        )

      const named = yield* run(start('Bea', {}, `${id}-second-team`))
      const after = yield* run(start('Cy', {}))

      expect(named.task?.taskKey).toMatch(/^SEC-\d+$/)
      expect(yield* teamOf(after.task?.id)).toEqual([{ teamId: `${id}-second-team` }])
      expect(yield* failure(start('Dee', {}, `${id}-no-team`))).toBe('team_not_found')
    })
  )

  it.live('resolves an old key in the launch words or the branch name to the Task it was migrated to', () =>
    Effect.gen(function* () {
      const issueTaskId = `${id}-eng-142`

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* seedTask(db, {
              id: issueTaskId,
              workspaceId,
              teamId: `${id}-team`,
              key: 'GRT',
              number: 500,
              title: 'Fix login'
            })
            yield* db.insert(taskKeys).values({ workspaceId, key: 'ENG-142', taskId: issueTaskId, current: false })
          })
        )
      )

      const fromWords = yield* run(start('Ada, for ENG-142', { teamId }))

      const fromBranch = yield* run(
        withOperations(operations =>
          operations.start({
            workspaceId,
            loop: greeterSlug,
            words: 'Ada',
            context: { teamId, branch: 'eng-142-login' },
            actor,
            requestedByUserId: 'user-1',
            authorize: () => Effect.void
          })
        )
      )

      expect(fromWords.run.taskId).toBe(issueTaskId)
      expect(fromBranch).toMatchObject({ run: { taskId: issueTaskId }, inferred: { trackerKeys: ['ENG-142'] } })
    })
  )

  const startLoop = (
    loop: string,
    words: string,
    context: { readonly remoteUrl?: string; readonly teamId?: string } = {}
  ) =>
    withOperations(operations =>
      operations.start({
        workspaceId,
        loop,
        words,
        context,
        actor,
        requestedByUserId: 'user-1',
        authorize: () => Effect.void
      })
    )

  /** Starts a Run from Input alone, which makes no Task, so the Run is in no Team. */
  const startWithInput = (loop: string, input: JsonObject) =>
    withOperations(operations =>
      operations.start({
        workspaceId,
        loop,
        input,
        context: {},
        actor,
        requestedByUserId: 'user-1',
        authorize: () => Effect.void
      })
    )

  /** Claims this Run's orchestration as a Runner reaching `scope` would, or nothing when it cannot. */
  const claimAs = (
    runId: string,
    scope: {
      readonly teamIds?: readonly string[]
      readonly everyTeam?: boolean
      readonly wholeWorkspace?: boolean
      readonly owner?: string
    }
  ) =>
    withStore(store =>
      Effect.gen(function* () {
        // A short wait for an empty claim: some callers expect none.
        for (let skipped = 0, waited = 0; skipped < othersSkipped && waited < 20;) {
          const claimed = yield* store.claimOrchestration({
            workspaceId,
            teamIds: scope.teamIds ?? [],
            ...(scope.everyTeam === undefined ? undefined : { everyTeam: scope.everyTeam }),
            ...(scope.wholeWorkspace === undefined ? undefined : { wholeWorkspace: scope.wholeWorkspace }),
            ...(scope.owner === undefined ? undefined : { personalOwnerUserId: scope.owner }),
            runnerId,
            runnerReplicaId: replicaA,
            capacitySlot: 'slot-1',
            idempotencyKey: createId(),
            leaseDurationSeconds: 60
          })

          // Another test file's lease sweep may hold the Work Unit for a moment, and a claim skips locked rows.
          if (claimed === undefined) {
            waited++
            yield* Effect.sleep('50 millis')
            continue
          }

          if (claimed.runId === runId) return claimed
          skipped++
          yield* store.suspend(leaseOf(claimed))
        }

        return undefined
      })
    )

  const questionTeam = (questionId: string) =>
    withDb(db => db.select({ teamId: questions.teamId }).from(questions).where(eq(questions.id, questionId))).pipe(
      Effect.map(([row]) => row)
    )

  it.live(
    'starts a Workspace Loop with no Task in no Team, and a Workspace-wide Runner runs it to completion, published to the Workspace',
    () =>
      Effect.gen(function* () {
        const started = yield* run(startWithInput(workspaceLoopSlug, { name: 'Ada' }))

        expect(started.run).toMatchObject({
          loopLayer: 'workspace',
          loopDigest: workspaceLoopDigest,
          loopVersion: '1.2.0'
        })
        expect(started.run).not.toHaveProperty('teamId')
        expect(started.task).toBeUndefined()

        const claimed = yield* run(claimAs(started.run.id, { wholeWorkspace: true }))

        if (claimed === undefined) return yield* Effect.die('the Workspace-wide Runner did not claim the Run')

        expect(claimed).not.toHaveProperty('teamId')

        const lease = leaseOf(claimed)

        const question = yield* run(
          withStore(store => store.putQuestion(lease, { step: 'tone', prompt: 'Tone?', deferredName: 'ask/tone' }))
        )

        expect(yield* run(questionTeam(question.id))).toEqual({ teamId: null })

        yield* run(withStore(store => store.finish(lease, { status: 'completed', output: { greeting: 'hi' } })))

        expect(yield* run(withOperations(operations => operations.show(started.run.id)))).toMatchObject({
          run: { status: 'completed' }
        })

        const published = yield* run(
          withDb(db =>
            db
              .select({ teamId: liveEvents.teamId })
              .from(liveEvents)
              .where(
                and(eq(liveEvents.workspaceId, workspaceId), sql`${liveEvents.dataJson}->>'runId' = ${started.run.id}`)
              )
          )
        )

        expect(published.length).toBeGreaterThan(0)
        expect(new Set(published.map(event => event.teamId))).toEqual(new Set([null]))
      })
  )

  it.live('reports the repository missing for a Loop that works on one, and refuses to start it', () =>
    Effect.gen(function* () {
      const previewed = yield* run(
        withOperations(operations =>
          operations.preview({
            workspaceId,
            loop: loopSlug,
            words: 'Fix it',
            context: {},
            authorize: () => Effect.void
          })
        )
      )

      expect(previewed.missing).toEqual(['repository'])
      expect(previewed).not.toHaveProperty('teamId')
      expect(yield* run(Effect.flip(startLoop(loopSlug, 'Fix it')))).toMatchObject({
        code: 'launch_input_missing',
        message: expect.stringContaining('repository')
      })
    })
  )

  it.live("counts a field as given by its Task's Team's Input Default, not by the Team the start is made in", () =>
    Effect.gen(function* () {
      const taskId = `${id}-second-team-task`
      const secondTeam = `${id}-second-team`

      yield* run(withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: secondTeam, key: 'SEC', number: 392 })))

      const greeterDefault = (team: string, values: JsonObject) =>
        withDb(db =>
          updateInputDefault(
            db,
            { workspaceId, teamId: team },
            { loop: greeterSlug, values, clear: true, userId: 'user-1' }
          )
        )

      const missing = withOperations(operations =>
        operations.preview({
          workspaceId,
          loop: greeterSlug,
          task: taskId,
          context: { teamId },
          authorize: () => Effect.void
        })
      ).pipe(Effect.map(previewed => previewed.missing))

      yield* run(greeterDefault(teamId, { name: 'Greeters' }))
      const ofContextTeam = yield* run(missing)

      yield* run(greeterDefault(teamId, {}))
      yield* run(greeterDefault(secondTeam, { name: 'Second' }))
      const ofTaskTeam = yield* run(missing)

      yield* run(greeterDefault(secondTeam, {}))

      expect(ofContextTeam).toContain('name')
      expect(ofTaskTeam).not.toContain('name')
    })
  )

  /** Puts an online Workspace-wide agent Runner of `harnesses` up for the test, reporting whether it reached the repository. */
  const withAgentRunner = <A, E, R>(
    name: string,
    repoBinding: { readonly authenticated: boolean } | undefined,
    use: Effect.Effect<A, E, R>,
    harnesses: readonly string[] = ['pi']
  ) => {
    const agentRunnerId = `${id}-agent-runner-${name}`
    const now = toDate(wallClockMillis())

    const seed = withDb(db =>
      Effect.gen(function* () {
        yield* db.insert(agents).values({
          id: `${agentRunnerId}-identity`,
          name: agentRunnerId,
          hostId: `${id}-host`,
          mode: 'autonomous',
          publicKey: '{}',
          metadata: encodeJsonStringSync({ workspaceId, runnerId: agentRunnerId }),
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(runners).values({
          id: agentRunnerId,
          workspaceId,
          agentIdentityId: `${agentRunnerId}-identity`,
          scopeKind: 'workspace',
          teamAccessMode: 'all',
          name: agentRunnerId,
          status: 'active',
          capabilitiesJson: {
            harnesses: [...harnesses],
            configWriters: [],
            sandboxBackends: [],
            deliveryTools: [],
            bun: { available: true },
            secretProviderTypes: [],
            resourceLimits: {},
            profile: true,
            ...(repoBinding === undefined
              ? undefined
              : {
                  repoBindings: [
                    {
                      repoBindingId: `${id}-repo`,
                      provider: 'gitlab',
                      host: 'gitlab.com',
                      accessModes: ['managed_clone'],
                      credentialProviderTypes: [],
                      authenticated: repoBinding.authenticated
                    }
                  ]
                })
          },
          lastHeartbeatAt: now,
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(runnerReplicas).values({
          id: `${agentRunnerId}-replica`,
          workspaceId,
          runnerId: agentRunnerId,
          name: 'replica',
          status: 'active',
          healthStatus: 'healthy',
          drainState: 'accepting',
          capacityJson: {},
          lastHeartbeatAt: now,
          createdAt: now,
          updatedAt: now
        })
      })
    )

    const remove = withDb(db =>
      Effect.gen(function* () {
        yield* db.delete(runnerReplicas).where(eq(runnerReplicas.runnerId, agentRunnerId))
        yield* db.delete(runners).where(eq(runners.id, agentRunnerId))
        yield* db.delete(agents).where(eq(agents.id, `${agentRunnerId}-identity`))
      })
    )

    return Effect.ensuring(
      Effect.flatMap(run(seed), () => use),
      Effect.orDie(run(remove))
    )
  }

  const previewIn = (repoBindingId: string, loop = loopSlug) =>
    withOperations(operations =>
      operations.preview({
        workspaceId,
        loop,
        words: 'Fix it',
        context: { repoBindingId },
        requestedByUserId: 'user-1',
        authorize: () => Effect.void
      })
    )

  it.live('names the repository unreachable when every eligible Runner reports it did not reach it', () =>
    withAgentRunner(
      'unauthenticated',
      { authenticated: false },
      Effect.gen(function* () {
        const previewed = yield* run(previewIn(`${id}-repo`))

        expect(previewed.missing).toEqual([])
        expect(previewed.unreachable).toEqual({
          repoBindingId: `${id}-repo`,
          message: expect.stringContaining(`${repositoryOwner}/platform`)
        })

        const refused = yield* run(
          Effect.flip(
            withOperations(operations =>
              operations.start({
                workspaceId,
                loop: loopSlug,
                words: 'Fix it',
                context: { repoBindingId: `${id}-repo` },
                actor,
                requestedByUserId: 'user-1',
                authorize: () => Effect.void
              })
            )
          )
        )

        expect(refused).toMatchObject({
          code: 'repo_binding_unreachable',
          message: expect.stringContaining(`${repositoryOwner}/platform`)
        })
      })
    )
  )

  it.live('leaves the repository reachable while an eligible Runner reports it reached it', () =>
    withAgentRunner(
      'unauthenticated-beside',
      { authenticated: false },
      withAgentRunner(
        'authenticated',
        { authenticated: true },
        Effect.gen(function* () {
          expect(yield* run(previewIn(`${id}-repo`))).not.toHaveProperty('unreachable')
        })
      )
    )
  )

  it.live('leaves the repository reachable while an eligible Runner does not report it at all', () =>
    withAgentRunner(
      'unauthenticated-beside-silent',
      { authenticated: false },
      withAgentRunner(
        'silent',
        undefined,
        Effect.gen(function* () {
          expect(yield* run(previewIn(`${id}-repo`))).not.toHaveProperty('unreachable')
        })
      )
    )
  )

  it.live('names the repository unreachable for a Loop that only reads a checkout', () =>
    withAgentRunner(
      'unauthenticated-reader',
      { authenticated: false },
      Effect.gen(function* () {
        expect((yield* run(previewIn(`${id}-repo`, readerSlug))).unreachable).toMatchObject({
          repoBindingId: `${id}-repo`
        })
      })
    )
  )

  describe('a Loop whose Agent runs on one Harness', () => {
    const claudeReaderSlug = `${id}-claude-reader`

    beforeAll(() =>
      runtime.runPromise(
        deployedLoop({
          workspaceId,
          digest: digestSha256(`${id}:claude-reader`, 'hex'),
          loopSlug: claudeReaderSlug,
          manifest: {
            id: claudeReaderSlug,
            capabilities: ['agent_work'],
            checkout: 'read',
            agents: { reader: `${id}-claude-agent` }
          },
          bundle: 'claude-reader',
          agents: { [`${id}-claude-agent`]: { harness: 'claude' } }
        })
      )
    )

    it.live('lists the Loop with the Agent each of its roles uses', () =>
      Effect.gen(function* () {
        expect(yield* run(withDb(db => programLoops(db, { workspaceId, teamId })))).toContainEqual(
          expect.objectContaining({ id: claudeReaderSlug, agents: { reader: `${id}-claude-agent` } })
        )
      })
    )

    it.live('names the repository unreachable though a Runner without that Harness reached it', () =>
      withAgentRunner(
        'pi-reached',
        { authenticated: true },
        withAgentRunner(
          'claude-unreached',
          { authenticated: false },
          Effect.gen(function* () {
            expect((yield* run(previewIn(`${id}-repo`, claudeReaderSlug))).unreachable).toMatchObject({
              repoBindingId: `${id}-repo`
            })
          }),
          ['claude']
        )
      )
    )

    it.live('names no repository unreachable when only a Runner without that Harness did not reach it', () =>
      withAgentRunner(
        'pi-unreached',
        { authenticated: false },
        Effect.gen(function* () {
          expect(yield* run(previewIn(`${id}-repo`, claudeReaderSlug))).not.toHaveProperty('unreachable')
        })
      )
    )
  })

  it.live('names no repository unreachable while no eligible Runner is online, as the Run queues for one', () =>
    Effect.gen(function* () {
      expect(yield* run(previewIn(`${id}-repo`))).not.toHaveProperty('unreachable')
    })
  )

  it.live(
    'misses no repository for a checkout-free Loop whose Child Runs need one, and starts it in the Team it names',
    () =>
      Effect.gen(function* () {
        const previewed = yield* run(
          withOperations(operations =>
            operations.preview({ workspaceId, loop: retrospectiveSlug, context: {}, authorize: () => Effect.void })
          )
        )

        expect(previewed.missing).toEqual([])

        // The repository is the other Team's, but the Run named its own Team.
        const started = yield* run(
          withOperations(operations =>
            operations.start({
              workspaceId,
              loop: retrospectiveSlug,
              teamId: otherTeamId,
              input: {},
              context: { repoBindingId: `${id}-repo` },
              actor,
              requestedByUserId: 'user-1',
              authorize: () => Effect.void
            })
          )
        )

        expect(started.run.teamId).toBe(otherTeamId)
      })
  )

  it.live('starts a read-checkout Loop with no repository in no Team, and its agent Step checks nothing out', () =>
    Effect.gen(function* () {
      const started = yield* run(startWithInput(readerSlug, {}))

      expect(started.run).not.toHaveProperty('teamId')

      const claimed = yield* run(claimAs(started.run.id, { wholeWorkspace: true }))

      if (claimed === undefined) return yield* Effect.die('the Run was not claimed')
      const lease = leaseOf(claimed)
      yield* run(launchStep(lease, 'summarise'))
      yield* run(withStore(store => store.suspend(lease)))

      const claimWholeWorkspace = run(
        withStore(store =>
          store.claimAgentStep({
            workspaceId,
            pool: 'io',
            teamIds: [],
            wholeWorkspace: true,
            runnerId,
            runnerReplicaId: replicaB,
            capacitySlot: 'slot-1',
            idempotencyKey: createId(),
            harnesses: ['pi'],
            defaultHarness: 'pi',
            sandboxBackends: [],
            leaseDurationSeconds: 60
          })
        )
      )

      // An earlier test's Step whose lease ran out is claimable too, and older.
      let step = yield* claimWholeWorkspace

      for (let skipped = 0; step !== undefined && step.run.id !== started.run.id && skipped < othersSkipped; skipped++)
        step = yield* claimWholeWorkspace

      expect(step).toMatchObject({ run: { id: started.run.id, teamId: null }, attempt: { checkout: 'none' } })
      expect(step?.repoBinding).toBeUndefined()

      if (step !== undefined) yield* run(withStore(store => store.releaseAgentStep(stepLease(step))))
    })
  )

  it.live('puts a Run in the Team of the repository its context names', () =>
    Effect.gen(function* () {
      const started = yield* run(
        startLoop(loopSlug, 'Fix it', { remoteUrl: `git@gitlab.com:${repositoryOwner}/platform.git` })
      )

      expect(started).toMatchObject({ run: { teamId }, inferred: { repoBindingId: `${id}-repo` } })
    })
  )

  it.live('puts a Run for a Task that names a Team in that Team', () =>
    Effect.gen(function* () {
      const taskId = `${id}-in-team`

      yield* run(withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 600 })))

      const started = yield* run(startLoop(greeterSlug, 'Ada, for GRT-600'))

      expect(started.run).toMatchObject({ teamId, taskId })
    })
  )

  it.live('starts a Run for a Project in no Task, though its words name one, and keeps the words as its goal', () =>
    Effect.gen(function* () {
      const named = `${id}-named-by-project-words`

      yield* run(withDb(db => seedTask(db, { id: named, workspaceId, teamId, key: 'GRT', number: 650 })))

      const startForProject = (words: string) =>
        withOperations(operations =>
          operations.start({
            workspaceId,
            loop: greeterSlug,
            teamId,
            words,
            input: { projectId: `${id}-project` },
            context: {},
            actor,
            requestedByUserId: 'user-1',
            authorize: () => Effect.void
          })
        )

      const keyed = yield* run(startForProject('Plan GRT-650 and GRT-651'))
      const unkeyed = yield* run(startForProject('Plan the release'))

      const goalOf = (runId: string) =>
        withDb(db =>
          db
            .select({ intent: runIntents.intentJson })
            .from(runIntents)
            .where(eq(runIntents.runId, runId))
            .orderBy(asc(runIntents.version))
            .limit(1)
        ).pipe(Effect.map(([row]) => row?.intent))

      const madeByLaunch = yield* run(
        withDb(db =>
          db
            .select({ id: tasks.id })
            .from(tasks)
            .where(inArray(sql`${tasks.originJson}->>'runId'`, [keyed.run.id, unkeyed.run.id]))
        )
      )

      expect(keyed).toMatchObject({ inferred: { trackerKeys: ['GRT-650', 'GRT-651'] } })
      expect(keyed.run).not.toHaveProperty('taskId')
      expect(keyed).not.toHaveProperty('task')
      expect(unkeyed.run).not.toHaveProperty('taskId')
      expect(unkeyed).not.toHaveProperty('task')
      expect(madeByLaunch).toEqual([])
      expect(yield* run(goalOf(keyed.run.id))).toMatchObject({ goal: 'Plan GRT-650 and GRT-651' })

      yield* run(withStore(store => store.stop(keyed.run.id)))
      yield* run(withStore(store => store.stop(unkeyed.run.id)))
    })
  )

  /** A launch for the Task; its Type's default Loop when `loop` is left out. */
  const forTask = (loop: string | undefined, task: string, context: { readonly repoBindingId?: string } = {}) => ({
    workspaceId,
    ...(loop === undefined ? undefined : { loop }),
    task,
    context,
    authorize: () => Effect.void
  })

  const startFor = (...args: Parameters<typeof forTask>) =>
    withOperations(operations => operations.start({ ...forTask(...args), actor, requestedByUserId: 'user-1' }))

  const freshStartFor = (...args: Parameters<typeof forTask>) =>
    withOperations(operations =>
      operations.start({ ...forTask(...args), fresh: true, actor, requestedByUserId: 'user-1' })
    )

  const previewFor = (...args: Parameters<typeof forTask>) =>
    withOperations(operations => operations.preview(forTask(...args)))

  const inputOf = (runId: string) =>
    withDb(db => db.select({ input: runs.inputJson }).from(runs).where(eq(runs.id, runId))).pipe(
      Effect.map(([row]) => row?.input)
    )

  const seededIntentOf = (runId: string) =>
    withDb(db =>
      db
        .select({ intent: runIntents.intentJson })
        .from(runIntents)
        .where(eq(runIntents.runId, runId))
        .orderBy(asc(runIntents.version))
        .limit(1)
    ).pipe(Effect.map(([row]) => row?.intent))

  it.live(
    'holds a Run of a Loop that declares its goal to that goal and list, or to its launch words, and to nothing of its Task',
    () =>
      Effect.gen(function* () {
        const declaring = `${id}-declares-goal`
        const task = { title: 'Concurrency forty', acceptanceCriteria: ['A Runner with concurrency 40 runs 40'] }

        yield* run(
          deployedLoop({
            workspaceId,
            digest: digestSha256(`${id}:declares-goal`, 'hex'),
            loopSlug: declaring,
            manifest: {
              id: declaring,
              capabilities: ['ask'],
              checkout: 'none',
              input: taskInput,
              intent: { goal: 'Ship the next release', doneWhen: ['The release is deployed'] }
            },
            bundle: 'declares-goal'
          })
        )
        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* seedTask(db, {
                id: `${id}-declared-quiet`,
                workspaceId,
                teamId,
                key: 'GRT',
                number: 8950,
                ...task
              })
              yield* seedTask(db, {
                id: `${id}-declared-worded`,
                workspaceId,
                teamId,
                key: 'GRT',
                number: 8951,
                ...task
              })
            })
          )
        )

        const quiet = yield* run(startFor(declaring, 'GRT-8950'))

        const worded = yield* run(
          withOperations(operations =>
            operations.start({
              workspaceId,
              loop: declaring,
              words: 'Release what GRT-8951 asks for',
              context: {},
              actor,
              requestedByUserId: 'user-1',
              authorize: () => Effect.void
            })
          )
        )

        expect(worded.run).toMatchObject({ taskId: `${id}-declared-worded` })
        expect(yield* run(seededIntentOf(quiet.run.id))).toMatchObject({
          goal: 'Ship the next release',
          doneWhen: ['The release is deployed']
        })
        expect(yield* run(seededIntentOf(worded.run.id))).toMatchObject({
          goal: 'Release what GRT-8951 asks for',
          doneWhen: []
        })

        yield* run(withStore(store => store.stop(quiet.run.id)))
        yield* run(withStore(store => store.stop(worded.run.id)))
      })
  )

  it.live("keeps a private Team Kit's declared goal out of the Intent of a Run in another Team", () =>
    Effect.gen(function* () {
      const privateTeamId = `${id}-kit-private`
      const declaring = `${id}-private-declares-goal`

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* seedTeam(db, { workspaceId, teamId: privateTeamId, key: 'KPV' })
            yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
          })
        )
      )
      yield* run(
        deployedLoop({
          workspaceId,
          teamId: privateTeamId,
          digest: digestSha256(`${id}:private-declares-goal`, 'hex'),
          loopSlug: declaring,
          manifest: {
            id: declaring,
            capabilities: ['ask'],
            checkout: 'none',
            intent: { goal: 'Rotate the leaked signing key', doneWhen: ['The old key is revoked'] }
          },
          bundle: 'private-declares-goal'
        })
      )

      const admitted = yield* run(
        withStore(store =>
          store.admit({
            workspaceId,
            teamId: privateTeamId,
            loop: declaring,
            input: {},
            actor: { actorType: 'human', actorId: 'user-1' },
            requestedByUserId: 'user-1'
          })
        )
      )

      expect(yield* run(seededIntentOf(admitted.id))).toMatchObject({ goal: 'Rotate the leaked signing key' })

      // As when an automatic start pins the private Team's Kit and the Run moves to its Task's Team.
      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db.update(runs).set({ teamId }).where(eq(runs.id, admitted.id))
            yield* db.delete(runIntents).where(eq(runIntents.runId, admitted.id))
            yield* seedIntentIn(db, {
              runId: admitted.id,
              launchConstraints: [],
              author: { actorType: 'system', actorId: 'kitman' }
            })
          })
        )
      )

      expect(yield* run(seededIntentOf(admitted.id))).toMatchObject({ goal: `Run the ${declaring} Loop`, doneWhen: [] })

      yield* run(withStore(store => store.stop(admitted.id)))
    })
  )

  it.live('starts a Run for a Task its id or an old key names, with the Task’s id as Input', () =>
    Effect.gen(function* () {
      const taskId = `${id}-task-ref`

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 8700 })
            yield* db.insert(taskKeys).values({ workspaceId, key: 'OLD-7', taskId, current: false })
          })
        )
      )

      expect(yield* run(previewFor(taskReaderSlug, taskId))).toMatchObject({ missing: [] })

      const byId = yield* run(startFor(taskReaderSlug, taskId))
      const byOldKey = yield* run(startFor(taskReaderSlug, 'old-7'))

      for (const started of [byId, byOldKey]) {
        expect(started).toMatchObject({ run: { taskId, teamId }, task: { id: taskId, taskKey: 'GRT-8700' } })
        expect(yield* run(inputOf(started.run.id))).toEqual({ taskId })
      }

      expect(yield* failure(startFor(taskReaderSlug, 'NOPE-1'))).toBe('not_found')
    })
  )

  it.live('puts a Run for a Task with a Team in that Team, working in its repository', () =>
    Effect.gen(function* () {
      const taskId = `${id}-task-in-team`

      yield* run(
        withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 8701 }))
      )

      expect(yield* run(previewFor(taskBuilderSlug, 'GRT-8701'))).toMatchObject({ missing: [], teamId })
      expect(yield* run(startFor(taskBuilderSlug, 'GRT-8701'))).toMatchObject({ run: { teamId, taskId } })
    })
  )

  it.live('works in the repository its Task names, ahead of the ones its Team owns', () =>
    Effect.gen(function* () {
      const taskId = `${id}-task-in-repo`
      const repoBindingId = `${id}-repo-docs`

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db.insert(repoBindings).values({
              id: repoBindingId,
              workspaceId,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: repositoryOwner,
              name: 'docs',
              defaultTargetBranch: 'master'
            })
            yield* seedTask(db, {
              id: taskId,
              workspaceId,
              teamId: `${id}-team`,
              key: 'GRT',
              number: 8705,
              repoBindingId
            })
          })
        )
      )

      const started = yield* run(startFor(taskBuilderSlug, taskId))

      expect(
        yield* run(
          withDb(db => db.select({ repoBindingId: runs.repoBindingId }).from(runs).where(eq(runs.id, started.run.id)))
        )
      ).toEqual([{ repoBindingId }])
    })
  )

  describe('a Loop that requires a ChangeRequest', () => {
    /** A ChangeRequest linked to the Task; `number` keeps its external id and branch apart from the others'. */
    const seedLinkedChangeRequest = (
      db: Parameters<Parameters<typeof withDb>[0]>[0],
      taskId: string,
      number: number,
      change: {
        readonly repoBindingId?: string
        readonly status?: 'open' | 'draft' | 'merged'
        readonly teamId?: string | null
        readonly targetBranch?: string
      } = {}
    ) =>
      Effect.gen(function* () {
        const now = toDate(wallClockMillis())
        const changeRequestId = `${id}-cr-${number}`

        yield* db.insert(changeRequests).values({
          id: changeRequestId,
          workspaceId,
          teamId: change.teamId === undefined ? teamId : change.teamId,
          repoBindingId: change.repoBindingId ?? `${id}-repo`,
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: repositoryOwner,
          repositoryName: 'platform',
          providerRepositoryId: '42',
          url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/${number}`,
          externalId: String(number),
          title: `Change ${number}`,
          sourceBranch: `change-${number}`,
          targetBranch: change.targetBranch ?? 'master',
          status: change.status ?? 'open',
          lastObservedAt: now,
          createdByActorType: 'human',
          createdByActorId: 'user-1',
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(changeRequestTasks).values({
          changeRequestId,
          taskId,
          workspaceId,
          linkedByActorType: 'human',
          linkedByActorId: 'user-1'
        })

        return changeRequestId
      })

    const seedTeamTask = (taskId: string, number: number) =>
      withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number }))

    it.live('takes the Task’s only open ChangeRequest, in preview and start, and works in its repository', () =>
      Effect.gen(function* () {
        const taskId = `${id}-task-one-cr`
        const repoBindingId = `${id}-repo-other`

        yield* run(seedTeamTask(taskId, 9810))

        const changeRequestId = yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* db.insert(repoBindings).values({
                id: repoBindingId,
                workspaceId,
                provider: 'gitlab',
                host: 'gitlab.com',
                owner: repositoryOwner,
                name: 'other',
                defaultTargetBranch: 'master'
              })
              yield* seedLinkedChangeRequest(db, taskId, 9811, { status: 'merged' })
              yield* seedLinkedChangeRequest(db, taskId, 9812, { status: 'draft' })

              return yield* seedLinkedChangeRequest(db, taskId, 9813, { repoBindingId })
            })
          )
        )

        expect(yield* run(previewFor(changeRequestLoopSlug, 'GRT-9810'))).toMatchObject({
          missing: [],
          input: { changeRequestId },
          inferred: { changeRequestId }
        })

        const started = yield* run(startFor(changeRequestLoopSlug, 'GRT-9810'))

        expect(started.inferred).toMatchObject({ changeRequestId })
        expect(
          yield* run(
            withDb(db =>
              db
                .select({ input: runs.inputJson, repoBindingId: runs.repoBindingId, branch: runs.branch })
                .from(runs)
                .where(eq(runs.id, started.run.id))
            )
          )
        ).toMatchObject([{ input: { taskId, changeRequestId }, repoBindingId, branch: 'change-9813' }])
      })
    )

    it.live('names the Task’s open ChangeRequests when there are several, until the launch gives one', () =>
      Effect.gen(function* () {
        const taskId = `${id}-task-two-crs`

        yield* run(seedTeamTask(taskId, 9820))

        const [first, second] = yield* run(
          withDb(db =>
            Effect.all([seedLinkedChangeRequest(db, taskId, 9821), seedLinkedChangeRequest(db, taskId, 9822)])
          )
        )

        const named = [first, 'Change 9821', 'merge_requests/9821', second, 'Change 9822', 'merge_requests/9822']
        const previewed = yield* run(previewFor(changeRequestLoopSlug, taskId))

        expect(previewed.missing).toEqual(['changeRequestId'])
        expect(previewed.input).not.toHaveProperty('changeRequestId')
        expect(previewed.message).toContain('GRT-9820 has 2 open ChangeRequests')

        const refused = yield* run(Effect.flip(startFor(changeRequestLoopSlug, taskId)))

        expect(refused).toMatchObject({ code: 'launch_input_missing' })

        for (const part of named) {
          expect(previewed.message).toContain(part)
          expect(refused.message).toContain(part)
        }

        const started = yield* run(
          withOperations(operations =>
            operations.start({
              ...forTask(changeRequestLoopSlug, taskId),
              input: { changeRequestId: second },
              actor,
              requestedByUserId: 'user-1'
            })
          )
        )

        expect(yield* run(inputOf(started.run.id))).toMatchObject({ taskId, changeRequestId: second })
      })
    )

    it.live('leaves out a ChangeRequest unlinked from the Task, and a Task in another Team than the launch', () =>
      Effect.gen(function* () {
        const taskId = `${id}-task-unlinked-cr`

        yield* run(seedTeamTask(taskId, 9830))

        const changeRequestId = yield* run(withDb(db => seedLinkedChangeRequest(db, taskId, 9831)))

        const otherTeam = yield* run(
          withOperations(operations =>
            operations.preview({
              ...forTask(changeRequestLoopSlug, taskId),
              context: { teamId: `${id}-second-team`, repoBindingId: `${id}-repo` }
            })
          )
        )

        expect(otherTeam).toMatchObject({ missing: ['changeRequestId'] })

        yield* run(
          withDb(db =>
            db
              .update(changeRequestTasks)
              .set({ unlinkedAt: toDate(wallClockMillis()) })
              .where(eq(changeRequestTasks.changeRequestId, changeRequestId))
          )
        )

        expect(yield* run(previewFor(changeRequestLoopSlug, taskId))).toMatchObject({ missing: ['changeRequestId'] })
      })
    )

    const byWords = (words: string) => ({
      workspaceId,
      loop: changeRequestLoopSlug,
      words,
      context: {},
      authorize: () => Effect.void
    })

    it.live('names the choices for a launch whose words name the Task, rather than taking the words as one', () =>
      Effect.gen(function* () {
        const taskId = `${id}-task-words-crs`

        yield* run(seedTeamTask(taskId, 9840))

        const [first, second] = yield* run(
          withDb(db =>
            Effect.all([seedLinkedChangeRequest(db, taskId, 9841), seedLinkedChangeRequest(db, taskId, 9842)])
          )
        )

        const previewed = yield* run(withOperations(operations => operations.preview(byWords('GRT-9840'))))

        expect(previewed).toMatchObject({ missing: ['changeRequestId'], input: {} })
        expect(previewed.message).toContain(first)
        expect(previewed.message).toContain(second)

        const refused = yield* run(
          Effect.flip(
            withOperations(operations =>
              operations.start({ ...byWords('GRT-9840'), actor, requestedByUserId: 'user-1' })
            )
          )
        )

        expect(refused).toMatchObject({ code: 'launch_input_missing' })
        expect(refused.message).toContain(first)
        expect(refused.message).toContain(second)
      })
    )

    it.live('does not swap a !N that names no open ChangeRequest for the Task’s', () =>
      Effect.gen(function* () {
        const taskId = `${id}-task-bang-cr`

        yield* run(seedTeamTask(taskId, 9850))
        yield* run(
          withDb(db =>
            Effect.all([
              seedLinkedChangeRequest(db, taskId, 9851),
              seedLinkedChangeRequest(db, taskId, 9852, { status: 'merged' })
            ])
          )
        )

        for (const words of ['GRT-9850 !9852', 'GRT-9850 !7777'])
          expect(yield* run(withOperations(operations => operations.preview(byWords(words))))).toMatchObject({
            missing: ['changeRequestId'],
            input: {}
          })
      })
    )

    describe('a ChangeRequest with no Task', () => {
      const bangRepo = `${id}-repo-bang`

      const seedBangRepository = withDb(db =>
        Effect.gen(function* () {
          const [seeded] = yield* db.select().from(repoBindings).where(eq(repoBindings.id, bangRepo))

          if (seeded !== undefined) return
          yield* db.insert(repoBindings).values({
            id: bangRepo,
            workspaceId,
            teamId,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: repositoryOwner,
            name: 'bang',
            defaultTargetBranch: 'master'
          })
        })
      )

      const seedChangeRequest = (number: number, repoBindingId = bangRepo) =>
        withDb(db =>
          Effect.gen(function* () {
            const now = toDate(wallClockMillis())
            const changeRequestId = `${id}-cr-${number}`

            yield* db.insert(changeRequests).values({
              id: changeRequestId,
              workspaceId,
              teamId,
              repoBindingId,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: repositoryOwner,
              repositoryName: 'bang',
              providerRepositoryId: '43',
              url: `https://gitlab.com/${repositoryOwner}/bang/-/merge_requests/${number}`,
              externalId: String(number),
              title: `Change ${number}`,
              sourceBranch: `change-${number}`,
              targetBranch: 'master',
              status: 'open',
              lastObservedAt: now,
              createdByActorType: 'human',
              createdByActorId: 'user-1',
              createdAt: now,
              updatedAt: now
            })

            return changeRequestId
          })
        )

      const rowOf = (runId: string) =>
        withDb(db =>
          db
            .select({
              input: runs.inputJson,
              repoBindingId: runs.repoBindingId,
              taskId: runs.taskId,
              branch: runs.branch
            })
            .from(runs)
            .where(eq(runs.id, runId))
        ).pipe(Effect.map(([row]) => row))

      it.live('starts on a !N in its repository, in that repository and with no Task', () =>
        Effect.gen(function* () {
          yield* run(seedBangRepository)
          const changeRequestId = yield* run(seedChangeRequest(9890))

          const started = yield* run(
            withOperations(operations =>
              operations.start({
                workspaceId,
                loop: changeRequestLoopSlug,
                words: '!9890',
                context: { remoteUrl: `https://gitlab.com/${repositoryOwner}/bang.git` },
                authorize: () => Effect.void,
                actor,
                requestedByUserId: 'user-1'
              })
            )
          )

          expect(started).not.toHaveProperty('task')
          expect(yield* run(rowOf(started.run.id))).toMatchObject({
            input: { changeRequestId },
            repoBindingId: bangRepo,
            taskId: null,
            branch: 'change-9890'
          })
          yield* run(withStore(store => store.stop(started.run.id)))
        })
      )

      it.live(
        'starts a Loop that takes a merged ChangeRequest on a !N that names one, from the branch it was given',
        () =>
          Effect.gen(function* () {
            yield* run(seedBangRepository)
            const changeRequestId = yield* run(seedChangeRequest(9897))

            yield* run(
              withDb(db =>
                db
                  .update(changeRequests)
                  .set({ status: 'merged', mergeRevision: 'f'.repeat(40) })
                  .where(eq(changeRequests.id, changeRequestId))
              )
            )

            const started = yield* run(
              withOperations(operations =>
                operations.start({
                  workspaceId,
                  loop: backportSlug,
                  words: '!9897',
                  input: { branch: 'release/1.x' },
                  context: { remoteUrl: `https://gitlab.com/${repositoryOwner}/bang.git`, branch: 'feature/elsewhere' },
                  authorize: () => Effect.void,
                  actor,
                  requestedByUserId: 'user-1'
                })
              )
            )

            expect(started).not.toHaveProperty('task')
            expect(yield* run(rowOf(started.run.id))).toMatchObject({
              input: { mergedChangeRequestId: changeRequestId, branch: 'release/1.x' },
              repoBindingId: bangRepo,
              taskId: null
            })
            yield* run(withStore(store => store.stop(started.run.id)))
          })
      )

      it.live('starts on a !N for the one Task its ChangeRequest delivers', () =>
        Effect.gen(function* () {
          yield* run(seedBangRepository)
          const changeRequestId = yield* run(seedChangeRequest(9894))
          const taskId = `${id}-task-bang`

          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                yield* seedTask(db, { id: taskId, workspaceId, teamId, key: 'GRT', number: 9894 })
                yield* db.insert(changeRequestTasks).values({
                  changeRequestId,
                  taskId,
                  workspaceId,
                  linkedByActorType: 'human',
                  linkedByActorId: 'user-1'
                })
              })
            )
          )

          const started = yield* run(
            withOperations(operations =>
              operations.start({
                workspaceId,
                loop: changeRequestLoopSlug,
                words: '!9894',
                context: { remoteUrl: `https://gitlab.com/${repositoryOwner}/bang.git` },
                authorize: () => Effect.void,
                actor,
                requestedByUserId: 'user-1'
              })
            )
          )

          expect(started.task).toMatchObject({ id: taskId })
          expect(yield* run(rowOf(started.run.id))).toMatchObject({
            input: { changeRequestId },
            repoBindingId: bangRepo,
            taskId
          })
          yield* run(withStore(store => store.stop(started.run.id)))
        })
      )

      it.live('starts on a named ChangeRequest without a Task, as an optional taskId allows', () =>
        Effect.gen(function* () {
          yield* run(seedBangRepository)
          const changeRequestId = yield* run(seedChangeRequest(9891))

          const started = yield* run(
            withOperations(operations =>
              operations.start({
                workspaceId,
                loop: changeRequestLoopSlug,
                input: { changeRequestId },
                context: { repoBindingId: bangRepo },
                authorize: () => Effect.void,
                actor,
                requestedByUserId: 'user-1'
              })
            )
          )

          expect(yield* run(rowOf(started.run.id))).toMatchObject({
            input: { changeRequestId },
            repoBindingId: bangRepo,
            taskId: null
          })
          yield* run(withStore(store => store.stop(started.run.id)))
        })
      )

      it.live('refuses a ChangeRequest on another repository than the launch names, naming both', () =>
        Effect.gen(function* () {
          yield* run(seedBangRepository)
          const changeRequestId = yield* run(seedChangeRequest(9892))
          const elsewhere = `${id}-repo`

          const refused = yield* run(
            Effect.flip(
              withOperations(operations =>
                operations.start({
                  workspaceId,
                  loop: changeRequestLoopSlug,
                  input: { changeRequestId },
                  context: { repoBindingId: elsewhere },
                  authorize: () => Effect.void,
                  actor,
                  requestedByUserId: 'user-1'
                })
              )
            )
          )

          expect(refused).toMatchObject({ code: 'change_request_repository_mismatch' })
          expect(refused.message).toContain(bangRepo)
          expect(refused.message).toContain(elsewhere)
        })
      )

      it.live('refuses a ChangeRequest on another repository than the Input names, naming both', () =>
        Effect.gen(function* () {
          yield* run(seedBangRepository)
          const changeRequestId = yield* run(seedChangeRequest(9893))
          const elsewhere = `${id}-repo`

          const refused = yield* run(
            Effect.flip(
              withStore(store =>
                store.admit({
                  workspaceId,
                  teamId,
                  loop: changeRequestLoopSlug,
                  input: { changeRequestId, repoBindingId: elsewhere },
                  actor,
                  requestedByUserId: 'user-1'
                })
              )
            )
          )

          expect(refused).toMatchObject({ code: 'change_request_repository_mismatch' })
          expect(refused.message).toContain(bangRepo)
          expect(refused.message).toContain(elsewhere)
        })
      )
    })

    it.live('compares a Run reading a ChangeRequest with that ChangeRequest’s target', () =>
      Effect.gen(function* () {
        const taskId = `${id}-task-read-target`

        yield* run(seedTeamTask(taskId, 9865))

        const changeRequestId = yield* run(
          withDb(db => seedLinkedChangeRequest(db, taskId, 9866, { targetBranch: 'release/2.x' }))
        )

        const started = yield* run(
          withOperations(operations =>
            operations.start({
              ...forTask(changeRequestReaderSlug, taskId),
              input: { changeRequestId },
              actor,
              requestedByUserId: 'user-1'
            })
          )
        )

        const [row] = yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, started.run.id))))

        expect(row?.baseBranch).toBe('release/2.x')
      })
    )

    it.live('leaves out an open ChangeRequest of another Team, which the Run could not act on', () =>
      Effect.gen(function* () {
        const taskId = `${id}-task-team-crs`

        yield* run(seedTeamTask(taskId, 9860))

        const [workable] = yield* run(
          withDb(db =>
            Effect.all([
              seedLinkedChangeRequest(db, taskId, 9861),
              seedLinkedChangeRequest(db, taskId, 9862, { teamId: `${id}-second-team` }),
              seedLinkedChangeRequest(db, taskId, 9863, { teamId: null })
            ])
          )
        )

        expect(yield* run(previewFor(changeRequestLoopSlug, taskId))).toMatchObject({
          missing: [],
          input: { changeRequestId: workable }
        })
      })
    )

    it.live('starts in the ChangeRequest’s repository for a Team that owns none', () =>
      Effect.gen(function* () {
        const taskId = `${id}-task-teamless-repo`
        const repoBindingId = `${id}-repo-teamless`

        yield* run(
          withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-second-team`, key: 'SEC', number: 9870 }))
        )

        const changeRequestId = yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* db.insert(repoBindings).values({
                id: repoBindingId,
                workspaceId,
                provider: 'gitlab',
                host: 'gitlab.com',
                owner: repositoryOwner,
                name: 'teamless',
                defaultTargetBranch: 'master'
              })

              return yield* seedLinkedChangeRequest(db, taskId, 9871, { repoBindingId, teamId: `${id}-second-team` })
            })
          )
        )

        expect(yield* run(previewFor(changeRequestLoopSlug, taskId))).toMatchObject({
          missing: [],
          input: { changeRequestId },
          inferred: { repoBindingId, changeRequestId }
        })

        const started = yield* run(startFor(changeRequestLoopSlug, taskId))

        expect(
          yield* run(
            withDb(db => db.select({ repoBindingId: runs.repoBindingId }).from(runs).where(eq(runs.id, started.run.id)))
          )
        ).toEqual([{ repoBindingId }])
      })
    )

    it.live('names the choices, and starts in the chosen one’s repository, for a Team that owns none', () =>
      Effect.gen(function* () {
        const taskId = `${id}-task-teamless-crs`
        const repoBindingId = `${id}-repo-teamless-crs`
        const teamOfTask = { repoBindingId, teamId: `${id}-second-team` }

        yield* run(
          withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-second-team`, key: 'SEC', number: 9880 }))
        )

        const [first, second] = yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* db.insert(repoBindings).values({
                id: repoBindingId,
                workspaceId,
                provider: 'gitlab',
                host: 'gitlab.com',
                owner: repositoryOwner,
                name: 'teamless-crs',
                defaultTargetBranch: 'master'
              })

              return yield* Effect.all([
                seedLinkedChangeRequest(db, taskId, 9881, teamOfTask),
                seedLinkedChangeRequest(db, taskId, 9882, teamOfTask)
              ])
            })
          )
        )

        const previewed = yield* run(previewFor(changeRequestLoopSlug, taskId))

        expect(previewed.missing).toEqual(['changeRequestId'])
        expect(previewed.message).toContain(first)
        expect(previewed.message).toContain(second)

        const chosen = { ...forTask(changeRequestLoopSlug, taskId), input: { changeRequestId: second } }

        expect(yield* run(withOperations(operations => operations.preview(chosen)))).toMatchObject({ missing: [] })

        const started = yield* run(
          withOperations(operations => operations.start({ ...chosen, actor, requestedByUserId: 'user-1' }))
        )

        expect(
          yield* run(
            withDb(db => db.select({ repoBindingId: runs.repoBindingId }).from(runs).where(eq(runs.id, started.run.id)))
          )
        ).toEqual([{ repoBindingId }])
      })
    )
  })

  it.live('a fresh start of a Task replaces the ChangeRequest an earlier Run opened, rather than continuing it', () =>
    Effect.gen(function* () {
      const taskId = `${id}-task-fresh`
      const changeRequestId = `${id}-fresh-cr`

      yield* run(
        withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 8706 }))
      )

      const first = yield* run(startFor(taskBuilderSlug, taskId))

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            const now = toDate(wallClockMillis())
            const [row] = yield* db.select().from(runs).where(eq(runs.id, first.run.id))

            yield* db.update(runs).set({ status: 'failed' }).where(eq(runs.id, first.run.id))
            yield* db.insert(changeRequests).values({
              id: changeRequestId,
              workspaceId,
              teamId,
              repoBindingId: row?.repoBindingId ?? '',
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: repositoryOwner,
              repositoryName: 'platform',
              providerRepositoryId: '42',
              url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/8706`,
              externalId: '8706',
              title: 'Round 1',
              sourceBranch: row?.branch ?? '',
              targetBranch: 'master',
              status: 'open',
              lastObservedAt: now,
              createdByActorType: 'agent',
              createdByActorId: `run:${first.run.id}`,
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(changeRequestTasks).values({
              changeRequestId,
              taskId,
              workspaceId,
              linkedByActorType: 'agent',
              linkedByActorId: `run:${first.run.id}`
            })
          })
        )
      )

      const fresh = yield* run(
        withOperations(operations =>
          operations.start({ ...forTask(taskBuilderSlug, taskId), fresh: true, actor, requestedByUserId: 'user-1' })
        )
      )

      const [row] = yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, fresh.run.id))))

      expect(row?.supersedesChangeRequestId).toBe(changeRequestId)
    })
  )

  it.live('refuses a fresh second Build on a Task whose first has not settled, naming it, and starts none', () =>
    Effect.gen(function* () {
      const taskId = `${id}-task-second-start`

      yield* run(
        withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 10331 }))
      )

      const first = yield* run(startFor('build', 'GRT-10331'))

      const byInput = withOperations(operations =>
        operations.start({
          workspaceId,
          loop: 'build',
          context: {},
          input: { taskId },
          fresh: true,
          authorize: () => Effect.void,
          actor,
          requestedByUserId: 'user-1'
        })
      )

      expect(yield* run(Effect.flip(byInput))).toMatchObject({ code: 'task_run_unsettled' })

      const refused = yield* run(Effect.flip(freshStartFor('build', 'GRT-10331')))

      expect(refused).toMatchObject({
        code: 'task_run_unsettled',
        message: `GRT-10331 already has Run ${first.run.id}, which has not settled; wait for it, or stop it first`
      })
      expect(
        (yield* run(withDb(db => db.select({ id: runs.id }).from(runs).where(eq(runs.taskId, taskId))))).map(
          row => row.id
        )
      ).toEqual([first.run.id])

      yield* run(withStore(store => store.stop(first.run.id)))

      const again = yield* run(startFor('build', 'GRT-10331'))

      expect(again.run).toMatchObject({ taskId })

      yield* run(withStore(store => store.stop(again.run.id)))
    })
  )

  it.live('refuses an offer taken fresh to start Build again while its other Run has not settled', () =>
    Effect.gen(function* () {
      const taskId = `${id}-task-offered-again`

      yield* run(
        withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 10333 }))
      )
      const first = yield* run(startFor('build', taskId))

      yield* run(withDb(db => db.update(runs).set({ status: 'completed' }).where(eq(runs.id, first.run.id))))

      const second = yield* run(startFor('build', taskId))

      const buildAgain = withOperations(operations =>
        operations.action({
          runId: first.run.id,
          actionId: 'build-again',
          fresh: true,
          actor,
          requestedByUserId: 'user-1'
        })
      )

      expect(yield* run(Effect.flip(buildAgain))).toMatchObject({
        code: 'task_run_unsettled',
        message: `GRT-10333 already has Run ${second.run.id}, which has not settled; wait for it, or stop it first`
      })
      expect(
        yield* run(withDb(db => db.select({ id: runs.id }).from(runs).where(eq(runs.taskId, taskId))))
      ).toHaveLength(2)

      yield* run(withStore(store => store.stop(second.run.id)))

      const again = yield* run(buildAgain)

      expect(again.run).toMatchObject({ taskId })
      yield* run(withStore(store => store.stop(again.run.id)))
    })
  )

  it.live('resolves Build in the Task’s Team even when the context Team overrides it with a reader', () =>
    Effect.gen(function* () {
      const taskId = `${id}-build-team`
      const other = `${id}-reader-team`
      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* seedTeam(db, { workspaceId, teamId: other, key: 'RDO' })
            yield* seedTask(db, { id: taskId, workspaceId, teamId, key: 'GRT', number: 10335 })
          })
        )
      )
      yield* run(
        deployedLoop({
          workspaceId,
          teamId: other,
          loopSlug: 'build',
          digest: digestSha256(other, 'hex'),
          manifest: { id: 'build', capabilities: [], checkout: 'read', input: taskInput },
          bundle: 'reader'
        })
      )
      const first = yield* run(startFor('build', taskId))

      const refused = yield* run(
        Effect.flip(
          withOperations(operations =>
            operations.start({
              ...forTask('build', taskId),
              fresh: true,
              context: { teamId: other },
              actor,
              requestedByUserId: 'user-1',
              authorize: authorized =>
                Effect.sync(() => {
                  expect(authorized).toBe(teamId)
                })
            })
          )
        )
      )

      expect(refused).toMatchObject({ code: 'task_run_unsettled' })
      expect(refused.message).toContain(first.run.id)
    })
  )

  it.live('withholds a private Build’s id after the Task moves to a public Team', () =>
    Effect.gen(function* () {
      const taskId = `${id}-moved-build`
      const privateId = `${id}-former-team`
      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* seedTeam(db, { workspaceId, teamId: privateId, key: 'FRM' })
            yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateId))
            yield* seedTask(db, { id: taskId, workspaceId, teamId, key: 'GRT', number: 10334 })
          })
        )
      )
      const first = yield* run(startFor('build', taskId))
      yield* run(withDb(db => db.update(runs).set({ teamId: privateId }).where(eq(runs.id, first.run.id))))

      const refused = yield* run(
        Effect.flip(freshStartFor('build', taskId)).pipe(Effect.provideService(TeamReader, { person: 'user-2' }))
      )

      expect(refused).toMatchObject({ code: 'task_run_unsettled' })
      expect(refused.message).not.toContain(first.run.id)

      const old = yield* run(
        withStore(store =>
          store.admit({
            workspaceId,
            teamId,
            loop: 'build',
            input: { taskId },
            taskId,
            actor,
            requestedByUserId: 'user-1'
          })
        )
      )

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db.update(runs).set({ status: 'failed', branch: 'old-branch' }).where(eq(runs.id, old.id))
            yield* db
              .update(tasks)
              .set({ teamId: privateId, stateId: seededStateId(privateId, 'Backlog'), taskKey: 'FRM-10334' })
              .where(eq(tasks.id, taskId))
          })
        )
      )
      const resume = withOperations(operations => operations.resume(old.id))
      const hidden = yield* run(Effect.flip(resume).pipe(Effect.provideService(TeamReader, { person: 'user-2' })))
      expect(hidden).toMatchObject({ code: 'task_run_unsettled' })
      expect(hidden.message).not.toContain('FRM-10334')
      expect(hidden.message).not.toContain(first.run.id)
    })
  )

  it.live('starts a second Run of another writing Loop while the first has not settled', () =>
    Effect.gen(function* () {
      const taskId = `${id}-task-second-writer`

      yield* run(
        withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 10332 }))
      )

      const first = yield* run(startFor(taskBuilderSlug, 'GRT-10332'))
      const second = yield* run(startFor(taskBuilderSlug, 'GRT-10332'))

      expect(second.run.id).not.toBe(first.run.id)
      expect(second.run).toMatchObject({ taskId })
    })
  )

  it.live('asks for a repository to build a Task whose Team owns none, and keeps the Run in the Task’s Team', () =>
    Effect.gen(function* () {
      const taskId = `${id}-task-no-repository`
      const secondTeamId = `${id}-unbound-team`

      yield* run(
        withDb(db =>
          Effect.andThen(seedTeam(db, { workspaceId, teamId: secondTeamId, key: 'UNB', name: 'Unbound' }), () =>
            seedTask(db, { id: taskId, workspaceId, teamId: secondTeamId, key: 'UNB', number: 8702 })
          )
        )
      )

      const previewed = yield* run(previewFor(taskBuilderSlug, taskId))

      expect(previewed).toMatchObject({ missing: ['repository'], teamId: secondTeamId })
      expect(yield* failure(startFor(taskBuilderSlug, taskId))).toBe('launch_input_missing')

      const started = yield* run(startFor(taskBuilderSlug, taskId, { repoBindingId: `${id}-repo` }))

      expect(started).toMatchObject({
        run: { teamId: secondTeamId, taskId },
        inferred: { repoBindingId: `${id}-repo` }
      })
      expect(yield* run(inputOf(started.run.id))).toMatchObject({ taskId })
    })
  )

  it.live('builds in the repository a Team’s earlier Run used when the Team owns none and has no default', () =>
    Effect.gen(function* () {
      const [first, second] = [`${id}-task-used-first`, `${id}-task-used-second`]
      const teamId = `${id}-used-team`

      yield* run(
        withDb(db =>
          Effect.all([
            seedTeam(db, { workspaceId, teamId, key: 'USE', name: 'Used' }),
            seedTask(db, { id: first, workspaceId, teamId, key: 'USE', number: 8730, repoBindingId: `${id}-repo` }),
            seedTask(db, { id: second, workspaceId, teamId, key: 'USE', number: 8731 })
          ])
        )
      )

      const earlier = yield* run(startFor(taskBuilderSlug, first))

      expect(yield* run(previewFor(taskBuilderSlug, second))).toMatchObject({
        missing: [],
        teamId,
        inferred: { repoBindingId: `${id}-repo` }
      })

      const started = yield* run(startFor(taskBuilderSlug, second))
      const [row] = yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, started.run.id))))

      expect(row?.repoBindingId).toBe(`${id}-repo`)
      expect(started).toMatchObject({ inferred: { repoBindingId: `${id}-repo` } })

      yield* run(withStore(store => Effect.all([store.stop(earlier.run.id), store.stop(started.run.id)])))
    })
  )

  it.live('builds in the repository a Task’s own Runs used, and asks when its Team’s Runs used several', () =>
    Effect.gen(function* () {
      const [inPlatform, inInfra, unnamed, ranInInfra] = [
        `${id}-task-mixed-platform`,
        `${id}-task-mixed-infra`,
        `${id}-task-mixed`,
        `${id}-task-mixed-ran`
      ]

      const [teamId, infra] = [`${id}-mixed-team`, `${id}-repo-mixed-infra`]

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db.insert(repoBindings).values({
              id: infra,
              workspaceId,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: repositoryOwner,
              name: 'infra',
              defaultTargetBranch: 'master'
            })
            yield* seedTeam(db, { workspaceId, teamId, key: 'MIX', name: 'Mixed' })
            yield* Effect.all([
              seedTask(db, {
                id: inPlatform,
                workspaceId,
                teamId,
                key: 'MIX',
                number: 8740,
                repoBindingId: `${id}-repo`
              }),
              seedTask(db, { id: inInfra, workspaceId, teamId, key: 'MIX', number: 8741, repoBindingId: infra }),
              seedTask(db, { id: unnamed, workspaceId, teamId, key: 'MIX', number: 8742 }),
              seedTask(db, { id: ranInInfra, workspaceId, teamId, key: 'MIX', number: 8743, repoBindingId: infra })
            ])
          })
        )
      )

      const earlier = yield* run(
        Effect.all([
          startFor(taskBuilderSlug, inPlatform),
          startFor(taskBuilderSlug, inInfra),
          startFor(taskBuilderSlug, ranInInfra)
        ])
      )

      yield* run(withDb(db => db.update(tasks).set({ repoBindingId: null }).where(eq(tasks.id, ranInInfra))))

      expect(yield* run(previewFor(taskBuilderSlug, unnamed))).toMatchObject({ missing: ['repository'], teamId })
      expect(yield* failure(startFor(taskBuilderSlug, unnamed))).toBe('launch_input_missing')
      expect(yield* run(previewFor(taskBuilderSlug, ranInInfra))).toMatchObject({
        missing: [],
        teamId,
        inferred: { repoBindingId: infra }
      })

      yield* run(withStore(store => Effect.forEach(earlier, started => store.stop(started.run.id))))
    })
  )

  const typed = (taskId: string, number: number, typeName: string) =>
    run(withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number, typeName })))

  const typeOf = (taskId: string | undefined) =>
    run(
      withDb(db =>
        db
          .select({ name: taskTypes.name })
          .from(tasks)
          .innerJoin(taskTypes, eq(taskTypes.id, tasks.typeId))
          .where(eq(tasks.id, taskId ?? ''))
      )
    ).pipe(Effect.map(([row]) => row?.name))

  it.live('starts a Task’s Type’s default Loop with its Outcome: Build for a Bug, Research for an Investigation', () =>
    Effect.gen(function* () {
      const [bug, investigation] = [`${id}-task-bug`, `${id}-task-investigation`]

      yield* typed(bug, 8720, 'Bug')
      yield* typed(investigation, 8721, 'Investigation')

      expect(yield* run(previewFor(undefined, bug))).toMatchObject({
        loop: { id: 'build' },
        missing: [],
        inferred: { outcome: 'bug' }
      })

      const built = yield* run(startFor(undefined, bug))
      const researched = yield* run(startFor(undefined, 'GRT-8721'))

      expect([built.run.loopId, researched.run.loopId]).toEqual(['build', 'research'])
      expect(yield* run(inputOf(built.run.id))).toEqual({ taskId: bug, outcome: 'bug' })
      expect(yield* run(inputOf(researched.run.id))).toEqual({ taskId: investigation, outcome: 'investigation' })
    })
  )

  it.live(
    'reports the Loop missing for a Type with none or one that no longer resolves, and starts any other Loop',
    () =>
      Effect.gen(function* () {
        const [docs, migration] = [`${id}-task-docs`, `${id}-task-migration`]

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* db
                .update(taskTypes)
                .set({ defaultLoop: null })
                .where(and(eq(taskTypes.workspaceId, workspaceId), eq(taskTypes.name, 'Docs')))
              yield* db
                .update(taskTypes)
                .set({ defaultLoop: `${id}-gone` })
                .where(and(eq(taskTypes.workspaceId, workspaceId), eq(taskTypes.name, 'Migration')))
            })
          )
        )
        yield* typed(docs, 8722, 'Docs')
        yield* typed(migration, 8723, 'Migration')

        expect(yield* run(previewFor(undefined, docs))).toMatchObject({ missing: ['loop'] })
        expect(yield* run(previewFor(undefined, migration))).toMatchObject({
          loop: { id: `${id}-gone` },
          missing: ['loop']
        })
        expect(yield* failure(startFor(undefined, docs))).toBe('launch_input_missing')
        expect(yield* failure(startFor(undefined, migration))).toBe('launch_input_missing')
        expect(yield* run(startFor(taskReaderSlug, docs))).toMatchObject({
          run: { taskId: docs, loopId: taskReaderSlug }
        })
      })
  )

  it.live('gives a Task made from launch words the first Type with the inferred Outcome, else the default', () =>
    Effect.gen(function* () {
      const fixing = yield* run(start('fix the login for Ada', { teamId }))
      const plain = yield* run(start('Ada', { teamId }))

      expect(fixing.inferred.outcome).toBe('bug')
      expect(yield* typeOf(fixing.task?.id)).toBe('Bug')
      expect(yield* typeOf(plain.task?.id)).toBe('Feature')
    })
  )

  it.live('lists a Task’s Runs newest first, with their open Questions and artifacts, and each Task’s latest Run', () =>
    Effect.gen(function* () {
      const taskId = `${id}-task-runs`

      yield* run(
        withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 8703 }))
      )

      expect(yield* run(withOperations(operations => operations.forTask({ workspaceId, task: taskId })))).toEqual({
        items: [],
        changeRequests: []
      })

      const first = yield* run(startFor(taskReaderSlug, taskId))

      const second = yield* run(
        withOperations(operations =>
          operations.start({
            ...forTask(taskReaderSlug, 'GRT-8703'),
            fresh: true,
            actor,
            requestedByUserId: 'user-1'
          })
        )
      )

      const claimed = yield* run(claimAs(second.run.id, { wholeWorkspace: true }))

      if (claimed === undefined) return yield* Effect.die('the Run was not claimed')
      const lease = leaseOf(claimed)
      const question = yield* run(askIn(lease, 'scope'))

      yield* run(
        withStore(store => store.recordActivity(lease, { name: 'ask/scope', attempt: 1, exit: journalSuccess(null) }))
      )

      const { artifactId } = yield* run(
        withStore(store =>
          store.storeArtifact(lease, { step: 'report', kind: 'research_report', title: 'Report', text: 'Done.' })
        )
      )

      yield* run(withStore(store => store.suspend(lease)))

      const listed = yield* run(withOperations(operations => operations.forTask({ workspaceId, task: 'GRT-8703' })))

      expect(listed.items.map(item => item.run.id)).toEqual([second.run.id, first.run.id])
      expect(listed.items[0]).toMatchObject({
        loop: { id: taskReaderSlug },
        questions: [{ id: question.id }],
        artifacts: [{ id: artifactId, kind: 'research_report', title: 'Report' }],
        evidence: 0
      })
      expect(listed.items[1]).toMatchObject({ questions: [], artifacts: [] })
      expect(listed.items[0]?.miniGraph).toEqual(['needs_you'])

      // Both Runs share one Kit version, read once; each gets its Loop's declared manifest.
      const manifests = yield* run(
        withDb(db =>
          Effect.flatMap(
            db
              .select()
              .from(runs)
              .where(inArray(runs.id, [first.run.id, second.run.id])),
            rows => Effect.map(runManifests(db, rows), manifestOf => rows.map(manifestOf))
          )
        )
      )

      expect(manifests).toMatchObject([
        { id: taskReaderSlug, checkout: 'read' },
        { id: taskReaderSlug, checkout: 'read' }
      ])

      // A Run's manifest alone is its Loop's, picked out of a version that declares others around it.
      let picked: readonly unknown[] = []

      yield* run(
        withDb(db =>
          db.transaction(tx =>
            Effect.gen(function* () {
              const [row] = yield* tx.select().from(runs).where(eq(runs.id, first.run.id))

              if (row?.kitVersionId == null) return yield* new TestFailure({ message: 'no Kit version' })
              yield* tx
                .update(kitVersions)
                .set({
                  declarationsJson: sql`jsonb_set(${kitVersions.declarationsJson}, '{loops}', '[{"id": "decoy", "checkout": "write"}]'::jsonb || (${kitVersions.declarationsJson} -> 'loops') || '[{"id": "decoy-2"}]'::jsonb)`
                })
                .where(eq(kitVersions.id, row.kitVersionId))
              picked = [yield* runManifest(tx, row), (yield* runManifests(tx, [row]))(row)]

              return yield* new TestFailure({ message: 'rolled back' })
            })
          )
        ).pipe(Effect.flip)
      )

      expect(picked[0]).toEqual(picked[1])
      expect(picked[0]).toMatchObject({ id: taskReaderSlug, checkout: 'read' })

      expect(
        yield* run(
          withOperations(operations => operations.latestForTasks({ workspaceId, taskIds: [taskId, `${id}-no-runs`] }))
        )
      ).toEqual({
        items: [
          {
            taskId,
            runId: second.run.id,
            status: 'running',
            display: { state: 'needs_you', retried: false, summary: question.prompt },
            agent: {
              runId: second.run.id,
              loop: { id: taskReaderSlug, title: taskReaderSlug },
              display: { state: 'needs_you', retried: false, summary: question.prompt }
            }
          }
        ]
      })
    })
  )

  it.live('serves a Task’s Run that completed out of line with its Intent as succeeded, keeping its verdict', () =>
    Effect.gen(function* () {
      const taskId = `${id}-not-aligned`

      yield* run(
        withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 8704 }))
      )

      const started = yield* run(startFor(taskReaderSlug, taskId))
      const judgedAt = toDate(wallClockMillis())

      yield* run(
        withDb(db =>
          db
            .update(runs)
            .set({
              status: 'completed',
              completedAt: judgedAt,
              alignmentJson: {
                verdict: 'not_aligned',
                reasons: ['Skipped the tests'],
                intentVersion: 1,
                judgedAt: judgedAt.toISOString()
              }
            })
            .where(eq(runs.id, started.run.id))
        )
      )

      const succeeded = { state: 'succeeded', retried: false }

      expect(
        (yield* run(withOperations(operations => operations.forTask({ workspaceId, task: taskId })))).items.map(
          item => item.display
        )
      ).toEqual([succeeded])
      expect(
        yield* run(withOperations(operations => operations.latestForTasks({ workspaceId, taskIds: [taskId] })))
      ).toEqual({ items: [{ taskId, runId: started.run.id, status: 'completed', display: succeeded }] })
      expect(
        (yield* run(
          withDb(db => db.select({ alignment: runs.alignmentJson }).from(runs).where(eq(runs.id, started.run.id)))
        ))[0]?.alignment
      ).toMatchObject({ verdict: 'not_aligned', reasons: ['Skipped the tests'] })
    })
  )

  it.live('leaves a Run in no Team to Workspace-wide Runners and its requester’s personal Runner', () =>
    Effect.gen(function* () {
      const started = yield* run(startWithInput(greeterSlug, { name: 'Bo' }))

      expect(yield* run(claimAs(started.run.id, { teamIds: [teamId] }))).toBeUndefined()
      expect(yield* run(claimAs(started.run.id, { owner: 'someone-else' }))).toBeUndefined()

      const claimed = yield* run(claimAs(started.run.id, { owner: 'user-1' }))

      expect(claimed?.runId).toBe(started.run.id)

      if (claimed !== undefined) yield* run(withStore(store => store.suspend(leaseOf(claimed))))
    })
  )

  it.live('gives a Run in one of the Workspace’s Teams to Runners of every Team, which list none', () =>
    Effect.gen(function* () {
      // The personal Runner is its requester's: the Run's Kit is a dev version deployed for them.
      for (const scope of [{ wholeWorkspace: true }, { everyTeam: true, owner: 'user-1' }]) {
        const started = yield* run(start('Ada', { teamId }))

        expect(yield* run(claimAs(started.run.id, { teamIds: [`${id}-another-team`] }))).toBeUndefined()

        const claimed = yield* run(claimAs(started.run.id, scope))

        expect(claimed?.runId).toBe(started.run.id)

        if (claimed !== undefined) yield* run(withStore(store => store.suspend(leaseOf(claimed))))
      }
    })
  )

  const askIn = (lease: ProgramLease, step: string) =>
    withStore(store =>
      store.putQuestion(lease, { step, prompt: `${step}?`, options: ['yes', 'no'], deferredName: `ask/${step}` })
    )

  const answer = (runId: string, value: string, question?: string) =>
    withOperations(operations =>
      operations.answer({
        runId,
        value,
        ...(question === undefined ? undefined : { question }),
        answeredByUserId: 'user-1',
        idempotencyKey: createId(),
        authorize: () => Effect.void
      })
    )

  it.live('answers the only open Question, needs a name or id among several, and changes nothing on a refusal', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(askIn(lease, 'first'))

      const waited = yield* run(
        withOperations(operations => operations.wait({ runId: admitted.id, until: 'attention', timeoutMillis: 5_000 }))
      )

      expect(waited).toMatchObject({ reason: 'question', questions: [{ stepKey: 'first' }] })
      expect(yield* failure(answer(admitted.id, 'maybe'))).toBe('answer_not_offered')
      expect((yield* run(withStore(store => store.waiting(admitted.id)))).map(waiting => waiting.name)).toEqual([
        'first'
      ])

      yield* run(askIn(lease, 'second'))
      expect(yield* failure(answer(admitted.id, 'yes'))).toBe('question_name_required')
      expect(yield* run(answer(admitted.id, 'yes', 'second'))).toMatchObject({ stepKey: 'second', status: 'answered' })
      // By id, as when two Questions share a name.
      const first = waited.questions[0]?.id ?? ''
      expect(yield* run(answer(admitted.id, 'no', first))).toMatchObject({ stepKey: 'first', answer: { value: 'no' } })
      expect(yield* failure(answer(admitted.id, 'no'))).toBe('question_not_open')
    })
  )

  it.live('publishes the Run’s changes to live subscribers of its Team', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(askIn(lease, 'publish'))
      yield* run(withStore(store => store.suspend(lease)))
      yield* run(answer(admitted.id, 'yes'))

      const published = yield* run(
        withDb(db =>
          db
            .select({ type: liveEvents.type, teamId: liveEvents.teamId, data: liveEvents.dataJson })
            .from(liveEvents)
            .where(and(eq(liveEvents.workspaceId, workspaceId), sql`${liveEvents.dataJson}->>'runId' = ${admitted.id}`))
            .orderBy(liveEvents.commitPosition)
        )
      )

      expect(published).toEqual([
        {
          type: 'dev.kitman.run.status.changed.v1',
          teamId,
          data: {
            kind: 'run',
            operation: 'status_changed',
            workspaceId,
            teamId,
            runId: admitted.id,
            status: 'running'
          }
        },
        expect.objectContaining({
          type: 'dev.kitman.run.step.changed.v1',
          data: expect.objectContaining({ stepKey: 'publish' })
        }),
        // Answering changes the Question and resolves its deferred in one transaction, which publishes the Run once.
        expect.objectContaining({
          type: 'dev.kitman.run.step.changed.v1',
          data: expect.objectContaining({ stepKey: 'ask/publish', operation: 'updated' })
        })
      ])
    })
  )

  it.live("publishes an agent's Question being asked and answered, so every open review queue sees it", () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const launched = yield* run(launchStep(lease, 'draft'))

      yield* run(withStore(store => store.suspend(lease)))

      const questionId = `${admitted.id}-agent-question`

      const stepChanges = withDb(db =>
        db
          .select({ type: liveEvents.type })
          .from(liveEvents)
          .where(
            and(
              eq(liveEvents.workspaceId, workspaceId),
              eq(liveEvents.type, 'dev.kitman.run.step.changed.v1'),
              sql`${liveEvents.dataJson}->>'runId' = ${admitted.id}`
            )
          )
      )

      const before = (yield* run(stepChanges)).length

      yield* run(
        withDb(db =>
          db.insert(questions).values({
            id: questionId,
            workspaceId,
            teamId,
            runId: admitted.id,
            stepKey: 'draft',
            waitId: `${admitted.id}-agent-wait`,
            prompt: 'Which branch?',
            stepAttemptId: launched.stepAttemptId,
            responderPolicyJson: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
            status: 'open'
          })
        )
      )

      const asked = (yield* run(stepChanges)).length

      yield* run(withDb(db => db.update(questions).set({ status: 'answered' }).where(eq(questions.id, questionId))))

      expect([asked - before, (yield* run(stepChanges)).length - asked]).toEqual([1, 1])
    })
  )

  it.live('publishes a stopped Run’s status, which stands for the Steps it cancels', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(launchStep(lease, 'build'))
      yield* run(withStore(store => store.suspend(lease)))

      const eventsOfRun = withDb(db =>
        db
          .select({ type: liveEvents.type, commitPosition: liveEvents.commitPosition, data: liveEvents.dataJson })
          .from(liveEvents)
          .where(and(eq(liveEvents.workspaceId, workspaceId), sql`${liveEvents.dataJson}->>'runId' = ${admitted.id}`))
          .orderBy(liveEvents.commitPosition)
      )

      const before = (yield* run(eventsOfRun)).length
      yield* run(withStore(store => store.stop(admitted.id)))

      // Stopping cancels the waiting Step in the transaction that cancels the Run.
      expect((yield* run(eventsOfRun)).slice(before)).toEqual([
        expect.objectContaining({
          type: 'dev.kitman.run.status.changed.v1',
          data: expect.objectContaining({ status: 'canceled' })
        })
      ])
    })
  )

  it.live('stops a Run while one of its Steps settles, each taking the Step and then the Run', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const { stepAttemptId } = yield* run(launchStep(lease, 'build'))
      yield* run(withStore(store => store.suspend(lease)))
      const settlerPid = yield* Deferred.make<number>()
      const stopWaits = yield* Deferred.make<void>()
      const ofRun = eq(runs.id, admitted.id)

      // What a settling Step does: lock its attempt, then its Run.
      const settling = yield* Effect.forkChild(
        run(
          withDb(db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const [backend] = yield* tx
                  .select({ pid: sql<number>`pg_backend_pid()` })
                  .from(runs)
                  .where(ofRun)

                yield* tx
                  .select({ id: stepAttempts.id })
                  .from(stepAttempts)
                  .where(eq(stepAttempts.id, stepAttemptId))
                  .for('update')
                yield* Deferred.succeed(settlerPid, backend?.pid ?? 0)
                yield* Deferred.await(stopWaits)
                yield* tx.execute(sql`set local lock_timeout = '500ms'`)
                yield* tx.select({ id: runs.id }).from(runs).where(ofRun).for('no key update')
              })
            )
          )
        )
      )

      const pid = yield* Deferred.await(settlerPid)
      const stopping = yield* Effect.forkChild(run(withStore(store => store.stop(admitted.id))))

      // The stop has reached the settling Step's lock, holding whatever it took first.
      yield* run(
        withDb(db =>
          db
            .select({
              blocked: sql<boolean>`exists (select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid)))`
            })
            .from(runs)
            .where(ofRun)
        )
      ).pipe(Effect.repeat({ until: ([row]) => row?.blocked === true, schedule: Schedule.spaced('20 millis') }))
      yield* Deferred.succeed(stopWaits, undefined)

      yield* Fiber.join(settling)
      yield* Fiber.join(stopping)

      expect(yield* run(withDb(db => db.select({ status: runs.status }).from(runs).where(ofRun)))).toEqual([
        { status: 'canceled' }
      ])
    })
  )

  it.live('launches a Step while its Run is stopped, each taking the Run and then the Work Unit', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const stopperPid = yield* Deferred.make<number>()
      const launchWaits = yield* Deferred.make<void>()
      const ofRun = eq(runs.id, admitted.id)

      // What stopping a Run does: lock the Run, then its Work Unit.
      const stopping = yield* Effect.forkChild(
        run(
          withDb(db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const [backend] = yield* tx
                  .select({ pid: sql<number>`pg_backend_pid()` })
                  .from(runs)
                  .where(ofRun)
                  .for('no key update')

                yield* Deferred.succeed(stopperPid, backend?.pid ?? 0)
                yield* Deferred.await(launchWaits)
                yield* tx.execute(sql`set local lock_timeout = '500ms'`)
                yield* tx
                  .select({ id: workUnits.id })
                  .from(workUnits)
                  .where(eq(workUnits.id, lease.workUnitId))
                  .for('update')
              })
            )
          )
        )
      )

      const pid = yield* Deferred.await(stopperPid)
      const launching = yield* Effect.forkChild(run(launchStep(lease, 'build')))

      // The launch has reached the stop's lock, holding whatever it took first.
      yield* run(
        withDb(db =>
          db
            .select({
              blocked: sql<boolean>`exists (select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid)))`
            })
            .from(runs)
            .where(ofRun)
        )
      ).pipe(Effect.repeat({ until: ([row]) => row?.blocked === true, schedule: Schedule.spaced('20 millis') }))
      yield* Deferred.succeed(launchWaits, undefined)

      yield* Fiber.join(stopping)
      yield* Fiber.join(launching)
    })
  )

  /**
   * Holds a parent Run as stopping it does, runs `settle` on its Child Run until that waits on the parent, then takes
   * the Child Run as the parent's stop goes on to; it times out if `settle` took the Child first.
   */
  const settlesChildWhileParentStops = (
    settle: (childRunId: string) => Effect.Effect<unknown, Error, ProgramRunStore>
  ) =>
    Effect.gen(function* () {
      const parent = yield* run(admit())
      const parentLease = leaseOf(yield* run(claimRun(parent.id)))

      const child = yield* run(
        withStore(store =>
          store.admitChild(parentLease, { step: 'child', loop: loopSlug, input: {}, deferredName: 'call/child' })
        )
      )

      yield* run(withStore(store => store.suspend(parentLease)))
      const stopperPid = yield* Deferred.make<number>()
      const childWaits = yield* Deferred.make<void>()

      const stopping = yield* Effect.forkChild(
        run(
          withDb(db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const [backend] = yield* tx
                  .select({ pid: sql<number>`pg_backend_pid()` })
                  .from(runs)
                  .where(eq(runs.id, parent.id))
                  .for('no key update')

                yield* Deferred.succeed(stopperPid, backend?.pid ?? 0)
                yield* Deferred.await(childWaits)
                yield* tx.execute(sql`set local lock_timeout = '500ms'`)
                yield* tx.select({ id: runs.id }).from(runs).where(eq(runs.id, child.runId)).for('no key update')
              })
            )
          )
        )
      )

      const pid = yield* Deferred.await(stopperPid)
      const settling = yield* Effect.forkChild(run(settle(child.runId)))

      yield* run(
        withDb(db =>
          db
            .select({
              blocked: sql<boolean>`exists (select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid)))`
            })
            .from(runs)
            .where(eq(runs.id, parent.id))
        )
      ).pipe(Effect.repeat({ until: ([row]) => row?.blocked === true, schedule: Schedule.spaced('20 millis') }))
      yield* Deferred.succeed(childWaits, undefined)

      yield* Fiber.join(stopping)
      yield* Fiber.join(settling)
    })

  it.live('stops a Child Run while its parent stops, each taking the parent and then the Child', () =>
    settlesChildWhileParentStops(childRunId => withStore(store => store.stop(childRunId)))
  )

  it.live('finishes a Child Run while its parent stops, each taking the parent and then the Child', () =>
    settlesChildWhileParentStops(childRunId =>
      Effect.gen(function* () {
        const childLease = leaseOf(yield* claimRun(childRunId))
        yield* withStore(store => store.finish(childLease, { status: 'completed', output: {} }))
      })
    )
  )

  it.live('answers a Question while its Run is stopped, each taking the Run and then the Question', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const question = yield* run(askIn(lease, 'confirm'))
      yield* run(withStore(store => store.suspend(lease)))
      const stopperPid = yield* Deferred.make<number>()
      const answerWaits = yield* Deferred.make<void>()
      const ofRun = eq(runs.id, admitted.id)

      // What stopping a Run does: lock the Run, then cancel its open Questions.
      const stopping = yield* Effect.forkChild(
        run(
          withDb(db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const [backend] = yield* tx
                  .select({ pid: sql<number>`pg_backend_pid()` })
                  .from(runs)
                  .where(ofRun)
                  .for('no key update')

                yield* Deferred.succeed(stopperPid, backend?.pid ?? 0)
                yield* Deferred.await(answerWaits)
                yield* tx.execute(sql`set local lock_timeout = '500ms'`)
                yield* tx
                  .select({ id: questions.id })
                  .from(questions)
                  .where(eq(questions.id, question.id))
                  .for('update')
              })
            )
          )
        )
      )

      const pid = yield* Deferred.await(stopperPid)

      const answering = yield* Effect.forkChild(
        run(
          withStore(store =>
            store.answerQuestion({
              questionId: question.id,
              value: 'yes',
              answeredByUserId: 'user-1',
              idempotencyKey: createId()
            })
          )
        )
      )

      yield* run(
        withDb(db =>
          db
            .select({
              blocked: sql<boolean>`exists (select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid)))`
            })
            .from(runs)
            .where(ofRun)
        )
      ).pipe(Effect.repeat({ until: ([row]) => row?.blocked === true, schedule: Schedule.spaced('20 millis') }))
      yield* Deferred.succeed(answerWaits, undefined)

      yield* Fiber.join(stopping)
      yield* Fiber.join(answering)
    })
  )

  it.live('resumes a stopped Run on its digest, retrying unfinished Steps and repeating no finished one', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const done = yield* run(launchStep(lease, 'done'))
      yield* run(launchStep(lease, 'open'))
      yield* run(askIn(lease, 'confirm'))

      const child = yield* run(
        withStore(store =>
          store.admitChild(lease, { step: 'child', loop: loopSlug, input: {}, deferredName: 'call/child' })
        )
      )

      yield* run(withStore(store => store.suspend(lease)))
      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ submittedOutputJson: { ok: true } })
            .where(eq(stepAttempts.id, done.stepAttemptId))
        )
      )

      const claimedDone = yield* run(
        Effect.gen(function* () {
          for (let tries = 0; tries < 20; tries++) {
            const claimed = yield* claimStepOf(admitted.id)

            if (claimed.attempt.id === done.stepAttemptId) return claimed
            yield* withStore(store => store.releaseAgentStep(stepLease(claimed)))
          }

          return yield* Effect.die('done Step not claimed')
        })
      )

      yield* run(withStore(store => store.completeAgentStep(stepLease(claimedDone), { status: 'completed' })))

      const stopWait = withOperations(operations =>
        operations.wait({ runId: admitted.id, until: 'finished', timeoutMillis: 5_000 })
      )

      yield* run(withStore(store => store.stop(admitted.id)))
      expect((yield* run(stopWait)).reason).toBe('stopped')

      expect(yield* run(withOperations(operations => operations.actions(admitted.id)))).toEqual([
        { id: 'resume', kind: 'resume', title: 'Resume the Run' }
      ])

      const resumed = yield* run(
        withOperations(operations =>
          operations.action({ runId: admitted.id, actionId: 'resume', actor, requestedByUserId: 'user-1' })
        )
      )

      expect(resumed.run).toMatchObject({ status: 'running', loopDigest: digest })

      const shown = yield* run(withOperations(operations => operations.show(admitted.id)))

      expect(shown.steps).toEqual([
        expect.objectContaining({
          name: 'done',
          status: 'completed',
          startedAt: expect.any(String),
          completedAt: expect.any(String),
          output: { ok: true },
          attempts: [expect.objectContaining({ attempt: 1, status: 'completed' })]
        }),
        {
          name: 'open',
          status: 'waiting',
          startedAt: expect.any(String),
          attempts: [
            expect.objectContaining({ attempt: 1, status: 'canceled' }),
            expect.objectContaining({ attempt: 2, status: 'waiting' })
          ]
        }
      ])
      expect(shown.questions).toEqual([expect.objectContaining({ stepKey: 'confirm', status: 'open' })])
      expect(shown.children).toEqual([
        { runId: child.runId, name: 'child', status: 'running', createdAt: expect.any(String) }
      ])
      expect(shown.activities).toEqual([])
      expect(shown.events).toEqual([])
      expect(
        shown.waiting
          .filter(waiting => waiting.kind !== 'queue')
          .map(waiting => waiting.kind)
          .sort()
      ).toEqual(['child', 'question', 'step'])

      const resumedLease = yield* run(claimRun(admitted.id))

      expect(resumedLease.journal.deferreds).toEqual({ 'agent_work/done': journalSuccess({ ok: true }) })
      expect(yield* failure(withOperations(operations => operations.resume(admitted.id)))).toBe('run_not_resumable')
    })
  )

  it.live('offers the Loop’s follow-ups on a settled Run and starts one with its Input, on its branch and head', () =>
    Effect.gen(function* () {
      const previewed = yield* run(
        withOperations(operations =>
          operations.preview({
            workspaceId,
            loop: greeterSlug,
            words: 'Grace',
            context: { repoBindingId: `${id}-repo` },
            authorize: () => Effect.void
          })
        )
      )

      expect(previewed).toMatchObject({
        loop: { id: greeterSlug },
        input: { name: 'Grace' },
        missing: [],
        teamId,
        inferred: { repoBindingId: `${id}-repo` }
      })
      expect(yield* run(withDb(db => programLoops(db, { workspaceId, teamId })))).toContainEqual(
        expect.objectContaining({ id: greeterSlug, layer: 'workspace', digest: greeterDigest })
      )

      const started = yield* run(start('Grace', { teamId }))

      expect(yield* run(withOperations(operations => operations.actions(started.run.id)))).toEqual([
        { id: 'stop', kind: 'stop', title: 'Stop the Run' },
        { id: 'pause', kind: 'pause', title: 'Pause the Run' }
      ])

      const lease = leaseOf(yield* run(claimRun(started.run.id)))

      yield* run(withDb(db => db.update(runs).set({ headRevision: 'greeted-head' }).where(eq(runs.id, started.run.id))))
      yield* run(withStore(store => store.finish(lease, { status: 'completed', output: { greeting: 'hi' } })))

      expect(
        (yield* run(withOperations(operations => operations.actions(started.run.id)))).map(action => action.id)
      ).toEqual(['follow-up', 'retry'])

      const followed = yield* run(
        withOperations(operations =>
          operations.action({ runId: started.run.id, actionId: 'follow-up', actor, requestedByUserId: 'user-1' })
        )
      )

      expect(followed.run).toMatchObject({ teamId, taskId: started.task?.id, status: 'running' })

      const [greeted, follow] = yield* run(
        withDb(db =>
          Effect.all([
            db.select().from(runs).where(eq(runs.id, started.run.id)),
            db.select().from(runs).where(eq(runs.id, followed.run.id))
          ]).pipe(Effect.map(([[first], [second]]) => [first, second] as const))
        )
      )

      expect(follow).toMatchObject({
        inputJson: { name: 'Grace', revision: 'greeted-head', branch: greeted?.branch },
        baseBranch: greeted?.branch,
        headRevision: 'greeted-head'
      })
      expect(
        yield* failure(
          withOperations(operations =>
            operations.action({ runId: started.run.id, actionId: 'resume', actor, requestedByUserId: 'user-1' })
          )
        )
      ).toBe('action_not_offered')
      expect(
        (yield* run(
          withOperations(operations => operations.list({ workspaceId: started.run.workspaceId, teamId }))
        )).items.map(listed => listed.run.id)
      ).toContain(started.run.id)
    })
  )

  it.live('refuses an offer of a Run whose Task moved to a private Team the person is not in', () =>
    Effect.gen(function* () {
      const started = yield* run(start('Grace', { teamId }))
      const taskId = started.task?.id ?? (yield* Effect.die('greeter has no Task'))
      const hidden = `${id}-offer-hidden`

      const lease = leaseOf(yield* run(claimRun(started.run.id)))

      yield* run(withStore(store => store.finish(lease, { status: 'completed', output: { greeting: 'hi' } })))
      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            const now = toDate(wallClockMillis())

            yield* db.insert(teams).values({
              id: hidden,
              organizationId: workspaceId,
              name: 'Hidden',
              visibility: 'private',
              createdAt: now,
              updatedAt: now
            })
            yield* seedTeam(db, { workspaceId, teamId: hidden, key: 'HID' })
            yield* db
              .update(tasks)
              .set({ teamId: hidden, stateId: seededStateId(hidden, 'In Review') })
              .where(eq(tasks.id, taskId))
          })
        )
      )

      expect(
        yield* failure(
          withOperations(operations =>
            operations.action({ runId: started.run.id, actionId: 'follow-up', actor, requestedByUserId: 'user-1' })
          ).pipe(Effect.provideService(TeamReader, { person: 'user-1' }))
        )
      ).toBe('not_found')
    })
  )

  it.live('starts a follow-up of a Run that never pushed its branch from that Run’s base branch instead', () =>
    Effect.gen(function* () {
      const failed = (unpushed: Partial<typeof runs.$inferInsert>) =>
        Effect.gen(function* () {
          const started = yield* start('Grace', { teamId })

          const lease = yield* Effect.map(claimRun(started.run.id), leaseOf)

          yield* withDb(db => db.update(runs).set(unpushed).where(eq(runs.id, started.run.id)))
          yield* withStore(store =>
            store.finish(lease, { status: 'failed', failureSummary: 'the agent exited at once' })
          )

          const [row] = yield* withDb(db => db.select().from(runs).where(eq(runs.id, started.run.id)))

          return row ?? (yield* Effect.die('failed Run gone'))
        })

      const followUpOf = (unpushed: Partial<typeof runs.$inferInsert>) =>
        Effect.gen(function* () {
          const from = yield* failed(unpushed)

          const followed = yield* withOperations(operations =>
            operations.action({ runId: from.id, actionId: 'follow-up', actor, requestedByUserId: 'user-1' })
          )

          const [follow] = yield* withDb(db => db.select().from(runs).where(eq(runs.id, followed.run.id)))

          yield* withStore(store => store.stop(followed.run.id))

          return follow
        })

      expect(yield* run(followUpOf({ baseBranch: 'main' }))).toMatchObject({
        inputJson: { name: 'Grace', branch: 'main' },
        baseBranch: 'main',
        headRevision: null
      })

      const onDefault = yield* run(followUpOf({ baseBranch: null }))

      expect(onDefault).toMatchObject({ baseBranch: null, headRevision: null })
      expect(onDefault?.inputJson).not.toHaveProperty('branch')

      // Its head is the revision it was asked to start from, so it never pushed either.
      expect(
        yield* run(
          followUpOf({ baseBranch: 'main', inputJson: { name: 'Grace', revision: 'asked' }, headRevision: 'asked' })
        )
      ).toMatchObject({
        inputJson: { name: 'Grace', branch: 'main', revision: 'asked' },
        baseBranch: 'main',
        headRevision: 'asked'
      })

      // A retry of a Run that never pushed took that Run's branch as its base; its own retry skips back past it.
      const unpushed = yield* run(failed({ baseBranch: 'main' }))

      expect(
        yield* run(followUpOf({ baseBranch: unpushed.branch, inputJson: { name: 'Grace', branch: unpushed.branch } }))
      ).toMatchObject({ inputJson: { name: 'Grace', branch: 'main' }, baseBranch: 'main', headRevision: null })

      // A field the Run took from an Input Default is resolved for the follow-up afresh, not carried as its own.
      const followUpDefault = (values: JsonObject) =>
        withDb(db =>
          updateInputDefault(db, { workspaceId, teamId }, { loop: followUpSlug, values, clear: true, userId: 'user-1' })
        )

      yield* run(followUpDefault({ name: 'Team' }))

      const resolvedAfresh = yield* run(
        followUpOf({ baseBranch: 'main', inputSourcesJson: [{ field: 'name', layer: 'team', when: 'greeted' }] })
      )

      yield* run(followUpDefault({}))

      expect(resolvedAfresh?.inputJson).toMatchObject({ name: 'Team' })
    })
  )

  it.live('offers a follow-up built from the Output only when the Output has it, and starts it with that Input', () =>
    Effect.gen(function* () {
      const started = yield* run(start('Grace', { teamId }))

      const lease = leaseOf(yield* run(claimRun(started.run.id)))

      yield* run(
        withStore(store =>
          store.finish(lease, {
            status: 'completed',
            output: { greeting: 'hi', next: { name: 'Ada', mood: 'shy', branch: 'main' } }
          })
        )
      )

      expect(
        (yield* run(withOperations(operations => operations.actions(started.run.id)))).map(action => action.id)
      ).toEqual(['follow-up', 'retry', 'greet-next'])

      const greeted = yield* run(
        withOperations(operations =>
          operations.action({ runId: started.run.id, actionId: 'greet-next', actor, requestedByUserId: 'user-1' })
        )
      )

      const [next] = yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, greeted.run.id))))

      // The Output's fields the offered Loop declares win over the Run's own Input and branch; the rest are left out.
      expect(next?.inputJson).toMatchObject({ name: 'Ada', branch: 'main' })
      expect(next?.inputJson).not.toHaveProperty('mood')
    })
  )

  it.live('admits a retry of a failed Child Run under its parent only while that parent awaits it', () =>
    Effect.gen(function* () {
      const claimedLease = (runId: string) => Effect.map(claimRun(runId), leaseOf)

      const parent = yield* run(start('Ada', { teamId }))
      const parentLease = yield* run(claimedLease(parent.run.id))

      const failedChild = (name: string, step: string) =>
        Effect.gen(function* () {
          const child = yield* run(start(name, { teamId }))

          yield* run(
            withDb(db =>
              db
                .update(runs)
                .set({ parentRunId: parent.run.id, parentDeferredName: step })
                .where(eq(runs.id, child.run.id))
            )
          )
          yield* run(
            Effect.flatMap(claimedLease(child.run.id), lease =>
              withStore(store =>
                store.finish(lease, { status: 'failed', failureSummary: 'the Runner lost its workspace' })
              )
            )
          )

          return child.run.id
        })

      const retry = (from: string) =>
        withOperations(operations =>
          operations.action({ runId: from, actionId: 'retry', actor, requestedByUserId: 'user-1' })
        )

      const placed = (runId: string) =>
        run(
          withDb(db =>
            db
              .select({ parentRunId: runs.parentRunId, parentDeferredName: runs.parentDeferredName })
              .from(runs)
              .where(eq(runs.id, runId))
          )
        ).pipe(Effect.map(([row]) => row))

      // What `childRetried` journals when the parent starts awaiting a retry.
      const awaits = (name: string) =>
        run(withStore(store => store.recordActivity(parentLease, { name, attempt: 1, exit: journalSuccess(null) })))

      const awaited = (name: string) =>
        run(
          withDb(db =>
            db
              .select()
              .from(runJournalDeferreds)
              .where(and(eq(runJournalDeferreds.runId, parent.run.id), eq(runJournalDeferreds.name, name)))
          )
        ).pipe(Effect.map(([row]) => row))

      const stopped = (runId: string) => run(withStore(store => store.stop(runId)))
      const greeted = yield* failedChild('Grace', 'call/greet')
      const awaitedAs = `call/greet/retry:${greeted}`

      // A parent that does not await a retry, such as one no Loop of it races, leaves it a Run of its own.
      const unawaited = yield* run(retry(greeted))

      expect(yield* placed(unawaited.run.id)).toEqual({ parentRunId: null, parentDeferredName: null })
      yield* stopped(unawaited.run.id)

      yield* awaits(awaitedAs)

      const retried = yield* run(retry(greeted))

      expect(yield* placed(retried.run.id)).toEqual({ parentRunId: parent.run.id, parentDeferredName: awaitedAs })

      yield* run(
        Effect.flatMap(claimedLease(retried.run.id), lease =>
          withStore(store => store.finish(lease, { status: 'completed', output: { greeting: 'hi again' } }))
        )
      )

      expect((yield* awaited(awaitedAs))?.exitJson).toEqual(journalSuccess({ greeting: 'hi again' }))

      // The parent has its retry, so another one runs on its own.
      const again = yield* run(retry(greeted))

      expect(yield* placed(again.run.id)).toEqual({ parentRunId: null, parentDeferredName: null })
      yield* stopped(again.run.id)

      // A parent whose `call` follows retries has one before it awaits it, as a plan does while the rest of a wave builds.
      const waved = yield* failedChild('Barbara', 'call/greet-wave')

      yield* awaits(retriesFollowed('greet-wave'))

      const early = yield* run(retry(waved))

      expect(yield* placed(early.run.id)).toEqual({
        parentRunId: parent.run.id,
        parentDeferredName: `call/greet-wave/retry:${waved}`
      })

      yield* run(
        Effect.flatMap(claimedLease(early.run.id), lease =>
          withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'the tests never passed' }))
        )
      )

      // So is a retry of that retry, as the parent asks again with the retry that failed.
      const retriedAgain = yield* run(retry(early.run.id))

      expect(yield* placed(retriedAgain.run.id)).toEqual({
        parentRunId: parent.run.id,
        parentDeferredName: `call/greet-wave/retry:${early.run.id}`
      })
      yield* stopped(retriedAgain.run.id)

      // Once the parent stops awaiting a retry, a later one runs on its own.
      const next = yield* failedChild('Linus', 'call/greet-next')
      const dropped = `call/greet-next/retry:${next}`

      yield* awaits(dropped)
      yield* run(withStore(store => store.stopLaunches(parentLease, { step: 'dropped', deferredNames: [dropped] })))

      expect((yield* awaited(dropped))?.exitJson).toEqual(
        journalFailure(
          JournalChildFailed.make({
            step: `greet-next/retry:${next}`,
            loop: greeterSlug,
            reason: 'Its "dropped" stopped awaiting a retry'
          })
        )
      )

      // A Run lets go only of retries of its own Child Runs, so it learns nothing of another Run.
      const other = yield* run(start('Mallory', { teamId }))

      yield* run(withDb(db => db.update(runs).set({ loopId: 'private-loop' }).where(eq(runs.id, other.run.id))))

      const foreign = `call/greet-other/retry:${other.run.id}`

      yield* run(withStore(store => store.stopLaunches(parentLease, { step: 'dropped', deferredNames: [foreign] })))

      expect((yield* awaited(foreign))?.exitJson).toEqual(
        journalFailure(
          JournalChildFailed.make({
            step: `greet-other/retry:${other.run.id}`,
            loop: parent.run.loopId,
            reason: 'Its "dropped" stopped awaiting a retry'
          })
        )
      )
      yield* stopped(other.run.id)

      const late = yield* run(retry(next))

      expect(yield* placed(late.run.id)).toEqual({ parentRunId: null, parentDeferredName: null })
      yield* stopped(late.run.id)

      // Once its parent settled, nothing awaits a retry, so it starts on its own.
      const settledNext = yield* failedChild('Ken', 'call/greet-last')

      yield* awaits(`call/greet-last/retry:${settledNext}`)
      yield* stopped(parent.run.id)

      const detached = yield* run(retry(settledNext))

      expect(yield* placed(detached.run.id)).toEqual({ parentRunId: null, parentDeferredName: null })
      yield* stopped(detached.run.id)
    })
  )

  it.live('offers one follow-up per object of an Output array, titled by each, and starts the one picked', () =>
    Effect.gen(function* () {
      const started = yield* run(start('Linus', { teamId }))

      const lease = leaseOf(yield* run(claimRun(started.run.id)))

      yield* run(
        withStore(store =>
          store.finish(lease, {
            status: 'completed',
            output: {
              greeting: 'hi',
              next: [{ name: 'Ada', title: 'Greet Ada' }, 'not an object', { name: 'Grace', branch: 'main' }]
            }
          })
        )
      )

      expect(yield* run(withOperations(operations => operations.actions(started.run.id)))).toEqual([
        { id: 'follow-up', title: 'Follow up', kind: 'offer', loop: followUpSlug },
        { id: 'retry', title: 'Retry', kind: 'offer', loop: greeterSlug },
        { id: 'greet-next:1', title: 'Greet Ada', kind: 'offer', loop: followUpSlug },
        { id: 'greet-next:3', title: 'Greet the next one', kind: 'offer', loop: followUpSlug }
      ])

      const greeted = yield* run(
        withOperations(operations =>
          operations.action({ runId: started.run.id, actionId: 'greet-next:3', actor, requestedByUserId: 'user-1' })
        )
      )

      const [next] = yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, greeted.run.id))))

      expect(next?.inputJson).toMatchObject({ name: 'Grace', branch: 'main' })

      const unoffered = yield* run(
        Effect.flip(
          withOperations(operations =>
            operations.action({ runId: started.run.id, actionId: 'greet-next', actor, requestedByUserId: 'user-1' })
          )
        )
      )

      expect(unoffered).toMatchObject({ code: 'action_not_offered' })
    })
  )

  const steer = (runId: string, text: string, idempotencyKey: string = createId()) =>
    withOperations(operations =>
      operations.steer({ runId, text, sender: { actorType: 'human', actorId: 'user-1' }, idempotencyKey })
    )

  const steersOf = (runId: string) =>
    withOperations(operations => operations.show(runId)).pipe(
      Effect.map(shown => shown.steers.map(({ text, delivery, step }) => ({ text, delivery, step })))
    )

  it.live('queues a steer while no agent Session is live, and delivers it with the next agent Step', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      expect(yield* run(steer(admitted.id, 'Keep the public API unchanged'))).toMatchObject({
        target: 'next_step',
        steer: { text: 'Keep the public API unchanged', delivery: 'queued' }
      })

      yield* run(launchStep(lease, 'draft'))
      yield* run(withStore(store => store.suspend(lease)))
      const claimed = yield* run(claimStepOf(admitted.id))

      expect(claimed.steering).toEqual(['Keep the public API unchanged'])
      expect(yield* run(steersOf(admitted.id))).toEqual([
        { text: 'Keep the public API unchanged', delivery: 'delivered', step: 'draft' }
      ])
    })
  )

  it.live('gives a steer again to a claim asked again, and to the next claim of a Step given back unstarted', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const text = 'Keep the public API unchanged'
      yield* run(steer(admitted.id, text))
      yield* run(launchStep(lease, 'draft'))
      yield* run(withStore(store => store.suspend(lease)))

      const first = yield* run(claimStepOf(admitted.id))

      const askedAgain = yield* run(claimStep({ idempotencyKey: first.unit.claimIdempotencyKey ?? '' }))

      expect(askedAgain?.unit.leaseId).toBe(first.unit.leaseId)
      expect(askedAgain?.steering).toEqual([text])

      yield* run(withStore(store => store.releaseUnstarted(stepLease(first), 'agent_step')))

      expect(yield* run(steersOf(admitted.id))).toEqual([{ text, delivery: 'queued' }])
      expect((yield* run(claimStepOf(admitted.id))).steering).toEqual([text])
      expect(yield* run(steersOf(admitted.id))).toEqual([{ text, delivery: 'delivered', step: 'draft' }])
    })
  )

  it.live(
    'wakes a wait that lists a steer among its Events when no agent Session is live, and keeps the steer queued',
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const now = toDate(wallClockMillis())

        const waitOn = (step: string, or?: readonly { readonly event: string }[]) =>
          withStore(store =>
            store.awaitEvent(lease, {
              step,
              deferredName: `wait_for/${step}`,
              event: 'change_request.closed',
              filter: { merged: true, targetBranch: 'main' },
              ...(or === undefined ? undefined : { or }),
              startedAt: now,
              timeoutAt: toDate(now.getTime() + 600_000)
            })
          )

        yield* run(waitOn('target-moved', [{ event: 'run.steered' }]))
        yield* run(waitOn('approved'))
        yield* run(withStore(store => store.suspend(lease)))

        const sent = yield* run(steer(admitted.id, 'The red is only timeouts; check main again'))

        expect(sent).toMatchObject({ target: 'next_step', steer: { delivery: 'queued' } })
        expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({
          'wait_for/target-moved': journalSuccess({ type: 'run.steered', payload: { steerId: sent.steer.id } })
        })
        expect(yield* run(steersOf(admitted.id))).toEqual([
          { text: 'The red is only timeouts; check main again', delivery: 'queued' }
        ])
      })
  )

  it.live(
    "wakes a wait at once on a steer queued since its steer alternative's since, and not on one from before",
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const before = toDate(wallClockMillis() - 1_000)
        const sent = yield* run(steer(admitted.id, 'Check main again'))
        const after = toDate(wallClockMillis() + 1_000)

        const waitOn = (step: string, since: Date) =>
          withStore(store =>
            store.awaitEvent(lease, {
              step,
              deferredName: `wait_for/${step}`,
              event: 'change_request.closed',
              filter: { merged: true, targetBranch: 'main' },
              or: [{ event: 'run.steered', since: since.toISOString() }],
              startedAt: after,
              timeoutAt: toDate(after.getTime() + 600_000)
            })
          )

        yield* run(waitOn('target-moved', before))
        yield* run(waitOn('acted-on', after))

        expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({
          'wait_for/target-moved': journalSuccess({ type: 'run.steered', payload: { steerId: sent.steer.id } })
        })
      })
  )

  it.live(
    'wakes a nextEvents read that asked for steered on a steer, says steered while one waits, and leaves a read that did not ask waiting',
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))

        const read = (readLease: ProgramLease, step: string, steered?: true) =>
          withStore(store =>
            store.readEvents(readLease, {
              step,
              types: [runQuestionAskedEvent],
              correlate: { runId: admitted.id },
              after: 0,
              ...(steered === undefined ? undefined : { steered }),
              wait: { deferredName: `next_events/${step}` }
            })
          )

        expect(yield* run(read(lease, 'steered', true))).toEqual({ events: [], cursor: 0, waiting: true })
        expect(yield* run(read(lease, 'unsteered'))).toEqual({ events: [], cursor: 0, waiting: true })
        yield* run(withStore(store => store.suspend(lease)))

        const sent = yield* run(steer(admitted.id, 'Answer both Questions now'))

        expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({
          'next_events/steered': journalSuccess({ type: 'run.steered', payload: { steerId: sent.steer.id } })
        })
        expect(yield* run(steersOf(admitted.id))).toEqual([{ text: 'Answer both Questions now', delivery: 'queued' }])

        const again = leaseOf(yield* run(claimRun(admitted.id)))

        expect(yield* run(read(again, 'steered-again', true))).toEqual({ events: [], cursor: 0, steered: true })
      })
  )

  /** A parent Run with Child Runs, each on `branch` of `repoBindingId` unless its entry names another branch. */
  const onBranches = (children: readonly { readonly step: string; readonly branch?: string }[]) =>
    Effect.gen(function* () {
      const parent = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(parent.id)))

      const admitted = yield* Effect.forEach(children, child =>
        run(
          withStore(store =>
            store.admitChild(lease, { step: child.step, loop: loopSlug, input: {}, deferredName: `call/${child.step}` })
          )
        )
      )

      yield* run(withStore(store => store.suspend(lease)))
      const branch = `kit-358/${createId()}`
      const repoBindingId = `${id}-repo`

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db.update(runs).set({ repoBindingId, branch }).where(eq(runs.id, parent.id))

            for (const [index, child] of children.entries())
              yield* db
                .update(runs)
                .set({ repoBindingId, branch: child.branch ?? branch })
                .where(eq(runs.id, admitted[index]?.runId ?? ''))
          })
        )
      )

      return { parent, children: admitted.map(child => child.runId), branch, repoBindingId }
    })

  /** Starts an agent Step on a Child Run with the checkout given, and claims it as a Runner would. */
  const stepOn = (runId: string, step: string, checkout: 'read' | 'write') =>
    Effect.gen(function* () {
      const lease = leaseOf(yield* run(claimRun(runId)))
      yield* run(launchStep(lease, step))
      const [row] = yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, runId))))

      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ checkout, repoBindingId: row?.repoBindingId ?? null, branch: row?.branch ?? null })
            .where(eq(stepAttempts.runId, runId))
        )
      )

      yield* run(withStore(store => store.suspend(lease)))

      return yield* run(claimStepOf(runId))
    })

  it.live(
    'hands a note queued for a branch’s writers only to a Step below that writes the branch, never a read Step or another branch’s',
    () =>
      Effect.gen(function* () {
        const { parent, children } = yield* onBranches([
          { step: 'review' },
          { step: 'other', branch: `kit-358/${createId()}` },
          { step: 'fix' }
        ])

        const [reviewer, other, fixer] = children

        yield* run(
          withOperations(operations =>
            operations.steerBranchWriters({
              runId: parent.id,
              parts: ['Fix the review comments, part one', 'Part two'],
              sender: { actorType: 'human', actorId: 'user-1' },
              idempotencyKey: createId()
            })
          )
        )

        expect((yield* stepOn(reviewer ?? '', 'review', 'read')).steering).toEqual([])
        expect((yield* stepOn(other ?? '', 'other', 'write')).steering).toEqual([])
        expect((yield* stepOn(fixer ?? '', 'fix', 'write')).steering).toEqual([
          'Fix the review comments, part one',
          'Part two'
        ])
      })
  )

  it.live(
    'sends a request for changes to a live Session writing its branch, else the topmost Run on the branch, else starts from its writer',
    () =>
      Effect.gen(function* () {
        const { parent, children, branch, repoBindingId } = yield* onBranches([
          { step: 'other', branch: `kit-358/${createId()}` },
          { step: 'fix' }
        ])

        const [other, fixer] = children
        const changeRequestId = `${id}-cr-${createId()}`
        const now = toDate(wallClockMillis())

        yield* run(
          withDb(db =>
            db.insert(changeRequests).values({
              id: changeRequestId,
              workspaceId,
              teamId,
              repoBindingId,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: repositoryOwner,
              repositoryName: 'platform',
              providerRepositoryId: 'platform',
              url: 'https://gitlab.com/acme/platform/-/merge_requests/358',
              externalId: '358',
              title: 'KIT-358',
              sourceBranch: branch,
              targetBranch: 'master',
              status: 'open',
              lastObservedAt: now,
              createdByActorType: 'agent',
              createdByActorId: `run:${parent.id}`,
              createdAt: now,
              updatedAt: now
            })
          )
        )

        const recipient = () => run(withOperations(operations => operations.reviewRecipient(changeRequestId)))

        yield* stepOn(other ?? '', 'other', 'write')
        expect(yield* recipient()).toEqual({ kind: 'working', runId: parent.id })

        const fixing = yield* stepOn(fixer ?? '', 'fix', 'write')
        expect(yield* recipient()).toEqual({ kind: 'working', runId: fixer, stepAttemptId: fixing.attempt.id })

        yield* run(
          withDb(db =>
            db
              .update(runs)
              .set({ status: 'completed' })
              .where(inArray(runs.id, [parent.id, ...children]))
          )
        )

        expect(yield* recipient()).toEqual({
          kind: 'none',
          reason: `The ${loopSlug} Loop that wrote this ChangeRequest cannot work on an open ChangeRequest, so no Run can be started on it`
        })

        yield* run(
          withDb(db =>
            db
              .update(runs)
              .set({
                loopId: changeRequestLoopSlug,
                inputJson: { words: 'Show given-up deliveries', continuing: { changeRequestId: 'earlier' } }
              })
              .where(eq(runs.id, parent.id))
          )
        )

        expect(yield* recipient()).toEqual({
          kind: 'settled',
          writer: {
            id: parent.id,
            workspaceId,
            teamId,
            loopId: changeRequestLoopSlug,
            repoBindingId,
            input: { words: 'Show given-up deliveries' },
            ...(parent.taskId === undefined ? undefined : { taskId: parent.taskId })
          }
        })

        for (const chosenByAnother of [
          { inputSourcesJson: [{ field: 'words', layer: 'team' as const }] },
          { inputSourcesJson: null, triggerJson: sql`${runs.triggerJson} #- '{metadata,inputGivenBy}'` }
        ]) {
          yield* run(withDb(db => db.update(runs).set(chosenByAnother).where(eq(runs.id, parent.id))))
          expect(yield* recipient()).toMatchObject({ kind: 'settled', writer: { inputNotTheirs: true } })
        }

        const goneLoop = `gone-${createId()}`

        yield* run(withDb(db => db.update(runs).set({ loopId: goneLoop }).where(eq(runs.id, parent.id))))

        expect(yield* recipient()).toEqual({
          kind: 'none',
          reason: `The ${goneLoop} Loop that wrote this ChangeRequest no longer resolves, so no Run can be started on it`
        })
      })
  )

  it.live('keeps a steer queued past a base sync, which only merges, for the Step that works on the change', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      yield* run(steer(admitted.id, 'Keep the public API unchanged'))
      yield* run(launchStep(lease, 'sync:1', 'sync/sync:1'))
      yield* run(withStore(store => store.suspend(lease)))

      expect((yield* run(claimStepOf(admitted.id))).steering).toEqual([])
      expect(yield* run(steersOf(admitted.id))).toEqual([
        { text: 'Keep the public API unchanged', delivery: 'queued', step: undefined }
      ])
    })
  )

  it.live('keeps a steer sent to a live applyChange Session for the next Step, even one that names it', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(launchStep(lease, 'apply', 'apply/apply'))
      yield* run(withStore(store => store.suspend(lease)))
      const claimed = yield* run(claimStepOf(admitted.id))

      for (const stepAttemptId of [undefined, claimed.attempt.id])
        expect(
          yield* run(
            withOperations(operations =>
              operations.steer({
                runId: admitted.id,
                ...(stepAttemptId === undefined ? undefined : { stepAttemptId }),
                text: 'Keep the public API unchanged',
                sender: { actorType: 'human', actorId: 'user-1' },
                idempotencyKey: createId()
              })
            )
          )
        ).toMatchObject({ target: 'next_step', steer: { delivery: 'queued' } })

      expect(yield* run(withStore(store => store.pendingSteers(claimed.attempt.id)))).toEqual([])
    })
  )

  it.live(
    'keeps steers from a Step launched to leave them, queued before it or sent while it is live, for the next',
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))

        yield* run(steer(admitted.id, 'Park nothing this week'))
        yield* run(launchStep(lease, 'write', undefined, { steers: 'leave' }))
        yield* run(withStore(store => store.suspend(lease)))
        const writing = yield* run(claimStepOf(admitted.id))

        expect(writing.steering).toEqual([])
        expect(yield* run(steer(admitted.id, 'Ask me first'))).toMatchObject({ target: 'next_step' })
        expect(yield* run(withStore(store => store.pendingSteers(writing.attempt.id)))).toEqual([])

        yield* run(withStore(store => store.completeAgentStep(stepLease(writing), { status: 'completed' })))
        const resumed = leaseOf(yield* run(claimRun(admitted.id)))

        yield* run(launchStep(resumed, 'steered'))
        yield* run(withStore(store => store.suspend(resumed)))

        expect((yield* run(claimStepOf(admitted.id))).steering).toEqual(['Park nothing this week', 'Ask me first'])
      })
  )

  it.live('draws a base sync as an agent Step, ended when its agent is', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const drawn = run(
        Effect.flatMap(RunOperations, operations =>
          Effect.map(operations.show(admitted.id), ({ graph }) =>
            graph.columns
              .flat()
              .map(node => [
                node.id,
                node.name,
                node.kind,
                node.status,
                node.endedAt !== undefined,
                node.attempts.length
              ])
          )
        )
      )

      yield* run(launchStep(lease, 'sync:1', 'sync/sync:1'))
      yield* run(
        withStore(store => store.recordActivity(lease, { name: 'sync/sync:1', attempt: 1, exit: journalSuccess(null) }))
      )
      yield* run(withStore(store => store.suspend(lease)))
      expect(yield* drawn).toEqual([['sync/sync:1', 'sync:1', 'agent', 'queued', false, 1]])

      const claimed = yield* run(claimStepOf(admitted.id))

      expect(yield* drawn).toEqual([['sync/sync:1', 'sync:1', 'agent', 'running', false, 1]])

      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ submittedOutputJson: { status: 'up_to_date' } })
            .where(eq(stepAttempts.id, claimed.attempt.id))
        )
      )
      yield* run(withStore(store => store.completeAgentStep(stepLease(claimed), { status: 'completed' })))
      expect(yield* drawn).toEqual([['sync/sync:1', 'sync:1', 'agent', 'succeeded', true, 1]])
    })
  )

  it.live('addresses a steer to the live Session, and records what its Runner reports', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(launchStep(lease, 'build'))
      yield* run(withStore(store => store.suspend(lease)))
      const claimed = yield* run(claimStepOf(admitted.id))
      const sent = yield* run(steer(admitted.id, 'Use the existing parser'))

      expect(sent).toMatchObject({ target: 'session', steer: { delivery: 'queued', step: 'build' } })
      expect(yield* run(withStore(store => store.pendingSteers(claimed.attempt.id)))).toEqual([
        { messageId: sent.steer.id, text: 'Use the existing parser' }
      ])

      yield* run(
        withStore(store =>
          store.recordSteerDelivery({ stepAttemptId: claimed.attempt.id, messageId: sent.steer.id, delivered: true })
        )
      )
      expect(yield* run(withStore(store => store.pendingSteers(claimed.attempt.id)))).toEqual([])

      // The Session ends before the next one reaches it.
      yield* run(steer(admitted.id, 'Also update the docs'))
      yield* run(
        withStore(store => store.completeAgentStep(stepLease(claimed), { status: 'failed', failureSummary: 'crashed' }))
      )

      expect(yield* run(steersOf(admitted.id))).toEqual([
        { text: 'Use the existing parser', delivery: 'delivered', step: 'build' },
        { text: 'Also update the docs', delivery: 'failed', step: 'build' }
      ])
    })
  )

  it.live('shows who sent each steer', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      yield* run(steer(admitted.id, 'Keep the public API unchanged'))

      expect((yield* run(withOperations(operations => operations.show(admitted.id)))).steers).toEqual([
        expect.objectContaining({
          text: 'Keep the public API unchanged',
          sender: { actorType: 'human', actorId: 'user-1' }
        })
      ])
    })
  )

  const operator = { actorType: 'human' as const, actorId: 'user-1' }

  /** Claims every orchestration and agent Step on offer, as `claimRun` does, and returns the Runs they were of. */
  const offeredRuns = () =>
    Effect.gen(function* () {
      const offered: string[] = []

      for (let tries = 0; tries < 20; tries++) {
        const claimed = yield* claim(replicaA)

        if (claimed === undefined) break
        offered.push(claimed.runId)
        yield* withStore(store => store.suspend(leaseOf(claimed)))
      }

      for (let tries = 0; tries < 20; tries++) {
        const claimed = yield* claimStep()

        if (claimed === undefined) break
        offered.push(claimed.run.id)
        yield* withStore(store => store.releaseAgentStep(stepLease(claimed)))
      }

      return offered
    })

  it.live('pauses a Run: Runners are offered none of its work until it resumes, and its journal is kept', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(launchStep(lease, 'draft'))
      yield* run(withStore(store => store.suspend(lease)))

      const paused = yield* run(withOperations(operations => operations.pause(admitted.id, operator)))

      expect(paused).toMatchObject({ status: 'running', pausedAt: expect.any(String), pausedBy: operator })
      expect((yield* run(withOperations(operations => operations.show(admitted.id)))).display.state).toBe('paused')
      expect(
        (yield* run(withOperations(operations => operations.actions(admitted.id)))).map(action => action.kind)
      ).toEqual(['stop', 'resume'])
      expect(yield* run(offeredRuns())).not.toContain(admitted.id)
      // Pausing again changes nothing.
      expect(yield* run(withOperations(operations => operations.pause(admitted.id, operator)))).toEqual(paused)

      const resumed = yield* run(withOperations(operations => operations.resume(admitted.id, undefined, operator)))

      expect(resumed.status).toBe('running')
      expect(resumed).not.toHaveProperty('pausedAt')
      expect(
        (yield* run(withOperations(operations => operations.actions(admitted.id)))).map(action => action.kind)
      ).toEqual(['stop', 'pause'])

      const claimed = yield* run(claimStepOf(admitted.id))

      expect(claimed.attempt).toMatchObject({ stepKey: 'draft', attempt: 1 })

      const shown = yield* run(withOperations(operations => operations.show(admitted.id)))

      expect(shown.events.filter(event => event.type.startsWith('run.'))).toEqual([
        expect.objectContaining({ type: 'run.paused', actor: operator }),
        expect.objectContaining({ type: 'run.resumed', actor: operator })
      ])
    })
  )

  it.live('queues a steer sent to a paused Run for its next agent Step', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      yield* run(withOperations(operations => operations.pause(admitted.id, operator)))

      expect(yield* run(steer(admitted.id, 'Use the existing parser'))).toMatchObject({
        target: 'next_step',
        steer: { delivery: 'queued' }
      })
    })
  )

  describe('an idle Run', () => {
    const idleReports = (runId: string) =>
      withDb(db =>
        db
          .select({ data: events.payloadJson })
          .from(events)
          .where(and(eq(events.eventType, 'run.idle'), sql`${events.payloadJson} ->> 'runId' = ${runId}`))
          .orderBy(asc(events.sequence))
      ).pipe(Effect.map(rows => rows.map(row => row.data)))

    const lapseLease = (runId: string, at = toDate(wallClockMillis() - 1_000)) =>
      withDb(db =>
        db
          .update(workUnits)
          .set({ leaseExpiresAt: at })
          .where(and(eq(workUnits.runId, runId), eq(workUnits.kind, 'orchestration'), eq(workUnits.status, 'active')))
      )

    const failStep = (claimed: ClaimedAgentStep) =>
      withStore(store => store.completeAgentStep(stepLease(claimed), { status: 'failed', failureSummary: 'crashed' }))

    const recover = (runId: string, authorize: () => Effect.Effect<void, Error> = () => Effect.void) =>
      withOperations(operations =>
        operations.recover({ runId, reason: 'Nothing would move it', actor: operator, authorize })
      )

    /** A Run whose program suspended with nothing open, so nothing will move it. */
    const idleRun = Effect.gen(function* () {
      const admitted = yield* run(admit())
      yield* run(Effect.flatMap(claimRun(admitted.id), claimed => withStore(store => store.suspend(leaseOf(claimed)))))

      return admitted
    })

    it.live('records run.idle once when its last Step attempt ends and no orchestration is queued or leased', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        yield* run(launchStep(lease, 'draft'))
        const claimed = yield* run(claimStepOf(admitted.id))

        // The orchestration's Runner went away: its lease ran out, and nothing has swept it yet.
        yield* run(lapseLease(admitted.id))
        expect(yield* run(idleReports(admitted.id))).toEqual([])

        yield* run(failStep(claimed))

        const reports = yield* run(idleReports(admitted.id))

        expect(reports).toEqual([{ runId: admitted.id, idleSince: expect.any(String) }])

        // Sweeping the lapsed lease is no new stretch: nothing occupied the Run since.
        yield* reofferEveryExpiredLease
        expect(yield* run(idleReports(admitted.id))).toEqual(reports)
      })
    )

    it.live('records run.idle when its program suspends with nothing open after its Step ended', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        yield* run(launchStep(lease, 'draft'))
        yield* run(withStore(store => store.suspend(lease)))
        yield* run(failStep(yield* run(claimStepOf(admitted.id))))

        // The Step's end offers the program again, which occupies the Run.
        expect(yield* run(idleReports(admitted.id))).toEqual([])

        yield* run(
          Effect.flatMap(claimRun(admitted.id), claimed => withStore(store => store.suspend(leaseOf(claimed))))
        )

        expect(yield* run(idleReports(admitted.id))).toHaveLength(1)
      })
    )

    it.live('records none for a Run a Child Run, Question, Durable Wait, queued attempt or live lease occupies', () =>
      Effect.gen(function* () {
        const occupied = (
          occupy: (lease: ProgramLease, runId: string) => Effect.Effect<unknown, Error, Services>,
          suspend = true
        ) =>
          Effect.gen(function* () {
            const admitted = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(admitted.id)))
            yield* run(occupy(lease, admitted.id))

            if (suspend) yield* run(withStore(store => store.suspend(lease)))

            return admitted.id
          })

        const runIds = [
          yield* occupied(lease =>
            withStore(store =>
              store.admitChild(lease, {
                step: 'child',
                loop: loopSlug,
                input: { name: 'child' },
                deferredName: 'call/child'
              })
            )
          ),
          yield* occupied(lease =>
            withStore(store =>
              store.putQuestion(lease, {
                step: 'proceed',
                prompt: 'Proceed?',
                options: ['yes'],
                deferredName: 'ask/proceed'
              })
            )
          ),
          yield* occupied(lease =>
            withStore(store =>
              store.scheduleClock(lease, {
                name: 'nap',
                deferredName: 'DurableClock/nap',
                firesAt: toDate(wallClockMillis() + 3_600_000)
              })
            )
          ),
          yield* occupied(lease => launchStep(lease, 'draft')),
          // A Step ends while the program's lease, heartbeating, still holds the Run.
          yield* occupied(
            (lease, runId) =>
              Effect.gen(function* () {
                yield* launchStep(lease, 'draft')
                yield* failStep(yield* claimStepOf(runId))
                yield* withStore(store => store.heartbeat(lease, 60))
              }),
            false
          )
        ]

        for (const runId of runIds) expect(yield* run(idleReports(runId))).toEqual([])
      })
    )

    it.live('records run.idle when its orchestration lease expires with nothing else occupying it', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        yield* run(claimRun(admitted.id))
        const expiredAt = toDate(wallClockMillis() - 1_000)
        yield* run(lapseLease(admitted.id, expiredAt))

        yield* reofferEveryExpiredLease

        expect(yield* run(idleReports(admitted.id))).toEqual([
          { runId: admitted.id, idleSince: expiredAt.toISOString() }
        ])
      })
    )

    it.live('records a second run.idle only once the Run was occupied again and became idle again', () =>
      Effect.gen(function* () {
        const admitted = yield* idleRun

        expect(yield* run(idleReports(admitted.id))).toHaveLength(1)
        // Checking it again without anything occupying it in between is the same stretch.
        yield* reofferEveryExpiredLease
        expect(yield* run(idleReports(admitted.id))).toHaveLength(1)

        yield* run(
          withDb(db => db.transaction(tx => Effect.flatMap(currentDate, now => offerResume(tx, admitted.id, now))))
        )
        yield* run(
          Effect.flatMap(claimRun(admitted.id), claimed => withStore(store => store.suspend(leaseOf(claimed))))
        )

        expect(yield* run(idleReports(admitted.id))).toHaveLength(2)
      })
    )

    it.live('recovers an idle Run from its last checkpoint, which then makes progress, saying why', () =>
      Effect.gen(function* () {
        const admitted = yield* idleRun

        const recovery = yield* run(recover(admitted.id))

        expect(recovery).toMatchObject({ outcome: 'recovered', run: { id: admitted.id, status: 'running' } })
        expect(yield* run(activeWorkUnits(admitted.id))).toBe(1)

        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        yield* run(launchStep(lease, 'draft'))
        expect((yield* run(claimStepOf(admitted.id))).attempt).toMatchObject({ stepKey: 'draft', attempt: 1 })

        const recorded = yield* run(
          withDb(db =>
            db
              .select({ actor: runEvents.actorJson, data: runEvents.dataJson })
              .from(runEvents)
              .where(and(eq(runEvents.streamId, admitted.id), eq(runEvents.type, 'run.recovered')))
          )
        )

        expect(recorded).toEqual([
          { actor: operator, data: { type: 'run.recovered', value: { reason: 'Nothing would move it' } } }
        ])
      })
    )

    it.live('changes nothing and says not_idle for a Run occupied since it was reported idle', () =>
      Effect.gen(function* () {
        const admitted = yield* idleRun
        yield* run(
          withDb(db => db.transaction(tx => Effect.flatMap(currentDate, now => offerResume(tx, admitted.id, now))))
        )

        const unitsOf = withDb(db =>
          db.select().from(workUnits).where(eq(workUnits.runId, admitted.id)).orderBy(asc(workUnits.id))
        )

        const before = yield* run(unitsOf)

        expect(yield* run(recover(admitted.id))).toMatchObject({ outcome: 'not_idle' })
        expect(yield* run(unitsOf)).toEqual(before)
        expect(yield* run(activeWorkUnits(admitted.id))).toBe(1)

        const shown = yield* run(withOperations(operations => operations.show(admitted.id)))

        expect(shown.events.filter(event => event.type === 'run.recovered')).toEqual([])
      })
    )

    it.live('refuses to recover a Run for an actor who may not resume it, and a paused Run', () =>
      Effect.gen(function* () {
        const admitted = yield* idleRun

        expect(
          yield* failure(recover(admitted.id, () => Effect.fail(new ApplicationError('forbidden', 'Not your Run'))))
        ).toBe('forbidden')

        yield* run(withOperations(operations => operations.pause(admitted.id, operator)))

        expect(yield* failure(recover(admitted.id))).toBe('run_not_recoverable')
        expect(yield* run(activeWorkUnits(admitted.id))).toBe(0)
      })
    )
  })

  it.live('resumes a Run stopped while paused as no longer paused', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      yield* run(withOperations(operations => operations.pause(admitted.id, operator)))
      yield* run(withStore(store => store.stop(admitted.id)))

      const resumed = yield* run(withOperations(operations => operations.resume(admitted.id, undefined, operator)))

      expect(resumed.status).toBe('running')
      expect(resumed).not.toHaveProperty('pausedAt')
    })
  )

  it.live('holds the Child Runs of a paused Run, admitted before or after the pause, until it resumes', () =>
    Effect.gen(function* () {
      const parent = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(parent.id)))

      const childOf = (step: string) =>
        run(
          withStore(store => store.admitChild(lease, { step, loop: loopSlug, input: {}, deferredName: `call/${step}` }))
        )

      const before = yield* childOf('before')
      yield* run(withOperations(operations => operations.pause(parent.id, operator)))
      // The parent's orchestration keeps its lease while paused, so it can still admit a Child Run.
      const after = yield* childOf('after')
      yield* run(withStore(store => store.suspend(lease)))

      const held = yield* run(offeredRuns())

      expect(held).not.toContain(before.runId)
      expect(held).not.toContain(after.runId)

      yield* run(withOperations(operations => operations.resume(parent.id, undefined, operator)))

      expect(yield* run(offeredRuns())).toEqual(expect.arrayContaining([before.runId, after.runId]))
    })
  )

  it.live("keeps a Child Run's own pause when its parent resumes, and its parent's when it alone resumes", () =>
    Effect.gen(function* () {
      const parent = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(parent.id)))

      const child = yield* run(
        withStore(store =>
          store.admitChild(lease, { step: 'child', loop: loopSlug, input: {}, deferredName: 'call/child' })
        )
      )

      yield* run(withStore(store => store.suspend(lease)))

      const shownAs = (runId: string) =>
        withOperations(operations => operations.show(runId)).pipe(Effect.map(shown => shown.display.state))

      yield* run(withOperations(operations => operations.pause(child.runId, operator)))
      yield* run(withOperations(operations => operations.pause(parent.id, operator)))
      yield* run(withOperations(operations => operations.resume(parent.id, undefined, operator)))

      expect(yield* run(shownAs(child.runId))).toBe('paused')
      expect(yield* run(offeredRuns())).not.toContain(child.runId)

      yield* run(withOperations(operations => operations.pause(parent.id, operator)))
      yield* run(withOperations(operations => operations.resume(child.runId, undefined, operator)))

      expect(yield* run(shownAs(child.runId))).not.toBe('paused')
      expect(yield* run(offeredRuns())).not.toContain(child.runId)

      yield* run(withOperations(operations => operations.resume(parent.id, undefined, operator)))

      expect(yield* run(offeredRuns())).toContain(child.runId)
    })
  )

  it.live("queues a steer for the next agent Step while paused, though the Run's agent Session is live", () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(launchStep(lease, 'build'))
      yield* run(withStore(store => store.suspend(lease)))
      const claimed = yield* run(claimStepOf(admitted.id))
      yield* run(withOperations(operations => operations.pause(admitted.id, operator)))

      expect(yield* run(steer(admitted.id, 'Use the existing parser'))).toMatchObject({
        target: 'next_step',
        steer: { delivery: 'queued' }
      })
      expect(yield* run(withStore(store => store.pendingSteers(claimed.attempt.id)))).toEqual([])
    })
  )

  it.live('keeps a steer sent while paused queued when the Runner repeats its claim of the leased Step', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(launchStep(lease, 'build'))
      yield* run(withStore(store => store.suspend(lease)))
      const claimed = yield* run(claimStepOf(admitted.id))
      yield* run(withOperations(operations => operations.pause(admitted.id, operator)))
      yield* run(steer(admitted.id, 'Use the existing parser'))

      const repeated = yield* run(claimStep({ idempotencyKey: claimed.unit.claimIdempotencyKey ?? '' }))

      expect(repeated?.attempt.id).toBe(claimed.attempt.id)
      expect(repeated?.steering).toEqual([])
      expect(yield* run(steersOf(admitted.id))).toEqual([expect.objectContaining({ delivery: 'queued' })])
    })
  )

  it.live('refuses to pause a settled Run', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      yield* run(withStore(store => store.stop(admitted.id)))

      expect(yield* failure(withOperations(operations => operations.pause(admitted.id, operator)))).toBe(
        'run_not_pausable'
      )
    })
  )

  it.live('never steers a live judge Session: the steer waits for the next agent Step', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const now = toDate(wallClockMillis())
      const stepAttemptId = createId()

      yield* run(
        withDb(db =>
          db.insert(stepAttempts).values({
            id: stepAttemptId,
            workspaceId: admitted.workspaceId,
            teamId: admitted.teamId,
            runId: admitted.id,
            stepKey: 'judge:1',
            sequence: 0,
            required: false,
            outputRejections: 0,
            reviewEvidenceJson: [],
            attempt: 1,
            status: 'waiting',
            inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
            executionJson: { agent: { id: 'judge' }, metadata: { role: 'judge' } },
            deferredName: 'judgement/j1',
            checkout: 'none',
            createdAt: now,
            updatedAt: now
          })
        )
      )
      yield* run(
        withDb(db =>
          db.insert(workUnits).values({
            id: stepAttemptId,
            workspaceId: admitted.workspaceId,
            teamId: admitted.teamId,
            runId: admitted.id,
            kind: 'agent_step',
            leaseOwnerId: 'runner-1',
            leaseId: createId(),
            leaseExpiresAt: toDate(wallClockMillis() + 60_000)
          })
        )
      )

      expect(yield* run(steer(admitted.id, 'Keep the public API unchanged'))).toMatchObject({ target: 'next_step' })
    })
  )

  it.live('labels a completed Run whose failed check it caught as partial, in its overview and the Runs list', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db.insert(runVerifications).values({
              id: createId(),
              workspaceId,
              teamId,
              runId: admitted.id,
              repoBindingId: `${id}-repo`,
              step: 'verify',
              deferredName: 'verify/verify',
              revision: 'head',
              checksJson: [],
              status: 'failed',
              failureSummary: 'No Runner could check out the revision'
            })
            yield* db.update(runs).set({ status: 'completed' }).where(eq(runs.id, admitted.id))
          })
        )
      )

      const caught = { state: 'partial', summary: 'verify failed' }

      const listed = (states: readonly RunDisplayState[]) =>
        run(withOperations(operations => operations.list({ workspaceId, states, limit: 100 }))).pipe(
          Effect.map(page => page.items.filter(item => item.run.id === admitted.id))
        )

      expect((yield* run(withOperations(operations => operations.show(admitted.id)))).display).toMatchObject(caught)
      expect((yield* listed(['partial'])).map(item => item.display)).toEqual([expect.objectContaining(caught)])
      expect(yield* listed(['succeeded'])).toEqual([])
    })
  )

  it.live('keeps a completed Run succeeded when a judge Step started once it settled fails', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const settledAt = toDate(wallClockMillis())

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db.update(runs).set({ status: 'completed', completedAt: settledAt }).where(eq(runs.id, admitted.id))
            yield* db.insert(stepAttempts).values(
              [1, 2].map(attempt => ({
                id: createId(),
                workspaceId: admitted.workspaceId,
                teamId: admitted.teamId,
                runId: admitted.id,
                stepKey: 'judge:1',
                sequence: 0,
                required: false,
                outputRejections: 0,
                reviewEvidenceJson: [],
                attempt,
                status: 'failed' as const,
                failureSummary: 'The weekly limit was reached',
                inputManifestJson: { manifestVersion: 1 as const, assembledAt: settledAt.toISOString(), entries: [] },
                executionJson: { agent: { id: 'judge' }, metadata: { role: 'judge' } },
                deferredName: 'judgement/final',
                checkout: 'none' as const,
                createdAt: toDate(settledAt.getTime() + attempt),
                updatedAt: settledAt
              }))
            )
          })
        )
      )

      const listed = (states: readonly RunDisplayState[]) =>
        run(withOperations(operations => operations.list({ workspaceId, states, limit: 100 }))).pipe(
          Effect.map(page => page.items.filter(item => item.run.id === admitted.id))
        )

      const succeeded = { state: 'succeeded', retried: false }

      expect((yield* run(withOperations(operations => operations.show(admitted.id)))).display).toEqual(succeeded)
      expect((yield* listed(['succeeded'])).map(item => item.display)).toEqual([succeeded])
      expect(yield* listed(['partial'])).toEqual([])
    })
  )

  it.live("shows a Run's own artifacts, and every review finding in its lineage", () =>
    Effect.gen(function* () {
      const root = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(root.id)))

      const childOf = (step: string) =>
        run(
          withStore(store => store.admitChild(lease, { step, loop: loopSlug, input: {}, deferredName: `call/${step}` }))
        )

      const correctness = yield* childOf('correctness')
      const standards = yield* childOf('standards')

      const artifact = (runId: string, kind: string) =>
        withDb(db =>
          Effect.gen(function* () {
            const id = createId()

            yield* db.insert(runArtifacts).values({
              id,
              workspaceId,
              teamId,
              runId,
              rootRunId: root.id,
              step: kind,
              kind,
              title: kind,
              text: kind,
              dataJson: { findings: [] }
            })

            return id
          })
        )

      const plan = yield* run(artifact(root.id, 'plan'))
      const found = yield* run(artifact(correctness.runId, 'review-findings'))
      const alsoFound = yield* run(artifact(standards.runId, 'review-findings'))

      const shown = (runId: string) => run(withOperations(operations => operations.show(runId)))
      const ids = (artifacts: readonly { readonly id: string }[]) => artifacts.map(({ id }) => id)

      const parent = yield* shown(root.id)

      expect(ids(parent.artifacts)).toEqual([plan])
      expect(ids(parent.findings)).toEqual([found, alsoFound])

      const child = yield* shown(correctness.runId)

      expect(ids(child.artifacts)).toEqual([found])
      expect(ids(child.findings)).toEqual([found, alsoFound])
    })
  )

  it.live('steers the chosen one of parallel live Sessions, and only a StepAttempt of that Run', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const other = yield* run(admit())

      const liveAttempt = (runId: string, stepKey: string, sequence: number) =>
        withDb(db =>
          Effect.gen(function* () {
            const now = toDate(wallClockMillis() + sequence)
            const id = createId()

            yield* db.insert(stepAttempts).values({
              id,
              workspaceId: admitted.workspaceId,
              teamId: admitted.teamId,
              runId,
              stepKey,
              sequence,
              required: true,
              outputRejections: 0,
              reviewEvidenceJson: [],
              attempt: 1,
              status: 'waiting',
              inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
              executionJson: { agent: { id: 'reviewer' }, metadata: {} },
              checkout: 'none',
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(workUnits).values({
              id,
              workspaceId: admitted.workspaceId,
              teamId: admitted.teamId,
              runId,
              kind: 'agent_step',
              leaseOwnerId: 'runner-1',
              leaseId: createId(),
              leaseExpiresAt: toDate(wallClockMillis() + 60_000)
            })

            return id
          })
        )

      const correctness = yield* run(liveAttempt(admitted.id, 'review:correctness', 0))
      yield* run(liveAttempt(admitted.id, 'review:standards', 1))
      const elsewhere = yield* run(liveAttempt(other.id, 'review:correctness', 0))

      const steerTo = (stepAttemptId: string) =>
        withOperations(operations =>
          operations.steer({
            runId: admitted.id,
            stepAttemptId,
            text: 'Check the null case',
            sender: { actorType: 'human', actorId: 'user-1' },
            idempotencyKey: createId()
          })
        )

      expect(yield* run(steerTo(correctness))).toMatchObject({
        target: 'session',
        steer: { step: 'review:correctness' }
      })
      expect(yield* failure(steerTo(elsewhere))).toBe('not_found')
    })
  )

  it.live('withdraws the running Judgement no Runner holds when its Run settles, and leaves a held one', () =>
    Effect.gen(function* () {
      const settledJudge = (held: boolean) =>
        Effect.gen(function* () {
          const admitted = yield* run(admit())
          const now = toDate(wallClockMillis())
          const stepAttemptId = createId()
          const judgementId = createId()

          yield* run(
            withDb(db =>
              Effect.andThen(
                db.insert(stepAttempts).values({
                  id: stepAttemptId,
                  workspaceId: admitted.workspaceId,
                  teamId: admitted.teamId,
                  runId: admitted.id,
                  stepKey: 'judge:1',
                  sequence: 0,
                  required: false,
                  outputRejections: 0,
                  reviewEvidenceJson: [],
                  attempt: 1,
                  status: 'waiting',
                  inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
                  executionJson: { agent: { id: 'judge' }, metadata: { role: 'judge' } },
                  deferredName: `judgement/${judgementId}`,
                  checkout: 'none',
                  createdAt: now,
                  updatedAt: now
                }),
                db
                  .insert(runJudgements)
                  .values({ id: judgementId, runId: admitted.id, final: false, status: 'running', stepAttemptId })
              )
            )
          )
          yield* run(
            withDb(db =>
              db.insert(workUnits).values({
                id: stepAttemptId,
                workspaceId: admitted.workspaceId,
                teamId: admitted.teamId,
                runId: admitted.id,
                kind: 'agent_step',
                ...(held
                  ? {
                      leaseOwnerId: 'runner-1',
                      leaseId: createId(),
                      leaseExpiresAt: toDate(wallClockMillis() + 60_000)
                    }
                  : undefined)
              })
            )
          )

          yield* Effect.promise(() =>
            runtime.runPromise(Effect.flatMap(KitmanDb, db => db.transaction(tx => runSettledIn(tx, admitted.id))))
          )

          const [attempt] = yield* run(
            withDb(db =>
              db.select({ status: stepAttempts.status }).from(stepAttempts).where(eq(stepAttempts.id, stepAttemptId))
            )
          )

          return attempt?.status
        })

      expect(yield* settledJudge(false)).toBe('canceled')
      expect(yield* settledJudge(true)).toBe('waiting')
    })
  )

  it.live("moves a completed Run's Task on, and tells its subscribers how its Runs end but not who ended them", () =>
    Effect.gen(function* () {
      const taskId = `${id}-progress-task`
      const bob = `${id}-bob`

      yield* run(
        withDb(db =>
          Effect.andThen(
            Effect.andThen(
              db.insert(users).values({ id: bob, name: 'Bob', email: `${bob}@example.com` }),
              seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 9720 })
            ),
            db
              .update(tasks)
              .set({ assigneeId: bob, creatorActorType: 'human', creatorActorId: 'user-1' })
              .where(eq(tasks.id, taskId))
          )
        )
      )

      const admitForTask = withStore(store =>
        store.admit({
          workspaceId,
          teamId,
          loop: loopSlug,
          input: { name: 'Ada' },
          actor: { actorType: 'human', actorId: 'user-1' },
          requestedByUserId: 'user-1',
          taskId
        })
      )

      const completed = yield* run(admitForTask)
      const claimed = yield* run(claimRun(completed.id))
      yield* run(
        withStore(store => store.finish(leaseOf(claimed), { status: 'completed', output: { greeting: 'hi' } }))
      )

      const stopped = yield* run(admitForTask)
      yield* run(withStore(store => store.stop(stopped.id, 'Not needed', 'user-1')))

      const { task, progress } = yield* run(
        withDb(db =>
          Effect.all({
            task: db.select({ stateId: tasks.stateId }).from(tasks).where(eq(tasks.id, taskId)),
            progress: db
              .select({ recipient: notifications.recipientUserId, payload: notifications.payloadJson })
              .from(notifications)
              .where(
                and(
                  eq(notifications.subjectKind, 'task'),
                  eq(notifications.subjectId, taskId),
                  eq(notifications.kind, 'run_progress')
                )
              )
          })
        )
      )

      expect(task).toEqual([{ stateId: seededStateId(`${id}-team`, 'In Review') }])
      expect(progress.map(row => `${row.recipient} ${row.payload.cause}`).toSorted()).toEqual(
        [`${bob} canceled`, `${bob} completed`, 'user-1 completed'].toSorted()
      )
    })
  )

  it.live('settles a replayed finish of a settled Run without touching the Run or telling anyone again', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const claimed = yield* run(claimRun(admitted.id))
      yield* run(withStore(store => store.finish(leaseOf(claimed), { status: 'failed', failureSummary: 'boom' })))

      const snapshot = withDb(db =>
        Effect.all([
          db.select().from(runs).where(eq(runs.id, admitted.id)),
          db
            .select({ id: notifications.id })
            .from(notifications)
            .where(and(eq(notifications.subjectKind, 'run'), eq(notifications.subjectId, admitted.id)))
        ])
      )

      const before = yield* run(snapshot)
      const now = toDate(wallClockMillis())
      const replayId = createId()

      yield* run(
        withDb(db =>
          db.insert(workUnits).values({
            id: replayId,
            workspaceId,
            teamId,
            runId: admitted.id,
            kind: 'orchestration',
            leaseOwnerId: runnerId,
            leaseRunnerReplicaId: replicaA,
            leaseId: replayId,
            fencingToken: '1',
            capacitySlot: 'slot-1',
            leaseExpiresAt: toDate(now.getTime() + 60_000),
            createdAt: now,
            updatedAt: now
          })
        )
      )

      yield* run(
        withStore(store =>
          store.finish(
            { ...leaseOf(claimed), workUnitId: replayId, leaseId: replayId, fencingToken: '1' },
            { status: 'completed', output: {} }
          )
        )
      )

      expect(before[1]).toEqual([expect.anything()])
      expect(yield* run(snapshot)).toEqual(before)
      expect(yield* run(activeWorkUnits(admitted.id))).toBe(0)
    })
  )

  /** The Run's Notifications as recipient, kind and whether resolved, oldest first. */
  const noticesOf = (runId: string) =>
    run(
      withDb(db =>
        db
          .select({
            recipient: notifications.recipientUserId,
            kind: notifications.kind,
            resolvedAt: notifications.resolvedAt
          })
          .from(notifications)
          .where(and(eq(notifications.subjectKind, 'run'), eq(notifications.subjectId, runId)))
          .orderBy(asc(notifications.createdAt), asc(notifications.id))
      )
    ).pipe(Effect.map(rows => rows.map(row => [row.recipient, row.kind, row.resolvedAt !== null])))

  it.live(
    "asks the Delivery Owner to take on a Task's open ChangeRequest a Run left work on, until a Run takes it on or it closes",
    () =>
      Effect.gen(function* () {
        const taskId = `${id}-left-open-task`
        const changeRequestId = `${id}-left-open-cr`
        const now = toDate(wallClockMillis())

        const opened = {
          id: changeRequestId,
          workspaceId,
          teamId,
          repoBindingId: `${id}-repo`,
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: `acme-${id}`,
          repositoryName: 'platform',
          providerRepositoryId: '42',
          url: `https://gitlab.com/acme-${id}/platform/-/merge_requests/8750`,
          externalId: '8750',
          title: 'Change 8750',
          sourceBranch: 'change-8750',
          targetBranch: 'master',
          status: 'open',
          lastObservedAt: now,
          createdByActorType: 'human',
          createdByActorId: 'user-1',
          createdAt: now,
          updatedAt: now
        } as const

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 8750 })
              yield* db.insert(changeRequests).values(opened)
              yield* db.insert(changeRequestTasks).values({
                changeRequestId,
                taskId,
                workspaceId,
                linkedByActorType: 'human',
                linkedByActorId: 'user-1'
              })
            })
          )
        )

        const admitForTask = (input: JsonObject = { name: 'Ada' }) =>
          run(
            withStore(store =>
              store.admit({
                workspaceId,
                teamId,
                loop: loopSlug,
                input,
                actor: { actorType: 'human', actorId: 'user-1' },
                requestedByUserId: 'user-1',
                taskId
              })
            )
          )

        const finish = (runId: string, output: JsonObject) =>
          Effect.gen(function* () {
            const claimed = yield* run(claimRun(runId))
            yield* run(withStore(store => store.finish(leaseOf(claimed), { status: 'completed', output })))

            return runId
          })

        const finishForTask = (output: JsonObject) =>
          Effect.flatMap(admitForTask(), admitted => finish(admitted.id, output))

        const causeOf = (runId: string) =>
          run(
            withDb(db =>
              db
                .select({ payload: notifications.payloadJson })
                .from(notifications)
                .where(and(eq(notifications.subjectKind, 'run'), eq(notifications.subjectId, runId)))
            )
          ).pipe(Effect.map(rows => rows.map(row => row.payload.cause)))

        const partial = yield* finishForTask({ greeting: 'hi', unsettled: ['Its fix rounds ran out'] })

        expect(yield* noticesOf(partial)).toEqual([['user-1', 'review_ready', false]])
        expect(yield* causeOf(partial)).toEqual(['partial'])

        // A Run started on the Task takes the work on.
        const settled = yield* finishForTask({ greeting: 'hi' })

        expect(yield* noticesOf(partial)).toEqual([['user-1', 'review_ready', true]])
        expect(yield* noticesOf(settled)).toEqual([['user-1', 'run_finished', false]])

        // A Run that reads partial only because a Check failed.
        const unchecked = yield* admitForTask()
        yield* run(
          withDb(db =>
            db.insert(runVerifications).values({
              id: createId(),
              workspaceId,
              teamId,
              runId: unchecked.id,
              repoBindingId: `${id}-repo`,
              step: 'verify',
              deferredName: 'verify/verify',
              revision: 'head',
              checksJson: [],
              status: 'failed',
              failureSummary: 'The tests failed'
            })
          )
        )
        yield* finish(unchecked.id, { greeting: 'hi' })

        expect(yield* noticesOf(unchecked.id)).toEqual([['user-1', 'review_ready', false]])

        // A judge that never ran its agent, such as one no Harness could start, did none of the Run's work; one that ran did.
        const judged = (ran: boolean) =>
          Effect.gen(function* () {
            const admitted = yield* admitForTask()
            const judgedAt = toDate(wallClockMillis())
            yield* run(
              withDb(db =>
                db.insert(stepAttempts).values({
                  id: createId(),
                  workspaceId,
                  teamId,
                  runId: admitted.id,
                  stepKey: 'judge:2',
                  sequence: 0,
                  required: false,
                  outputRejections: 0,
                  reviewEvidenceJson: [],
                  attempt: 1,
                  status: 'failed',
                  failureSummary: ran
                    ? 'The agent finished without submitting its Output'
                    : 'The antigravity harness cannot run an agent without its own tools',
                  inputManifestJson: { manifestVersion: 1, assembledAt: judgedAt.toISOString(), entries: [] },
                  executionJson: { agent: { id: 'judge' }, metadata: { role: 'judge' } },
                  deferredName: 'judgement/j2',
                  checkout: 'none',
                  ...(ran ? { tokensReported: true, inputTokens: 10, outputTokens: 1, cachedTokens: 0 } : undefined),
                  createdAt: judgedAt,
                  updatedAt: judgedAt,
                  completedAt: judgedAt
                })
              )
            )

            return yield* finish(admitted.id, { greeting: 'hi' })
          })

        expect(yield* noticesOf(yield* judged(false))).toEqual([['user-1', 'run_finished', false]])
        expect(yield* noticesOf(yield* judged(true))).toEqual([['user-1', 'review_ready', false]])

        // A Run that reads partial only through a Child Run below it, as a Build above a Conductor that handed back.
        const above = yield* admitForTask()
        const aboveClaimed = yield* run(claimRun(above.id))
        const below = yield* finishForTask({ greeting: 'hi', unsettled: ['Its fix rounds ran out'] })
        yield* run(withDb(db => db.update(runs).set({ parentRunId: above.id }).where(eq(runs.id, below))))
        yield* run(
          withStore(store => store.finish(leaseOf(aboveClaimed), { status: 'completed', output: { greeting: 'hi' } }))
        )

        expect(yield* noticesOf(above.id)).toEqual([['user-1', 'review_ready', false]])

        yield* Effect.promise(() =>
          runtime.runPromise(
            Effect.flatMap(KitmanDb, db =>
              db.transaction(tx =>
                Effect.andThen(
                  tx.update(changeRequests).set({ status: 'closed' }).where(eq(changeRequests.id, changeRequestId)),
                  observedChangeRequest({
                    tx,
                    before: { status: 'open', providerMetadataJson: {} },
                    after: { ...opened, status: 'closed', providerMetadataJson: {} },
                    taskIds: [taskId],
                    observationId: `${id}-left-open-closed`
                  })
                )
              )
            )
          )
        )

        expect(yield* noticesOf(above.id)).toEqual([['user-1', 'review_ready', true]])
      })
  )

  it.live('tells the Delivery Owner and the Task’s assignee of a waiting Question, and resolves it once answered', () =>
    Effect.gen(function* () {
      const taskId = `${id}-asked-task`

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db
              .insert(users)
              .values({ id: 'user-2', name: 'Second', email: 'user-2@example.com' })
              .onConflictDoNothing()
            yield* seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 8710 })
            yield* db.update(tasks).set({ assigneeId: 'user-2' }).where(eq(tasks.id, taskId))
          })
        )
      )

      const admitted = yield* run(
        withStore(store =>
          store.admit({
            workspaceId,
            teamId,
            loop: loopSlug,
            input: { name: 'Ada' },
            actor: { actorType: 'human', actorId: 'user-1' },
            requestedByUserId: 'user-1',
            taskId
          })
        )
      )

      yield* run(askIn(leaseOf(yield* run(claimRun(admitted.id))), 'scope'))

      expect(yield* noticesOf(admitted.id)).toEqual([
        ['user-1', 'question_waiting', false],
        ['user-2', 'question_waiting', false]
      ])

      yield* run(answer(admitted.id, 'yes'))

      expect(yield* noticesOf(admitted.id)).toEqual([
        ['user-1', 'question_waiting', true],
        ['user-2', 'question_waiting', true]
      ])
    })
  )

  /** Other tests ask Questions of the same person, so its devices go before and after. */
  const forgetDevices = run(withDb(db => db.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, 'user-1'))))

  it.live('pushes a waiting Question to the devices that take it, once a minute per Run', () =>
    Effect.gen(function* () {
      const pushed: { readonly device: string; readonly message: PushMessage }[] = []
      const goneEndpoint = `https://push.example.com/${id}/gone`

      const sender = PushSender.of({
        send: (target, message) =>
          Effect.sync(() => {
            // Other files ask Questions of the same person; only this Run's pushes count.
            if (message.tag.includes(admitted.id)) pushed.push({ device: target.endpoint, message })

            return target.endpoint === goneEndpoint ? ('gone' as const) : ('sent' as const)
          })
      })

      const dispatch = run(dispatchPushes.pipe(Effect.provideService(PushSender, sender)))

      const device = (name: string, input: { readonly events?: readonly PushEvent[] } = {}) =>
        run(
          pushDevices.register('user-1', {
            endpoint: name.startsWith('https:') ? name : `https://push.example.com/${id}/${name}`,
            keys: { p256dh: 'p256dh', auth: 'auth' },
            label: name,
            ...input
          })
        )

      yield* forgetDevices
      yield* device('phone')
      const off = yield* device('off')
      yield* run(pushDevices.change('user-1', off.id, { enabled: false }))
      yield* device('failures-only', { events: ['run_failed'] })
      yield* device(goneEndpoint)

      const admitted = yield* run(
        withStore(store =>
          store.admit({
            workspaceId,
            teamId,
            loop: loopSlug,
            input: { name: 'Ada' },
            actor: { actorType: 'human', actorId: 'user-1' },
            requestedByUserId: 'user-1'
          })
        )
      )

      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const ask = (step: string) =>
        run(
          withStore(store =>
            store.putQuestion(lease, {
              step,
              prompt: `Ship ${step}?\nThe details stay on the page.`,
              options: ['yes', 'no'],
              default: 'yes',
              deferredName: `ask/${step}`
            })
          )
        )

      const first = yield* ask('scope')
      yield* ask('plan')
      yield* dispatch

      // Two Questions before the first push are one push, to the one device on for Questions.
      expect(pushed).toHaveLength(2)
      expect(pushed).toEqual(
        expect.arrayContaining([
          {
            device: `https://push.example.com/${id}/phone`,
            message: {
              title: `${loopSlug} has 2 Questions for you`,
              body: 'Ship scope?\nRecommended: yes',
              tag: `run:${admitted.id}`,
              url: `/runs/${admitted.id}?question=${first.id}`,
              accept: { runId: admitted.id, questionId: first.id, value: 'yes' }
            }
          },
          expect.objectContaining({ device: goneEndpoint })
        ])
      )

      // The push service no longer knew that subscription.
      const devices = yield* run(pushDevices.list('user-1'))

      expect(devices.map(listed => listed.label).filter(label => label !== goneEndpoint)).toEqual(
        expect.arrayContaining(['phone', 'off', 'failures-only'])
      )
      expect(devices.map(listed => listed.label)).not.toContain(goneEndpoint)

      pushed.length = 0
      yield* ask('verify')
      yield* dispatch

      // Within the minute it waits for the minute to end.
      expect(pushed).toEqual([])

      const [held] = yield* run(
        withDb(db =>
          db
            .select({ dueAt: pushOutbox.dueAt })
            .from(pushOutbox)
            .innerJoin(notifications, eq(notifications.id, pushOutbox.notificationId))
            .where(and(eq(pushOutbox.subjectId, admitted.id), isNull(pushOutbox.sentAt)))
        )
      )

      expect(held?.dueAt.getTime()).toBeGreaterThan(wallClockMillis() + 50_000)

      // The minute passes.
      yield* run(
        withDb(db =>
          db
            .update(pushOutbox)
            .set({
              dueAt: sql`${pushOutbox.dueAt} - interval '61 seconds'`,
              sentAt: sql`${pushOutbox.sentAt} - interval '61 seconds'`,
              createdAt: sql`${pushOutbox.createdAt} - interval '61 seconds'`
            })
            .where(eq(pushOutbox.subjectId, admitted.id))
        )
      )
      yield* dispatch

      // It updates the notification the minute began with, so the device does not alert again.
      expect(pushed.map(push => [push.device, push.message.title, push.message.quiet])).toEqual([
        [`https://push.example.com/${id}/phone`, `${loopSlug} has 3 Questions for you`, true]
      ])

      // Answered before its push, a Question is not pushed.
      pushed.length = 0
      yield* run(answer(admitted.id, 'yes', 'scope'))
      yield* run(answer(admitted.id, 'yes', 'plan'))
      yield* run(answer(admitted.id, 'yes', 'verify'))
      yield* ask('again')
      yield* run(answer(admitted.id, 'no', 'again'))
      yield* run(
        withDb(db =>
          db
            .update(pushOutbox)
            .set({ dueAt: sql`${pushOutbox.dueAt} - interval '61 seconds'` })
            .where(and(eq(pushOutbox.subjectId, admitted.id), isNull(pushOutbox.sentAt)))
        )
      )
      yield* dispatch

      expect(pushed).toEqual([])

      // A minute after the last push, one answered before its push does not hold the next.
      yield* run(
        withDb(db =>
          db
            .update(pushOutbox)
            .set({ sentAt: sql`${pushOutbox.sentAt} - interval '61 seconds'` })
            .where(and(eq(pushOutbox.subjectId, admitted.id), isNotNull(pushOutbox.sentAt)))
        )
      )
      yield* ask('quick')
      yield* run(answer(admitted.id, 'yes', 'quick'))
      yield* dispatch
      const next = yield* ask('next')
      yield* dispatch

      // Past the minute, it alerts again even if the last notification is still on the device.
      expect(pushed.map(push => [push.device, push.message.url, push.message.quiet])).toEqual([
        [`https://push.example.com/${id}/phone`, `/runs/${admitted.id}?question=${next.id}`, undefined]
      ])
    }).pipe(Effect.ensuring(Effect.ignore(forgetDevices)))
  )

  it.live('writes a Run’s Notification in the transaction of its cause', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const [row] = yield* tx.select().from(runs).where(eq(runs.id, admitted.id))

                if (row !== undefined) yield* notify(tx, { run: row, kind: 'run_failed', cause: 'failed' })

                return yield* new TestFailure({ message: 'rolled back' })
              })
            )
          ).pipe(Effect.ignore)
        )
      )

      expect(yield* noticesOf(admitted.id)).toEqual([])
    })
  )

  it.live('tells the Delivery Owner a Run failed, and resolves it when the Run is retried', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const claimed = yield* run(claimRun(admitted.id))

      yield* run(withStore(store => store.finish(leaseOf(claimed), { status: 'failed', failureSummary: 'boom' })))

      expect(yield* noticesOf(admitted.id)).toEqual([['user-1', 'run_failed', false]])

      yield* run(withOperations(operations => operations.resume(admitted.id)))

      expect(yield* noticesOf(admitted.id)).toEqual([['user-1', 'run_failed', true]])
    })
  )

  // KIT-369: a delivery Step whose cause a person fixed by hand runs again instead of replaying its failure.
  it.live('a resumed Run merges its ChangeRequest again rather than replaying the merge that failed', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const opened = 'change_request/open'
      const merge = 'merge_change_request/merge:execute-slim-result'

      const refused = journalFailure(
        JournalStepFailed.make({ step: 'merge:execute-slim-result', reason: 'GITLAB_HTTP_422: GitLab rejected it' })
      )

      yield* run(
        withStore(store => store.recordActivity(lease, { name: opened, attempt: 1, exit: journalSuccess(null) }))
      )
      yield* run(withStore(store => store.recordActivity(lease, { name: merge, attempt: 1, exit: refused })))
      yield* run(withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'GITLAB_HTTP_422' })))

      yield* run(withOperations(operations => operations.resume(admitted.id)))

      const journal = yield* run(withStore(store => store.journal(admitted.id)))

      expect(journal.activities).toHaveProperty(`${opened}/1`)
      expect(journal.activities).not.toHaveProperty(`${merge}/1`)
    })
  )

  // KIT-408: a retried visit can end otherwise, so the journal keeps the outcome the Run takes after the retry.
  it.live(
    "a resumed Run journals each defined Step's visit again rather than keeping the outcome before the retry",
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const opened = 'change_request/open'
        const visit = 'step/green'

        const failedVisit = journalSuccess({
          payload: {},
          outcome: 'StepFailed',
          error: { step: 'green/draft', reason: 'flaky' }
        })

        yield* run(
          withStore(store => store.recordActivity(lease, { name: opened, attempt: 1, exit: journalSuccess(null) }))
        )
        yield* run(withStore(store => store.recordActivity(lease, { name: visit, attempt: 1, exit: failedVisit })))
        yield* run(withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'boom' })))

        yield* run(withOperations(operations => operations.resume(admitted.id)))

        const journal = yield* run(withStore(store => store.journal(admitted.id)))

        expect(journal.activities).toHaveProperty(`${opened}/1`)
        expect(journal.activities).not.toHaveProperty(`${visit}/1`)
      })
  )

  // KIT-457: a ChangeRequest the forge could not confirm is looked up again on resume, not failed again from the journal.
  it.live('a resumed Run opens its ChangeRequest again rather than replaying the open that went unconfirmed', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))
      const synced = 'sync/sync:1'
      const opened = 'change_request/change-request'

      const unconfirmed = journalFailure(
        JournalStepFailed.make({
          step: 'change-request',
          reason: 'PROVIDER_UNAVAILABLE: GitLab provider is unavailable'
        })
      )

      yield* run(
        withStore(store => store.recordActivity(lease, { name: synced, attempt: 1, exit: journalSuccess(null) }))
      )
      yield* run(withStore(store => store.recordActivity(lease, { name: opened, attempt: 1, exit: unconfirmed })))
      yield* run(withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'PROVIDER_UNAVAILABLE' })))

      yield* run(withOperations(operations => operations.resume(admitted.id)))

      const journal = yield* run(withStore(store => store.journal(admitted.id)))

      expect(journal.activities).toHaveProperty(`${synced}/1`)
      expect(journal.activities).not.toHaveProperty(`${opened}/1`)
    })
  )

  it.live('refuses to resume a Run onto a branch another Run has worked on since', () =>
    Effect.gen(function* () {
      const first = yield* run(admit())

      const failRun = (runId: string) =>
        Effect.flatMap(run(claimRun(runId)), claimed =>
          run(withStore(store => store.finish(leaseOf(claimed), { status: 'failed', failureSummary: 'boom' })))
        )

      yield* failRun(first.id)

      const second = yield* run(admit())
      const branch = `taken-${createId()}`

      yield* run(
        withDb(db =>
          db
            .update(runs)
            .set({ branch })
            .where(inArray(runs.id, [first.id, second.id]))
        )
      )

      // The newer Run works the branch, then fails too: it still took the branch over.
      expect(yield* failure(withOperations(operations => operations.resume(first.id)))).toBe('task_branch_busy')
      yield* failRun(second.id)
      expect(yield* failure(withOperations(operations => operations.resume(first.id)))).toBe('task_branch_busy')
      expect((yield* run(withOperations(operations => operations.resume(second.id)))).status).toBe('running')
    })
  )

  // KIT-941: a plan's resume is not refused because a Build it called failed and a retry of that Build took its branch.
  it.live(
    'resumes a Run from its failed merge while a Run outside it works the branch of a Child Run that failed',
    () =>
      Effect.gen(function* () {
        const parent = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(parent.id)))
        const merge = 'merge_change_request/merge'

        const child = yield* run(
          withStore(store =>
            store.admitChild(lease, { step: 'built', loop: loopSlug, input: {}, deferredName: 'call/built' })
          )
        )

        const failRun = (runId: string) =>
          Effect.flatMap(run(claimRun(runId)), claimed =>
            run(withStore(store => store.finish(leaseOf(claimed), { status: 'failed', failureSummary: 'boom' })))
          )

        yield* failRun(child.runId)
        yield* run(
          withStore(store =>
            store.recordActivity(lease, {
              name: merge,
              attempt: 1,
              exit: journalFailure(
                JournalStepFailed.make({ step: 'merge', reason: 'MALFORMED_PROVIDER_RESPONSE: incomplete' })
              )
            })
          )
        )
        yield* run(withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'merge failed' })))

        const retry = yield* run(admit())
        const branch = `ticket-${createId()}`

        yield* run(
          withDb(db =>
            db
              .update(runs)
              .set({ branch })
              .where(inArray(runs.id, [child.runId, retry.id]))
          )
        )

        expect((yield* run(withOperations(operations => operations.resume(parent.id)))).status).toBe('running')

        const statuses = yield* run(
          withDb(db =>
            db
              .select({ id: runs.id, status: runs.status })
              .from(runs)
              .where(inArray(runs.id, [child.runId, retry.id]))
          )
        )

        expect(Object.fromEntries(statuses.map(row => [row.id, row.status]))).toEqual({
          [child.runId]: 'failed',
          [retry.id]: 'running'
        })
        expect((yield* run(withStore(store => store.journal(parent.id)))).activities).not.toHaveProperty(`${merge}/1`)
      })
  )

  it.live('a retry with a steer queues the note for the Step it retries', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const claimed = yield* run(claimRun(admitted.id))

      yield* run(withStore(store => store.finish(leaseOf(claimed), { status: 'failed', failureSummary: 'boom' })))

      const steer = { text: 'Use the v2 endpoint', sender: actor, idempotencyKey: createId() }
      const resumed = yield* run(withOperations(operations => operations.resume(admitted.id, steer)))

      expect(resumed.status).toBe('running')
      expect((yield* run(withOperations(operations => operations.show(admitted.id)))).steers).toEqual([
        expect.objectContaining({ text: 'Use the v2 endpoint', delivery: 'queued' })
      ])
    })
  )

  it.live('tells the Delivery Owner of a Run someone else stopped, but not of one they stopped themselves', () =>
    Effect.gen(function* () {
      const own = yield* run(admit())
      const theirs = yield* run(admit())

      yield* run(withStore(store => store.stop(own.id, 'Stopped', 'user-1')))
      yield* run(withStore(store => store.stop(theirs.id, 'Stopped', 'user-2')))

      expect(yield* noticesOf(own.id)).toEqual([])
      expect(yield* noticesOf(theirs.id)).toEqual([['user-1', 'run_failed', false]])
    })
  )

  it.live(
    'tells the Delivery Owner when no Runner is online to claim a new Run, and resolves it when one claims it',
    () =>
      Effect.gen(function* () {
        const heartbeat = (at: Date) =>
          run(
            withDb(db =>
              db
                .update(runnerReplicas)
                .set({ lastHeartbeatAt: at })
                .where(inArray(runnerReplicas.id, [replicaA, replicaB]))
            )
          )

        yield* heartbeat(toDate(wallClockMillis() - 3_600_000))
        const admitted = yield* run(admit()).pipe(Effect.ensuring(heartbeat(toDate(wallClockMillis()))))

        expect(yield* noticesOf(admitted.id)).toEqual([['user-1', 'no_runner', false]])

        yield* run(claimRun(admitted.id))

        expect(yield* noticesOf(admitted.id)).toEqual([['user-1', 'no_runner', true]])
      })
  )

  it.live('shows a completed Run whose Child Run failed as partial, naming the Child Run', () =>
    Effect.gen(function* () {
      const parent = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(parent.id)))

      const called = yield* run(
        withStore(store =>
          store.admitChild(lease, { step: 'docs', loop: loopSlug, input: { name: 'docs' }, deferredName: 'call/docs' })
        )
      )

      const child = yield* run(claimRun(called.runId))
      yield* run(withStore(store => store.finish(leaseOf(child), { status: 'failed', failureSummary: 'boom' })))
      yield* run(withStore(store => store.finish(lease, { status: 'completed', output: { ok: true } })))

      expect((yield* run(withOperations(operations => operations.show(parent.id)))).display).toEqual({
        state: 'partial',
        retried: false,
        summary: 'docs failed'
      })
    })
  )

  it.live('shows an admitted Run as blocked while no online Runner serves its Team', () =>
    Effect.gen(function* () {
      const heartbeat = (at: Date) =>
        run(
          withDb(db =>
            db
              .update(runnerReplicas)
              .set({ lastHeartbeatAt: at })
              .where(inArray(runnerReplicas.id, [replicaA, replicaB]))
          )
        )

      const admitted = yield* run(admit())

      const shown = yield* heartbeat(toDate(wallClockMillis() - 3_600_000)).pipe(
        Effect.andThen(run(withOperations(operations => operations.show(admitted.id)))),
        Effect.ensuring(heartbeat(toDate(wallClockMillis())))
      )

      expect(shown.display).toEqual({ state: 'blocked', retried: false, summary: 'No eligible Runner is online' })
    })
  )

  it.live(
    'shows a Run queued, not blocked, while its only Runner drains under host pressure but still heartbeats',
    () =>
      Effect.gen(function* () {
        const pressure = {
          code: 'host_overloaded' as const,
          message:
            'The host CPU is saturated (load 30.00 / 28.00 on 24 cores); the Runner paused claiming new work until load subsides.',
          fix: 'Wait for in-flight work to finish, lower the Runner concurrency or verification concurrency, or stop competing workloads on the host.',
          startedAt: toIso(toDate(wallClockMillis()))
        }

        const strain = (under: boolean) =>
          run(
            withDb(db =>
              Effect.all([
                db
                  .update(runnerReplicas)
                  .set({
                    healthStatus: under ? 'degraded' : 'healthy',
                    drainState: under ? 'draining' : 'accepting',
                    lastHeartbeatAt: toDate(wallClockMillis())
                  })
                  .where(inArray(runnerReplicas.id, [replicaA, replicaB])),
                db
                  .update(runners)
                  .set({ problemsJson: under ? [pressure] : [] })
                  .where(eq(runners.id, runnerId))
              ])
            )
          )

        const admitted = yield* run(admit())

        const shown = yield* strain(true).pipe(
          Effect.andThen(run(withOperations(operations => operations.show(admitted.id)))),
          Effect.ensuring(strain(false))
        )

        expect(shown.display).toEqual({
          state: 'queued',
          retried: false,
          summary: expect.stringMatching(/Program runner.*(pressure|overloaded|CPU)/i)
        })
      })
  )

  it.live('shows an admitted Run as queued until a Runner claims it, then running', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const shown = () => run(withOperations(operations => operations.show(admitted.id)))

      expect((yield* shown()).display).toEqual({
        state: 'queued',
        retried: false,
        summary: expect.stringMatching(/^#\d+ in the queue, /)
      })

      yield* run(claimRun(admitted.id))

      expect((yield* shown()).display).toEqual({ state: 'running', retried: false })
    })
  )

  it.live('serves the Run graph: Steps launched together share a column, and later Steps read left to right', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      const launched = (lease: ProgramLease, name: string) =>
        run(withStore(store => store.recordActivity(lease, { name, attempt: 1, exit: journalSuccess(null) })))

      const first = leaseOf(yield* run(claimRun(admitted.id)))

      for (const seat of ['review:correctness', 'review:security']) {
        yield* run(launchStep(first, seat))
        yield* launched(first, `agent_work/${seat}`)
      }

      yield* run(withStore(store => store.suspend(first)))

      const completeNext = run(claimStepOf(admitted.id)).pipe(
        Effect.tap(claimed =>
          run(
            withDb(db =>
              db
                .update(stepAttempts)
                .set({ submittedOutputJson: { summary: 'reviewed' } })
                .where(eq(stepAttempts.id, claimed.attempt.id))
            )
          )
        ),
        Effect.flatMap(claimed =>
          run(withStore(store => store.completeAgentStep(stepLease(claimed), { status: 'completed' })))
        )
      )

      yield* completeNext
      yield* completeNext

      const second = leaseOf(yield* run(claimRun(admitted.id)))
      yield* run(askIn(second, 'scope'))
      yield* launched(second, 'ask/scope')
      yield* run(withStore(store => store.suspend(second)))
      yield* run(answer(admitted.id, 'yes'))

      const third = leaseOf(yield* run(claimRun(admitted.id)))

      const called = yield* run(
        withStore(store =>
          store.admitChild(third, { step: 'docs', loop: loopSlug, input: { name: 'docs' }, deferredName: 'call/docs' })
        )
      )

      yield* launched(third, 'call/docs')

      const { graph } = yield* run(withOperations(operations => operations.show(admitted.id)))

      expect(graph.columns.map(column => column.map(node => [node.name, node.kind, node.status]))).toEqual([
        [
          ['review:correctness', 'agent', 'succeeded'],
          ['review:security', 'agent', 'succeeded']
        ],
        [['scope', 'question', 'succeeded']],
        [['docs', 'child', 'queued']]
      ])
      expect(graph.columns[0]?.[0]).toMatchObject({
        id: 'agent_work/review:correctness',
        agent: { id: 'agent-implementer', harness: 'pi', runner: { id: runnerId, name: 'Program runner' } },
        attempts: [{ attempt: 1, status: 'succeeded' }]
      })
      expect(graph.columns[0]?.[0]?.endedAt).toBeDefined()
      expect(graph.columns[2]?.[0]).toMatchObject({
        id: 'call/docs',
        child: { runId: called.runId, loopTitle: loopSlug, display: { state: 'queued', retried: false } }
      })
      expect(graph.columns[2]?.[0]).not.toHaveProperty('endedAt')
    })
  )

  it.live('serves a Plan Run’s tickets in their waves, each with how its journaled visit ended', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const visited = (name: string, outcome: string, payload: JsonValue = {}) =>
        run(
          withStore(store =>
            store.recordActivity(lease, {
              name: `step/${name}`,
              attempt: 1,
              exit: journalSuccess({ payload, outcome, result: { _tag: outcome } })
            })
          )
        )

      const ticket = (key: string, blockedBy: string[] = []) => ({ key, title: `Build ${key}`, blockedBy })
      const tickets = [ticket('api'), ticket('cli'), ticket('web', ['api'])]
      const shown = () => run(withOperations(operations => operations.show(admitted.id)))

      yield* visited('filed', 'Filed', { tickets, revision: 1 })

      expect((yield* shown()).graph).not.toHaveProperty('waves')

      yield* visited('chosen', 'ImplementNow')
      yield* visited('ticketBuilt[api]', 'Merged')
      yield* visited('ticketBuilt[cli]', 'Failed')

      expect((yield* shown()).graph.waves).toMatchObject([
        [
          { key: 'api', title: 'Build api', status: 'succeeded', outcome: 'merged', steps: ['step/ticketBuilt[api]'] },
          { key: 'cli', status: 'failed', outcome: 'failed' }
        ],
        [{ key: 'web', status: 'queued', steps: [] }]
      ])
    })
  )

  it.live('serves each defined Step’s visit as a node with how it ended', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const recorded = (name: string, value: JsonValue) =>
        run(withStore(store => store.recordActivity(lease, { name, attempt: 1, exit: journalSuccess(value) })))

      yield* recorded('change_request/opened', { outcome: 'Kept' })
      yield* recorded('step/climbed', { payload: { cycle: 1 }, outcome: 'Kept', result: null })
      yield* recorded('step/climbed#2', { payload: { cycle: 2 }, outcome: 'Reverted', result: null })
      yield* recorded('step/climbed#3', { payload: { cycle: 3 }, outcome: 'StepFailed', error: { message: 'Held' } })

      const { graph } = yield* run(withOperations(operations => operations.show(admitted.id)))
      const ends = new Map(graph.columns.flat().map(({ name, outcome, status }) => [name, [outcome, status]]))

      expect(ends).toEqual(
        new Map([
          ['change_request/opened', [undefined, 'succeeded']],
          ['step/climbed', ['Kept', 'succeeded']],
          ['step/climbed#2', ['Reverted', 'succeeded']],
          ['step/climbed#3', ['StepFailed', 'failed']]
        ])
      )
    })
  )

  it.live('serves the waves of a filing whose tickets have journal entries of their own, which are no Steps', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const tickets = [
        { key: 'api', title: 'a'.repeat(journalEntryMaxBytes), blockedBy: [] },
        { key: 'web', title: 'Build web', blockedBy: ['api'] }
      ]

      const { kept, parts } = runTicketsPayload('filed', { tickets, revision: 1 })

      const record = (name: string, value: JsonValue) =>
        run(withStore(store => store.recordActivity(lease, { name, attempt: 1, exit: journalSuccess(value) })))

      yield* record('step/chosen', { payload: {}, outcome: 'ImplementNow' })

      for (const { name, text } of parts) yield* record(name, text)

      yield* record('step/filed', { payload: { leftOut: 'Left out', ...kept }, outcome: 'Filed' })

      const shown = yield* run(withOperations(operations => operations.show(admitted.id)))

      expect(parts.length).toBeGreaterThan(1)
      expect(shown.graph.waves).toMatchObject([[{ key: 'api' }], [{ key: 'web', title: 'Build web' }]])
      expect(shown.graph.columns.flat().map(node => node.id)).toEqual(['step/chosen', 'step/filed'])
      expect(shown.activities.map(activity => activity.name)).toEqual(['step/chosen', 'step/filed'])
    })
  )

  it.live('takes a refused Output sent back as the next attempt of its Step, in one node, with no old checkpoint', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      const launched = (lease: ProgramLease, deferredName: string) =>
        run(
          Effect.andThen(
            launchStep(lease, 'plan', deferredName),
            withStore(store =>
              store.recordActivity(lease, { name: deferredName, attempt: 1, exit: journalSuccess(null) })
            )
          )
        )

      const graph = Effect.map(run(withOperations(operations => operations.show(admitted.id))), shown => shown.graph)
      const first = leaseOf(yield* run(claimRun(admitted.id)))

      yield* launched(first, 'agent_work/plan')
      yield* run(withStore(store => store.suspend(first)))

      const drafted = yield* run(claimStepOf(admitted.id))

      yield* run(
        withStore(store =>
          store.recordCheckpoint(stepLease(drafted), {
            ref: `refs/kitman/checkpoints/${admitted.id}/${drafted.attempt.id}`,
            revision: 'rev-before-the-output'
          })
        )
      )

      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ submittedOutputJson: { tickets: ['api', 'api'] } })
            .where(eq(stepAttempts.id, drafted.attempt.id))
        )
      )
      yield* run(withStore(store => store.completeAgentStep(stepLease(drafted), { status: 'completed' })))

      const second = leaseOf(yield* run(claimRun(admitted.id)))

      yield* launched(second, 'agent_work#2/plan')
      yield* run(withStore(store => store.suspend(second)))

      const [sentBack] = (yield* graph).columns.flat()

      expect(sentBack).toMatchObject({
        id: 'agent_work/plan',
        name: 'plan',
        status: 'queued',
        attempts: [
          { attempt: 1, status: 'succeeded' },
          { attempt: 2, status: 'queued' }
        ]
      })
      expect(sentBack).not.toHaveProperty('endedAt')

      const redrafted = yield* run(claimStepOf(admitted.id))

      expect(redrafted.attempt).toMatchObject({ stepKey: 'plan', attempt: 2, deferredName: 'agent_work#2/plan' })
      expect(yield* run(withStore(store => store.resumePoint(stepLease(redrafted))))).toBeUndefined()

      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ submittedOutputJson: { tickets: ['api'] } })
            .where(eq(stepAttempts.id, redrafted.attempt.id))
        )
      )
      yield* run(withStore(store => store.completeAgentStep(stepLease(redrafted), { status: 'completed' })))

      const nodes = (yield* graph).columns.flat()

      expect(nodes.map(node => [node.name, node.status])).toEqual([['plan', 'succeeded']])
      expect(nodes[0]?.endedAt).toBeDefined()

      const resumed = yield* run(claimRun(admitted.id))

      expect(resumed.journal.deferreds).toEqual({
        'agent_work/plan': journalSuccess({ tickets: ['api', 'api'] }),
        'agent_work#2/plan': journalSuccess({ tickets: ['api'] })
      })
    })
  )

  it.live(
    'shows an agent Step its program failed over an Output as failed, until another round of it is launched',
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())

        const round = (deferredName: string) =>
          Effect.gen(function* () {
            const lease = leaseOf(yield* run(claimRun(admitted.id)))

            yield* run(launchStep(lease, 'plan', deferredName))
            yield* run(
              withStore(store =>
                store.recordActivity(lease, { name: deferredName, attempt: 1, exit: journalSuccess(null) })
              )
            )
            yield* run(withStore(store => store.suspend(lease)))

            return yield* run(claimStepOf(admitted.id))
          })

        const submitted = (claimed: ClaimedAgentStep) =>
          Effect.andThen(
            run(
              withDb(db =>
                db
                  .update(stepAttempts)
                  .set({ submittedOutputJson: { tickets: ['api', 'api'] } })
                  .where(eq(stepAttempts.id, claimed.attempt.id))
              )
            ),
            run(withStore(store => store.completeAgentStep(stepLease(claimed), { status: 'completed' })))
          )

        const shown = run(withOperations(operations => operations.show(admitted.id)))

        yield* submitted(yield* round('agent_work/plan'))
        yield* submitted(yield* round('agent_work#2/plan'))

        const refusing = leaseOf(yield* run(claimRun(admitted.id)))

        yield* run(
          withStore(store =>
            store.recordActivity(refusing, {
              name: 'output_invalid/agent_work#2/plan',
              attempt: 1,
              exit: journalFailure(JournalOutputInvalid.make({ step: 'plan', message: 'two tickets are one' }))
            })
          )
        )
        yield* run(withStore(store => store.suspend(refusing)))

        const refused = yield* shown

        expect(refused.graph.columns.flat()).toMatchObject([
          {
            id: 'agent_work/plan',
            status: 'failed',
            attempts: [
              { attempt: 1, status: 'succeeded' },
              { attempt: 2, status: 'failed', failureSummary: 'The Output was refused: two tickets are one' }
            ]
          }
        ])
        expect(refused.steps).toMatchObject([{ name: 'plan', status: 'failed' }])
        expect(refused.activities).toEqual([])

        yield* run(withDb(db => db.transaction(tx => offerResume(tx, admitted.id, toDate(wallClockMillis())))))

        const third = yield* round('agent_work#3/plan')

        expect(third.attempt.attempt).toBe(3)
        expect((yield* shown).graph.columns.flat()).toMatchObject([{ id: 'agent_work/plan', status: 'running' }])

        yield* submitted(third)

        expect((yield* shown).graph.columns.flat()).toMatchObject([{ id: 'agent_work/plan', status: 'succeeded' }])
      })
  )

  it.live('starts no round of a Step while the one before has an attempt that submitted no Output', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      yield* run(launchStep(lease, 'plan'))

      expect(yield* failure(launchStep(lease, 'plan', 'agent_work#2/plan'))).toBe('step_refused')
      expect(yield* run(launchStep(lease, 'plan'))).toEqual(yield* run(launchStep(lease, 'plan')))
    })
  )

  describe('a converse Step its Run’s starter attaches to', () => {
    const converseSlug = `${id}-converse`
    const pmAgent = `${id}-pm-agent`
    const someoneElse = 'user-2'

    const outputSchema = {
      type: 'object',
      properties: { goal: { type: 'string' } },
      required: ['goal'],
      additionalProperties: false
    }

    beforeAll(() =>
      runtime.runPromise(
        deployedLoop({
          workspaceId,
          digest: digestSha256(`${id}:converse`, 'hex'),
          loopSlug: converseSlug,
          manifest: { id: converseSlug, capabilities: ['agent_work'], checkout: 'none', agents: { pm: pmAgent } },
          bundle: 'converse',
          agents: { [pmAgent]: { instructions: 'Shape Missions with the person', skills: ['grilling'] } }
        })
      )
    )

    const converse = <A>(use: (operations: RunOperationsValue['converse']) => Effect.Effect<A, Error>) =>
      withOperations(operations => use(operations.converse))

    /** A Run whose program opened the `talk` conversation and suspended, waiting on it. */
    const conversing = Effect.gen(function* () {
      const admitted = yield* run(admit(converseSlug))
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      yield* run(
        withStore(store =>
          store.openConversation(lease, {
            step: 'talk',
            deferredName: 'converse/talk',
            role: 'pm',
            agent: pmAgent,
            prompt: 'Shape the next Mission',
            output: outputSchema
          })
        )
      )
      yield* run(withStore(store => store.suspend(lease)))

      return admitted.id
    })

    const claimTalk = (runId: string, takeOver?: boolean, userId = 'user-1') =>
      converse(operations =>
        operations.claim({ runId, step: 'talk', userId, ...(takeOver === undefined ? undefined : { takeOver }) })
      )

    const deferredsOf = (runId: string) =>
      Effect.map(run(withStore(store => store.journal(runId))), journal => journal.deferreds)

    const lapseConversationLease = (runId: string) =>
      run(
        withDb(db =>
          db
            .update(runConversations)
            .set({ leaseExpiresAt: toDate(wallClockMillis() - 1_000) })
            .where(eq(runConversations.runId, runId))
        )
      )

    it.live(
      'gives the Run’s starter the open Step’s prompt, Agent with its skills and Output schema, and nobody else',
      () =>
        Effect.gen(function* () {
          const runId = yield* conversing

          expect(yield* run(converse(operations => operations.open({ runId, userId: 'user-1' })))).toEqual({
            runId,
            step: 'talk',
            prompt: 'Shape the next Mission',
            agent: expect.objectContaining({ id: pmAgent, role: 'pm', skills: ['grilling'] }),
            output: outputSchema,
            attached: false
          })
          expect(yield* failure(converse(operations => operations.open({ runId, userId: someoneElse })))).toBe(
            'forbidden'
          )

          yield* run(
            withDb(db =>
              db.insert(policyBlocks).values({
                id: createId(),
                workspaceId,
                runId,
                policy: 'webSearch',
                blockedByActorType: 'human',
                blockedByActorId: 'user-1',
                blockedAt: toDate(wallClockMillis())
              })
            )
          )
          expect(yield* run(converse(operations => operations.open({ runId, userId: 'user-1' })))).toMatchObject({
            policies: { webSearch: { level: 'run' } }
          })

          const quiet = yield* run(admit())

          expect(yield* failure(converse(operations => operations.open({ runId: quiet.id, userId: 'user-1' })))).toBe(
            'no_open_conversation'
          )
        })
    )

    it.live('offers no Runner the Step, and refuses a claim by anyone but the Run’s starter', () =>
      Effect.gen(function* () {
        const runId = yield* conversing

        const attempts = yield* run(
          withDb(db => db.select({ id: stepAttempts.id }).from(stepAttempts).where(eq(stepAttempts.runId, runId)))
        )

        expect(attempts).toEqual([])

        for (let tries = 0; tries < 5; tries++) {
          const claimed = yield* run(claimStep())

          if (claimed === undefined) break
          expect(claimed.run.id).not.toBe(runId)
          yield* run(withStore(store => store.releaseAgentStep(stepLease(claimed))))
        }

        expect(yield* failure(claimTalk(runId, undefined, someoneElse))).toBe('forbidden')
      })
    )

    it.live('refuses a second claim while a lease is live, and fences out the old lease once taken over', () =>
      Effect.gen(function* () {
        const runId = yield* conversing
        const first = yield* run(claimTalk(runId))

        expect(first).toEqual({ lease: expect.any(String), epoch: 1, expiresAt: expect.any(Date) })
        expect((yield* run(converse(operations => operations.open({ runId, userId: 'user-1' })))).attached).toBe(true)
        expect(yield* failure(claimTalk(runId))).toBe('conversation_attached')

        const taken = yield* run(claimTalk(runId, true))

        expect(taken.epoch).toBe(2)
        expect(yield* failure(converse(operations => operations.renew(first.lease)))).toBe('conversation_lease_stale')
        expect(
          yield* failure(converse(operations => operations.complete(first.lease, { output: { goal: 'Late' } })))
        ).toBe('conversation_lease_stale')
        expect(yield* run(converse(operations => operations.renew(taken.lease)))).toMatchObject({
          lease: taken.lease,
          epoch: 2
        })
        expect(yield* deferredsOf(runId)).toEqual({})
      })
    )

    it.live('takes a claim once the lease expired, refuses an Output that does not decode, and accepts an end', () =>
      Effect.gen(function* () {
        const runId = yield* conversing
        const expired = yield* run(claimTalk(runId))

        yield* lapseConversationLease(runId)
        expect(yield* failure(converse(operations => operations.renew(expired.lease)))).toBe('conversation_lease_stale')

        const again = yield* run(claimTalk(runId))

        expect(again.epoch).toBe(2)
        expect(yield* failure(converse(operations => operations.complete(again.lease, { output: { goal: 7 } })))).toBe(
          'output_invalid'
        )
        // The lease stays, so the session can submit again.
        expect(yield* run(converse(operations => operations.renew(again.lease)))).toMatchObject({ epoch: 2 })

        expect(yield* run(converse(operations => operations.complete(again.lease, { ended: true })))).toEqual({
          runId,
          step: 'talk',
          ended: true
        })
        expect(yield* deferredsOf(runId)).toEqual({ 'converse/talk': journalSuccess({ ended: true }) })
        expect(yield* failure(converse(operations => operations.open({ runId, userId: 'user-1' })))).toBe(
          'no_open_conversation'
        )
      })
    )

    it.live('settles the Step with the Output the lease holder submits', () =>
      Effect.gen(function* () {
        const runId = yield* conversing
        const claimed = yield* run(claimTalk(runId))

        yield* run(converse(operations => operations.complete(claimed.lease, { output: { goal: 'Ship it' } })))

        expect(yield* deferredsOf(runId)).toEqual({ 'converse/talk': journalSuccess({ output: { goal: 'Ship it' } }) })
        expect(yield* failure(converse(operations => operations.renew(claimed.lease)))).toBe('conversation_lease_stale')
      })
    )

    it.live('lets the Run’s starter end an unclaimed Step as Ended, and nobody else, nor while a lease is live', () =>
      Effect.gen(function* () {
        const runId = yield* conversing
        const end = (userId: string) => converse(operations => operations.end({ runId, step: 'talk', userId }))

        expect(yield* failure(end(someoneElse))).toBe('forbidden')

        yield* run(claimTalk(runId))
        expect(yield* failure(end('user-1'))).toBe('conversation_attached')

        yield* lapseConversationLease(runId)
        expect(yield* run(end('user-1'))).toEqual({ runId, step: 'talk', ended: true })
        expect(yield* deferredsOf(runId)).toEqual({ 'converse/talk': journalSuccess({ ended: true }) })
      })
    )

    it.live('lists an open conversation among what its Run waits on, attached while a lease is live', () =>
      Effect.gen(function* () {
        const runId = yield* conversing

        expect(yield* run(withStore(store => store.waiting(runId)))).toEqual([
          { kind: 'conversation', name: 'talk', attached: false }
        ])

        yield* run(claimTalk(runId))
        expect(yield* run(withStore(store => store.waiting(runId)))).toEqual([
          { kind: 'conversation', name: 'talk', attached: true }
        ])
      })
    )

    it.live('records no run.idle for a Run waiting on an unclaimed conversation with nothing else occupying it', () =>
      Effect.gen(function* () {
        const runId = yield* conversing

        const occupied = yield* run(
          withDb(db => db.transaction(tx => Effect.flatMap(currentDate, now => occupiedIn(tx, runId, now))))
        )

        expect(occupied).toBe(true)
        expect(
          yield* run(
            withDb(db =>
              db
                .select({ data: events.payloadJson })
                .from(events)
                .where(and(eq(events.eventType, 'run.idle'), sql`${events.payloadJson} ->> 'runId' = ${runId}`))
            )
          )
        ).toEqual([])
      })
    )
  })

  describe('resuming a Run that failed over a refused Output', () => {
    const drafted = { tickets: ['api', 'api'] }

    const launched = (runId: string, deferredName: string, claimed?: ProgramLease) =>
      Effect.gen(function* () {
        const lease = claimed ?? leaseOf(yield* run(claimRun(runId)))

        yield* run(launchStep(lease, 'plan', deferredName))
        yield* run(
          withStore(store =>
            store.recordActivity(lease, { name: deferredName, attempt: 1, exit: journalSuccess(null) })
          )
        )
        yield* run(withStore(store => store.suspend(lease)))

        return yield* run(claimStepOf(runId))
      })

    const submitted = (claimed: ClaimedAgentStep, output: JsonObject = drafted, revision?: string) =>
      Effect.andThen(
        run(
          withDb(db =>
            db.update(stepAttempts).set({ submittedOutputJson: output }).where(eq(stepAttempts.id, claimed.attempt.id))
          )
        ),
        run(
          withStore(store =>
            store.completeAgentStep(stepLease(claimed), {
              status: 'completed',
              ...(revision === undefined ? undefined : { revision })
            })
          )
        )
      )

    const refused = (lease: ProgramLease, round: string) =>
      run(
        withStore(store =>
          store.recordActivity(lease, {
            name: `output_invalid/${round}`,
            attempt: 1,
            exit: journalFailure(JournalOutputInvalid.make({ step: 'plan', message: 'two tickets are one' }))
          })
        )
      )

    const failed = (lease: ProgramLease) =>
      run(withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'The plan was refused' })))

    const resumed = (runId: string) => run(withOperations(operations => operations.resume(runId)))

    const nodes = (runId: string) =>
      Effect.map(run(withOperations(operations => operations.show(runId))), shown => shown.graph.columns.flat())

    const activitiesOf = (runId: string) =>
      Effect.map(
        run(
          withDb(db =>
            db
              .select({ name: runJournalActivities.name })
              .from(runJournalActivities)
              .where(eq(runJournalActivities.runId, runId))
          )
        ),
        rows => rows.map(row => row.name).sort()
      )

    it.live('does its last round again, from the Run’s head, with a fresh time budget and no old checkpoint', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())

        yield* submitted(yield* launched(admitted.id, 'agent_work/plan'))
        const second = yield* launched(admitted.id, 'agent_work#2/plan')

        yield* run(
          withStore(store =>
            store.recordCheckpoint(stepLease(second), {
              ref: `refs/kitman/checkpoints/${admitted.id}/${second.attempt.id}`,
              revision: 'rev-before-the-output'
            })
          )
        )
        yield* run(
          withDb(db =>
            db
              .update(stepAttempts)
              .set({ deadlineAt: toDate(wallClockMillis() - 60_000) })
              .where(eq(stepAttempts.id, second.attempt.id))
          )
        )
        yield* submitted(second, drafted, 'rev-refused')

        const refusing = leaseOf(yield* run(claimRun(admitted.id)))

        yield* refused(refusing, 'agent_work#2/plan')
        yield* failed(refusing)
        yield* resumed(admitted.id)

        expect(yield* nodes(admitted.id)).toMatchObject([
          {
            id: 'agent_work/plan',
            status: 'queued',
            attempts: [
              { attempt: 1, status: 'succeeded' },
              { attempt: 2, status: 'failed' },
              { attempt: 3, status: 'queued' }
            ]
          }
        ])
        expect(yield* activitiesOf(admitted.id)).toEqual(['agent_work#2/plan', 'agent_work/plan'])

        const again = yield* run(claimStepOf(admitted.id))

        expect(again.attempt).toMatchObject({
          attempt: 3,
          deferredName: 'agent_work#2/plan',
          baseRevision: 'rev-refused',
          deadlineAt: null
        })
        expect(again.launch.prompt).toBe(second.launch.prompt)
        expect(yield* run(withStore(store => store.resumePoint(stepLease(again))))).toBeUndefined()

        yield* submitted(again, { tickets: ['api'] })

        const replayed = yield* run(claimRun(admitted.id))

        expect(replayed.journal.deferreds).toEqual({
          'agent_work/plan': journalSuccess(drafted),
          'agent_work#2/plan': journalSuccess({ tickets: ['api'] })
        })
        expect(yield* nodes(admitted.id)).toMatchObject([{ id: 'agent_work/plan', status: 'succeeded' }])
      })
    )

    it.live('refuses the round done again as any other, and takes it up once more', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())

        yield* submitted(yield* launched(admitted.id, 'agent_work/plan'))
        yield* submitted(yield* launched(admitted.id, 'agent_work#2/plan'))

        for (const attempt of [3, 4]) {
          const refusing = leaseOf(yield* run(claimRun(admitted.id)))

          yield* refused(refusing, 'agent_work#2/plan')
          yield* failed(refusing)

          expect(yield* nodes(admitted.id)).toMatchObject([{ id: 'agent_work/plan', status: 'failed' }])
          yield* resumed(admitted.id)

          const again = yield* run(claimStepOf(admitted.id))

          expect(again.attempt.attempt).toBe(attempt)
          yield* submitted(again)
        }
      })
    )

    it.live('keeps the refusal of a round another one followed', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())

        yield* submitted(yield* launched(admitted.id, 'agent_work/plan'))
        yield* submitted(yield* launched(admitted.id, 'agent_work#2/plan'))

        const refusing = leaseOf(yield* run(claimRun(admitted.id)))

        yield* refused(refusing, 'agent_work#2/plan')
        yield* submitted(yield* launched(admitted.id, 'agent_work#3/plan', refusing), { tickets: ['api'] })
        yield* failed(leaseOf(yield* run(claimRun(admitted.id))))
        yield* resumed(admitted.id)

        const replayed = yield* run(claimRun(admitted.id))

        expect(Object.keys(replayed.journal.deferreds).sort()).toEqual([
          'agent_work#2/plan',
          'agent_work#3/plan',
          'agent_work/plan'
        ])
        expect(yield* activitiesOf(admitted.id)).toContain('output_invalid/agent_work#2/plan')
        expect(yield* nodes(admitted.id)).toMatchObject([
          { id: 'agent_work/plan', status: 'succeeded', attempts: [{}, {}, {}] }
        ])
      })
    )

    it.live('drops a later round that failed to launch', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())

        yield* submitted(yield* launched(admitted.id, 'agent_work/plan'))
        yield* submitted(yield* launched(admitted.id, 'agent_work#2/plan'))

        const refusing = leaseOf(yield* run(claimRun(admitted.id)))

        yield* refused(refusing, 'agent_work#2/plan')
        yield* run(
          withStore(store =>
            store.recordActivity(refusing, {
              name: 'agent_work#3/plan',
              attempt: 1,
              exit: journalFailure(JournalStepFailed.make({ step: 'plan', reason: 'No such agent' }))
            })
          )
        )
        yield* failed(refusing)
        yield* resumed(admitted.id)

        expect(yield* activitiesOf(admitted.id)).toEqual(['agent_work#2/plan', 'agent_work/plan'])
        expect(yield* nodes(admitted.id)).toMatchObject([{ id: 'agent_work/plan', status: 'queued' }])
      })
    )
  })

  it.live('shows an agent Step failed when a later round of it failed to launch', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      yield* run(launchStep(lease, 'plan'))
      yield* run(
        withStore(store =>
          store.recordActivity(lease, { name: 'agent_work/plan', attempt: 1, exit: journalSuccess(null) })
        )
      )
      yield* run(withStore(store => store.suspend(lease)))

      const claimed = yield* run(claimStepOf(admitted.id))

      yield* run(
        withDb(db =>
          db
            .update(stepAttempts)
            .set({ submittedOutputJson: { tickets: ['api', 'api'] } })
            .where(eq(stepAttempts.id, claimed.attempt.id))
        )
      )
      yield* run(withStore(store => store.completeAgentStep(stepLease(claimed), { status: 'completed' })))

      const sendingBack = leaseOf(yield* run(claimRun(admitted.id)))

      yield* run(
        withStore(store =>
          store.recordActivity(sendingBack, {
            name: 'agent_work#2/plan',
            attempt: 1,
            exit: journalFailure(JournalStepFailed.make({ step: 'plan', reason: 'No such agent' }))
          })
        )
      )

      const shown = yield* run(withOperations(operations => operations.show(admitted.id)))

      expect(shown.graph.columns.flat()).toMatchObject([{ id: 'agent_work/plan', status: 'failed' }])
    })
  )

  it.live('starts no round of a Step after one that failed', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      yield* run(launchStep(lease, 'plan'))
      yield* run(withStore(store => store.suspend(lease)))

      const claimed = yield* run(claimStepOf(admitted.id))

      yield* run(
        withStore(store =>
          store.completeAgentStep(stepLease(claimed), { status: 'failed', failureSummary: 'Usage limit reached' })
        )
      )

      const woken = leaseOf(yield* run(claimRun(admitted.id)))

      expect(yield* failure(launchStep(woken, 'plan', 'agent_work#2/plan'))).toBe('step_refused')
    })
  )

  it.live("reads a defined Step's visit as failed when its record keeps the visit's error", () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const lease = leaseOf(yield* run(claimRun(admitted.id)))

      const record = (name: string, entry: Record<string, string | Record<string, string>>) =>
        run(withStore(store => store.recordActivity(lease, { name, attempt: 1, exit: journalSuccess(entry) })))

      yield* record('step/green', { payload: '', outcome: 'succeeded', result: '' })
      yield* record('step/red', { payload: '', outcome: 'failed', error: { message: 'pipeline failed' } })

      const { graph } = yield* run(withOperations(operations => operations.show(admitted.id)))

      expect(
        graph.columns
          .flat()
          .filter(node => node.name.startsWith('step/'))
          .map(node => [node.name, node.status])
      ).toEqual([
        ['step/green', 'succeeded'],
        ['step/red', 'failed']
      ])
    })
  )

  /** Runs `use` while the Loop's manifest in this Run's Kit version holds `outline`. */
  const withOutline = <A, E>(runId: string, outline: JsonValue, use: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const [pinned] = yield* run(
        withDb(db =>
          db
            .select({ id: kitVersions.id, declarations: kitVersions.declarationsJson })
            .from(runs)
            .innerJoin(kitVersions, eq(kitVersions.id, runs.kitVersionId))
            .where(eq(runs.id, runId))
        )
      )

      if (pinned === undefined) return yield* new TestFailure({ message: 'no Kit version' })

      return yield* run(
        withDb(db =>
          db
            .update(kitVersions)
            .set({
              declarationsJson: sql`jsonb_set(${kitVersions.declarationsJson}, '{loops}', (select jsonb_agg(case when loop ->> 'id' = ${loopSlug} then loop || jsonb_build_object('outline', ${encodeJsonStringSync(outline)}::jsonb) else loop end) from jsonb_array_elements(${kitVersions.declarationsJson} -> 'loops') as loop))`
            })
            .where(eq(kitVersions.id, pinned.id))
        )
      ).pipe(
        Effect.andThen(use),
        Effect.ensuring(
          run(
            withDb(db =>
              db.update(kitVersions).set({ declarationsJson: pinned.declarations }).where(eq(kitVersions.id, pinned.id))
            )
          ).pipe(Effect.orDie)
        )
      )
    })

  it.live("serves the Run graph's outline from its Kit version's manifest, as the Loop's page serves it", () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      const outline = [
        { kind: 'step', step: 'agentWork', names: ['review'], agent: 'implementer', at: 'src/hello.ts:3' },
        { kind: 'step', step: 'ask', names: ['approve'], at: 'src/hello.ts:4' }
      ]

      const { graph, detail } = yield* withOutline(
        admitted.id,
        outline,
        Effect.gen(function* () {
          const lease = leaseOf(yield* run(claimRun(admitted.id)))

          yield* run(launchStep(lease, 'review'))
          yield* run(
            withStore(store =>
              store.recordActivity(lease, { name: 'agent_work/review', attempt: 1, exit: journalSuccess(null) })
            )
          )

          return {
            graph: (yield* run(withOperations(operations => operations.show(admitted.id)))).graph,
            detail: yield* run(withDb(db => programLoopDetail(db, { workspaceId, teamId, loop: loopSlug })))
          }
        })
      )

      expect(graph.outline?.map(node => [node.label, node.state, node.steps])).toEqual([
        ['agentWork review as implementer', 'running', ['agent_work/review']],
        ['ask approve', 'upcoming', undefined]
      ])
      expect(detail?.outline).toEqual(outline)
    })
  )

  it.live("reads a completed Run's end in its outline by the status the Run returned, not an earlier return", () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      const { graph } = yield* withOutline(
        admitted.id,
        [
          { kind: 'step', step: 'command', names: ['check'], at: 'src/hello.ts:3' },
          {
            kind: 'branch',
            paths: [{ label: 'check.ok', nodes: [{ kind: 'end', statuses: ['done'], at: 'src/hello.ts:5' }] }],
            at: 'src/hello.ts:4'
          },
          { kind: 'end', statuses: ['gave_up'], at: 'src/hello.ts:7' }
        ],
        Effect.gen(function* () {
          const lease = leaseOf(yield* run(claimRun(admitted.id)))

          yield* run(
            withStore(store =>
              store.recordActivity(lease, { name: 'command/check', attempt: 1, exit: journalSuccess(null) })
            )
          )
          yield* run(withStore(store => store.finish(lease, { status: 'completed', output: { status: 'gave_up' } })))

          return yield* run(withOperations(operations => operations.show(admitted.id)))
        })
      )

      expect(graph.outline?.map(node => [node.label, node.state])).toEqual([
        ['command check', 'succeeded'],
        ['branch', 'not_taken'],
        ['end gave_up', 'succeeded']
      ])
      expect(graph.outline?.[1]?.paths).toMatchObject([
        { label: 'check.ok', taken: false, nodes: [{ label: 'end done', state: 'not_taken' }] }
      ])
    })
  )

  it.live('reads a `first` in its outline by the entry its record says won', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())

      const { graph } = yield* withOutline(
        admitted.id,
        [
          {
            kind: 'first',
            names: ['either'],
            paths: [
              { label: 'evt', nodes: [{ kind: 'step', step: 'waitFor', names: ['evt'], at: 'src/hello.ts:4' }] },
              {
                label: 'built',
                nodes: [
                  { kind: 'step', step: 'command', names: ['build'], at: 'src/hello.ts:5' },
                  { kind: 'step', step: 'waitFor', names: ['pipeline'], at: 'src/hello.ts:6' }
                ]
              }
            ],
            at: 'src/hello.ts:3'
          }
        ],
        Effect.gen(function* () {
          const lease = leaseOf(yield* run(claimRun(admitted.id)))

          const launched = (name: string) =>
            run(withStore(store => store.recordActivity(lease, { name, attempt: 1, exit: journalSuccess(null) })))

          yield* launched('wait_for/evt')
          yield* launched('command/build')
          yield* launched('wait_for/pipeline')
          yield* run(
            withStore(store => store.deferredDone(lease, { name: 'wait_for/evt', exit: journalSuccess(null) }))
          )
          yield* run(
            withStore(store =>
              store.deferredDone(lease, {
                name: 'first/either',
                exit: journalSuccess({
                  winner: 'evt',
                  stopped: [
                    {
                      entry: 'built',
                      names: ['build', 'pipeline'],
                      visits: [],
                      launches: [{ step: 'pipeline', deferredName: 'wait_for/pipeline' }]
                    }
                  ],
                  kept: []
                })
              })
            )
          )
          yield* launched('stop/either')

          return yield* run(withOperations(operations => operations.show(admitted.id)))
        })
      )

      expect(graph.outline).toMatchObject([
        {
          label: 'first either',
          state: 'succeeded',
          paths: [
            { label: 'evt', taken: true, nodes: [{ state: 'succeeded' }] },
            { label: 'built', taken: false, nodes: [{ state: 'succeeded' }, { state: 'not_taken' }] }
          ]
        }
      ])
      expect(graph.outline).toHaveLength(1)
    })
  )

  it.live(
    'serves needs edges between Child Runs whose Tasks block each other, and none for a Child Run with no Task',
    () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const taskOf = (ticket: string) => `${id}-fan-out-${ticket}`

        for (const ticket of ['a', 'b', 'c', 'loose'])
          yield* run(
            withStore(store =>
              store.admitChild(lease, {
                step: `build:${ticket}`,
                loop: loopSlug,
                input: { name: ticket },
                deferredName: `call/build:${ticket}`
              })
            )
          ).pipe(
            Effect.andThen(
              run(
                withStore(store =>
                  store.recordActivity(lease, { name: `call/build:${ticket}`, attempt: 1, exit: journalSuccess(null) })
                )
              )
            )
          )

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              const tickets = [
                ['a', 8801, 'Retry budget'],
                ['b', 8802, 'Give-up log'],
                ['c', 8803, 'Show give-ups'],
                ['outside', 8804, 'Not in this Run']
              ] as const

              for (const [ticket, number, title] of tickets)
                yield* seedTask(db, {
                  id: taskOf(ticket),
                  workspaceId,
                  teamId: `${id}-team`,
                  key: 'GRT',
                  number,
                  title
                })

              for (const ticket of ['a', 'b', 'c'])
                yield* db
                  .update(runs)
                  .set({ taskId: taskOf(ticket) })
                  .where(and(eq(runs.parentRunId, admitted.id), eq(runs.parentDeferredName, `call/build:${ticket}`)))

              yield* db.insert(taskRelations).values(
                (
                  [
                    ['a', 'c', 'blocks'],
                    ['b', 'c', 'blocks'],
                    ['outside', 'c', 'blocks'],
                    ['a', 'b', 'related']
                  ] as const
                ).map(([blocker, blocked, kind]) => ({
                  id: `${id}-fan-out-${blocker}-${blocked}`,
                  workspaceId,
                  kind,
                  taskId: taskOf(blocker),
                  relatedTaskId: taskOf(blocked),
                  createdByActorType: 'human' as const,
                  createdByActorId: 'user-1',
                  createdAt: toDate(wallClockMillis())
                }))
              )
            })
          )
        )

        const { graph } = yield* run(withOperations(operations => operations.show(admitted.id)))

        expect(graph.needs).toEqual([
          { from: 'call/build:c', to: 'call/build:a' },
          { from: 'call/build:c', to: 'call/build:b' }
        ])
        expect(graph.columns.flat().find(node => node.id === 'call/build:a')?.child?.task).toEqual({
          id: taskOf('a'),
          key: 'GRT-8801',
          title: 'Retry budget'
        })
        expect(graph.columns.flat().find(node => node.id === 'call/build:loose')?.child).not.toHaveProperty('task')
      })
  )

  it.live("serves the header: the Loop title, who started it, its branch and that branch's newest ChangeRequest", () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const unbranched = yield* run(admit())
      const taskId = `${id}-header-task`

      const changeRequest = (suffix: string, sourceBranch: string, createdAt: Date) => ({
        id: `${id}-header-cr-${suffix}`,
        workspaceId,
        teamId,
        taskId,
        repoBindingId: `${id}-repo`,
        provider: 'gitlab' as const,
        host: 'gitlab.com',
        owner: repositoryOwner,
        repositoryName: 'platform',
        providerRepositoryId: '42',
        url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/${suffix}`,
        externalId: suffix,
        title: `Change ${suffix}`,
        sourceBranch,
        targetBranch: 'master',
        status: 'open' as const,
        lastObservedAt: createdAt,
        createdByActorType: 'human' as const,
        createdByActorId: 'user-1',
        createdAt,
        updatedAt: createdAt
      })

      const branch = yield* run(
        withDb(db =>
          Effect.gen(function* () {
            const [row] = yield* db.select({ branch: runs.branch }).from(runs).where(eq(runs.id, admitted.id))

            yield* seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'GRT', number: 8791 })
            yield* db
              .insert(changeRequests)
              .values([
                changeRequest('1', row?.branch ?? '', toDate(Date.parse('2026-10-01T10:00:00.000Z'))),
                changeRequest('2', row?.branch ?? '', toDate(Date.parse('2026-10-02T10:00:00.000Z'))),
                changeRequest('3', 'someone-else', toDate(Date.parse('2026-10-03T10:00:00.000Z')))
              ])
            yield* db.update(runs).set({ branch: null }).where(eq(runs.id, unbranched.id))

            return row?.branch
          })
        )
      )

      const header = (runId: string) =>
        withOperations(operations => operations.show(runId)).pipe(Effect.map(shown => shown.header))

      expect(yield* run(header(admitted.id))).toEqual({
        loopTitle: loopSlug,
        branch,
        baseBranch: { branch: 'master', layer: 'default' },
        changeRequest: {
          id: `${id}-header-cr-2`,
          title: 'Change 2',
          url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/2`
        },
        startedBy: { kind: 'person', name: 'User' }
      })
      expect(yield* run(header(unbranched.id))).toEqual({
        loopTitle: loopSlug,
        baseBranch: { branch: 'master', layer: 'default' },
        startedBy: { kind: 'person', name: 'User' }
      })
    })
  )

  it.live('sends a steer once per idempotency key, fails waiting steers on stop, and refuses a stopped Run', () =>
    Effect.gen(function* () {
      const admitted = yield* run(admit())
      const first = yield* run(steer(admitted.id, 'Prefer small commits', 'steer-1'))

      expect(yield* run(steer(admitted.id, 'Prefer small commits', 'steer-1'))).toEqual(first)

      yield* run(withStore(store => store.stop(admitted.id)))

      expect(yield* run(steersOf(admitted.id))).toEqual([
        { text: 'Prefer small commits', delivery: 'failed', step: undefined }
      ])
      expect(yield* failure(steer(admitted.id, 'Too late'))).toBe('run_not_running')
    })
  )

  describe('reading recorded Events after a cursor', () => {
    const stateChanged = (taskId: string, taskTeamId: string, version: number) =>
      taskEvent({
        id: `${taskId}:moved:${version}:${createId()}`,
        workspaceId,
        teamId: taskTeamId,
        taskId,
        eventType: 'task.state_changed',
        aggregateVersion: version,
        data: { taskId, teamId: taskTeamId, fromStateId: `state-${version - 1}`, toStateId: `state-${version}` },
        deduplicationScope: 'task_event',
        at: toDate(wallClockMillis())
      })

    const record = (event: Event) =>
      Effect.flatMap(KitmanDb, db =>
        db.transaction(tx => Effect.flatMap(storeEventIn(tx, event), stored => intakeIn(tx, stored)))
      )

    const readAfter = (lease: ProgramLease, after: number, more?: Partial<EventRead>) =>
      withStore(store => store.readEvents(lease, { step: 'events', types: ['task.state_changed'], after, ...more }))

    /** The cursor past every Event recorded so far, so a test reads only its own. */
    const latest = (lease: ProgramLease) =>
      Effect.gen(function* () {
        let batch = yield* readAfter(lease, 0)

        while (batch.more === true) batch = yield* readAfter(lease, batch.cursor)

        return batch.cursor
      })

    const seededTask = (taskTeamId: string, key: string, number: number) =>
      Effect.gen(function* () {
        const taskId = `${id}-events-${createId()}`

        yield* withDb(db => seedTask(db, { id: taskId, workspaceId, teamId: taskTeamId, key, number }))

        return taskId
      })

    it.live('returns, in order, every Event recorded while no read waited to the next read after the old cursor', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86631))
        const cursor = yield* run(latest(lease))

        for (const version of [1, 2, 3, 4, 5]) yield* run(record(stateChanged(taskId, `${id}-team`, version)))

        const batch = yield* run(readAfter(lease, cursor))

        expect(batch.events.map(event => event.data.toStateId)).toEqual([
          'state-1',
          'state-2',
          'state-3',
          'state-4',
          'state-5'
        ])
        expect(batch.events.map(event => event.sequence)).toEqual(
          batch.events.map(event => event.sequence).toSorted((a, b) => a - b)
        )
        expect(batch.cursor).toBe(batch.events.at(-1)?.sequence)
        expect((yield* run(readAfter(lease, batch.cursor))).events).toEqual([])
        expect((yield* run(readAfter(lease, cursor, { max: 2 }))).events.map(event => event.data.toStateId)).toEqual([
          'state-1',
          'state-2'
        ])
      })
    )

    it.live('returns to the next read the Events recorded while its Run was paused', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86632))
        const cursor = yield* run(latest(lease))

        // The orchestration keeps its lease while paused.
        yield* run(withOperations(operations => operations.pause(admitted.id, operator)))
        yield* run(record(stateChanged(taskId, `${id}-team`, 1)))
        yield* run(record(stateChanged(taskId, `${id}-team`, 2)))
        yield* run(withOperations(operations => operations.resume(admitted.id, undefined, operator)))

        expect((yield* run(readAfter(lease, cursor))).events.map(event => event.data.toStateId)).toEqual([
          'state-1',
          'state-2'
        ])
      })
    )

    it.live('wakes an open read when a matching Event is recorded, and not on one of another correlation', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86633))
        const cursor = yield* run(latest(lease))
        const until = toDate(wallClockMillis() + 600_000)

        expect(
          yield* run(
            readAfter(lease, cursor, {
              step: 'other',
              correlate: { missionId: 'elsewhere' },
              wait: { deferredName: 'next_events/other', until }
            })
          )
        ).toEqual({ events: [], cursor, waiting: true })
        expect(yield* run(readAfter(lease, cursor, { wait: { deferredName: 'next_events/events', until } }))).toEqual({
          events: [],
          cursor,
          waiting: true
        })

        const recorded = stateChanged(taskId, `${id}-team`, 1)

        yield* run(record(recorded))

        const { deferreds } = yield* run(withStore(store => store.journal(admitted.id)))

        expect(deferreds).toEqual({
          'next_events/events': journalSuccess({ type: nextEventsWait, payload: {} })
        })
      })
    )

    it.live('wakes an open read only on an Event its Delivery Owner may see, and waits on past hidden ones', () =>
      Effect.gen(function* () {
        const privateTeamId = `${id}-events-unseen`

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* seedTeam(db, { workspaceId, teamId: privateTeamId, key: 'EVU' })
              yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
            })
          )
        )

        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const hidden = yield* run(seededTask(privateTeamId, 'EVU', 1))
        const shown = yield* run(seededTask(`${id}-team`, 'GRT', 86635))
        const cursor = yield* run(latest(lease))
        const until = toDate(wallClockMillis() + 600_000)

        yield* run(record(stateChanged(hidden, privateTeamId, 1)))
        yield* run(record(stateChanged(hidden, privateTeamId, 2)))

        const waiting = yield* run(
          readAfter(lease, cursor, { max: 1, wait: { deferredName: 'next_events/events', until } })
        )

        expect(waiting).toMatchObject({ events: [], waiting: true })
        expect(waiting.cursor).toBeGreaterThan(cursor)

        yield* run(record(stateChanged(hidden, privateTeamId, 3)))

        expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({})

        yield* run(record(stateChanged(hidden, privateTeamId, 4)))
        yield* run(record(stateChanged(shown, `${id}-team`, 1)))

        expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({
          'next_events/events': journalSuccess({ type: nextEventsWait, payload: {} })
        })
        expect(
          (yield* run(readAfter(lease, waiting.cursor, { max: 1 }))).events.map(event => event.data.taskId)
        ).toEqual([shown])
      })
    )

    it.live('returns an empty batch without waiting once until has passed, and times an open read out at until', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const cursor = yield* run(latest(lease))
        const now = wallClockMillis()

        expect(
          yield* run(readAfter(lease, cursor, { wait: { deferredName: 'next_events/late', until: toDate(now - 1) } }))
        ).toEqual({ events: [], cursor })
        expect(
          yield* run(
            readAfter(lease, cursor, { wait: { deferredName: 'next_events/events', until: toDate(now + 50) } })
          )
        ).toMatchObject({ waiting: true })

        yield* run(Effect.flatMap(KitmanDb, db => db.transaction(tx => expireEventWaits(tx, toDate(now + 1_000)))))

        expect((yield* run(withStore(store => store.journal(admitted.id)))).deferreds).toEqual({
          'next_events/events': journalFailure(JournalWaitTimedOut.make({ step: 'events', event: nextEventsWait }))
        })
      })
    )

    it.live(
      'skips, as a whole, an Event of a Task in a private Team its Delivery Owner cannot read, and moves the cursor past it',
      () =>
        Effect.gen(function* () {
          const privateTeamId = `${id}-events-private`

          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                yield* seedTeam(db, { workspaceId, teamId: privateTeamId, key: 'EVP' })
                yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
              })
            )
          )

          const admitted = yield* run(admit())
          const lease = leaseOf(yield* run(claimRun(admitted.id)))
          const hidden = yield* run(seededTask(privateTeamId, 'EVP', 1))
          const shown = yield* run(seededTask(`${id}-team`, 'GRT', 86634))
          const cursor = yield* run(latest(lease))

          yield* run(record(stateChanged(hidden, privateTeamId, 1)))

          const skipped = yield* run(readAfter(lease, cursor))

          expect(skipped.events).toEqual([])
          expect(skipped.cursor).toBeGreaterThan(cursor)

          yield* run(record(stateChanged(shown, `${id}-team`, 1)))

          expect((yield* run(readAfter(lease, cursor))).events.map(event => event.data.taskId)).toEqual([shown])
        })
    )

    it.live('refuses a type no reader is registered for, before reading anything', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))

        expect(
          yield* failure(
            withStore(store => store.readEvents(lease, { step: 'events', types: ['change_request.closed'], after: 0 }))
          )
        ).toBe('unsupported_event_type')
      })
    )

    const deferredsOf = (runId: string) =>
      Effect.map(
        withStore(store => store.journal(runId)),
        journal => journal.deferreds
      )

    const openFor = (lease: ProgramLease, cursor: number, more?: Partial<EventRead>) =>
      readAfter(lease, cursor, {
        wait: { deferredName: 'next_events/events', until: toDate(wallClockMillis() + 600_000) },
        ...more
      })

    it.live('neither reads nor wakes on any Event for a Delivery Owner no longer in the Workspace', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86636))
        const cursor = yield* run(latest(lease))

        yield* run(
          withDb(db =>
            db
              .update(runs)
              .set({
                triggerJson: sql`jsonb_set(${runs.triggerJson}, '{metadata,requestedByUserId}', to_jsonb(${`${id}-former-member`}::text))`
              })
              .where(eq(runs.id, admitted.id))
          )
        )

        expect(yield* run(openFor(lease, cursor))).toMatchObject({ events: [], waiting: true })

        yield* run(record(stateChanged(taskId, `${id}-team`, 1)))

        expect(yield* run(deferredsOf(admitted.id))).toEqual({})
        expect((yield* run(readAfter(lease, cursor))).events).toEqual([])
      })
    )

    it.live("keeps a nextEvents read and a waitFor on a type named like the read's wait apart", () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86637))
        const cursor = yield* run(latest(lease))

        expect(yield* run(openFor(lease, cursor))).toMatchObject({ waiting: true })
        yield* run(
          withDb(db =>
            db.insert(runEventWaits).values({
              runId: admitted.id,
              deferredName: 'wait_for/custom',
              step: 'custom',
              eventType: nextEventsWait,
              filterJson: { taskId },
              startedAt: toDate(wallClockMillis() - 1_000),
              timeoutAt: toDate(wallClockMillis() + 600_000)
            })
          )
        )

        const custom = { ...stateChanged(taskId, `${id}-team`, 1), eventType: nextEventsWait }

        yield* run(record(custom))

        expect(yield* run(deferredsOf(admitted.id))).toEqual({
          'wait_for/custom': journalSuccess({ type: nextEventsWait, payload: custom.payload.data })
        })
      })
    )

    it.live('does not wake an open read on an Event at or before the cursor it saved', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86638))
        const ahead = (yield* run(latest(lease))) + 1_000

        expect(yield* run(openFor(lease, ahead))).toEqual({ events: [], cursor: ahead, waiting: true })

        const [saved] = yield* run(
          withDb(db =>
            db
              .select({ filter: runEventWaits.filterJson, kind: runEventWaits.kind })
              .from(runEventWaits)
              .where(eq(runEventWaits.runId, admitted.id))
          )
        )

        expect(saved).toMatchObject({ kind: 'next_events', filter: { after: ahead } })

        yield* run(record(stateChanged(taskId, `${id}-team`, 1)))

        expect(yield* run(deferredsOf(admitted.id))).toEqual({})
      })
    )

    it.live('reads and wakes on a correlation only when its value is the same JSON value', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86639))
        const cursor = yield* run(latest(lease))
        // Not a Mission or Vision, which a reader would have to see.
        const correlate = { parentRunId: '42' }

        expect(yield* run(openFor(lease, cursor, { correlate }))).toMatchObject({ waiting: true })

        const numbered = stateChanged(taskId, `${id}-team`, 1)

        yield* run(record({ ...numbered, correlation: { ...numbered.correlation, parentRunId: 42 } }))

        expect(yield* run(deferredsOf(admitted.id))).toEqual({})
        expect((yield* run(readAfter(lease, cursor, { correlate }))).events).toEqual([])

        const named = stateChanged(taskId, `${id}-team`, 2)

        yield* run(record({ ...named, correlation: { ...named.correlation, parentRunId: '42' } }))

        expect(yield* run(deferredsOf(admitted.id))).toEqual({
          'next_events/events': journalSuccess({ type: nextEventsWait, payload: {} })
        })
        expect((yield* run(readAfter(lease, cursor, { correlate }))).events.map(event => event.data.toStateId)).toEqual(
          ['state-2']
        )
      })
    )

    it.live('leaves an open read to time out when its matching Event is recorded after until', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86640))
        const cursor = yield* run(latest(lease))
        const until = toDate(wallClockMillis() + 200)

        expect(
          yield* run(readAfter(lease, cursor, { wait: { deferredName: 'next_events/events', until } }))
        ).toMatchObject({ waiting: true })

        yield* Effect.sleep('300 millis')
        yield* run(record(stateChanged(taskId, `${id}-team`, 1)))

        expect(yield* run(deferredsOf(admitted.id))).toEqual({})

        yield* run(
          Effect.flatMap(KitmanDb, db => db.transaction(tx => expireEventWaits(tx, toDate(wallClockMillis()))))
        )

        expect(yield* run(deferredsOf(admitted.id))).toEqual({
          'next_events/events': journalFailure(JournalWaitTimedOut.make({ step: 'events', event: nextEventsWait }))
        })
      })
    )

    it.live('ends a batch before it outgrows one journal entry, with the cursor where the next read goes on', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86641))
        const cursor = yield* run(latest(lease))
        const note = 'n'.repeat(60_000)

        for (const version of [1, 2, 3, 4, 5]) {
          const moved = stateChanged(taskId, `${id}-team`, version)
          const data = RuntimeType.isJsonObject(moved.payload.data) ? { ...moved.payload.data, note } : { note }

          yield* run(record({ ...moved, payload: { ...moved.payload, data } }))
        }

        const first = yield* run(readAfter(lease, cursor))
        const states = first.events.map(event => event.data.toStateId)

        expect(first.more).toBe(true)
        expect(first.cursor).toBe(first.events.at(-1)?.sequence)
        expect(journalEntryBytes(journalSuccess(first))).toBeLessThanOrEqual(journalEntryMaxBytes)

        const rest = yield* run(readAfter(lease, first.cursor))

        expect(rest.more).toBeUndefined()
        expect([...states, ...rest.events.map(event => event.data.toStateId)]).toEqual([
          'state-1',
          'state-2',
          'state-3',
          'state-4',
          'state-5'
        ])
      })
    )

    it.live('reads on with a batch cut short only up to the Events recorded when it began', () =>
      Effect.gen(function* () {
        const admitted = yield* run(admit())
        const lease = leaseOf(yield* run(claimRun(admitted.id)))
        const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86642))
        const cursor = yield* run(latest(lease))
        const note = 'n'.repeat(60_000)

        const recordLarge = (version: number) => {
          const moved = stateChanged(taskId, `${id}-team`, version)
          const data = RuntimeType.isJsonObject(moved.payload.data) ? { ...moved.payload.data, note } : { note }

          return run(record({ ...moved, payload: { ...moved.payload, data } }))
        }

        for (const version of [1, 2, 3, 4, 5]) yield* recordLarge(version)

        const first = yield* run(readAfter(lease, cursor))

        expect(first.more).toBe(true)
        expect(first.through).toBeGreaterThan(first.cursor)
        const through = first.through ?? 0

        yield* recordLarge(6)

        const states = first.events.map(event => event.data.toStateId)
        let last = first

        while (last.more === true) {
          last = yield* run(readAfter(lease, last.cursor, { through }))
          states.push(...last.events.map(event => event.data.toStateId))
        }

        expect(states).toEqual(['state-1', 'state-2', 'state-3', 'state-4', 'state-5'])
        expect(last.cursor).toBe(through)
        expect((yield* run(readAfter(lease, last.cursor))).events.map(event => event.data.toStateId)).toEqual([
          'state-6'
        ])
      })
    )

    describe('top-level Runs a Run starts with startRun', () => {
      const settledAfter = (lease: ProgramLease, after: number, correlate: EventRead['correlate']) =>
        readAfter(lease, after, { types: [runSettledEvent], ...(correlate === undefined ? undefined : { correlate }) })

      /** The cursor past every `run.settled` recorded so far. */
      const settledCursor = (lease: ProgramLease) =>
        Effect.gen(function* () {
          let batch = yield* readAfter(lease, 0, { types: [runSettledEvent] })

          while (batch.more === true) batch = yield* readAfter(lease, batch.cursor, { types: [runSettledEvent] })

          return batch.cursor
        })

      const startRun = (lease: ProgramLease, step: string, idempotencyKey?: string) =>
        withStore(store =>
          store.startRun(lease, {
            step,
            loop: loopSlug,
            input: { name: step },
            ...(idempotencyKey === undefined ? undefined : { idempotencyKey })
          })
        )

      const startedChildOf = (lease: ProgramLease, input: JsonObject) =>
        Effect.map(
          withStore(store =>
            store.admitChild(lease, { step: 'child', loop: loopSlug, input, deferredName: 'call/child' })
          ),
          child => child.runId
        )

      it.live(
        'a later Run starting with the same idempotency key follows the first Run by its id and reads its result',
        () =>
          Effect.gen(function* () {
            const first = yield* run(admit())
            const firstLease = leaseOf(yield* run(claimRun(first.id)))
            const key = `plan:${createId()}`
            const started = yield* run(startRun(firstLease, 'plan', key))

            expect(started).toEqual({ runId: expect.any(String), status: 'running', startedByRunId: first.id })

            const startedLease = leaseOf(yield* run(claimRun(started.runId)))
            const second = yield* run(admit())
            const secondLease = leaseOf(yield* run(claimRun(second.id)))
            const cursor = yield* run(settledCursor(secondLease))

            expect(yield* run(startRun(secondLease, 'replan', key))).toEqual(started)
            expect(yield* run(withStore(store => store.runResult(secondLease, { runId: started.runId })))).toEqual({
              runId: started.runId,
              loop: loopSlug,
              status: 'running',
              startedByRunId: first.id,
              teamId: `${id}-team`,
              input: { name: 'plan' },
              repoBindingId: `${id}-repo`
            })

            yield* run(
              withStore(store => store.finish(startedLease, { status: 'completed', output: { planned: true } }))
            )

            const batch = yield* run(settledAfter(secondLease, cursor, { runId: started.runId }))

            expect(batch.events.map(event => ({ correlation: event.correlation, data: event.data }))).toEqual([
              {
                correlation: { runId: started.runId, startedByRunId: first.id },
                data: {
                  runId: started.runId,
                  startedByRunId: first.id,
                  loop: loopSlug,
                  status: 'completed',
                  output: { planned: true }
                }
              }
            ])
            expect(
              (yield* run(settledAfter(secondLease, cursor, { startedByRunId: first.id }))).events.map(
                event => event.data.runId
              )
            ).toEqual([started.runId])
            expect(yield* run(withStore(store => store.runResult(secondLease, { runId: started.runId })))).toEqual({
              runId: started.runId,
              loop: loopSlug,
              status: 'completed',
              startedByRunId: first.id,
              teamId: `${id}-team`,
              input: { name: 'plan' },
              repoBindingId: `${id}-repo`,
              output: { planned: true }
            })
          })
      )

      it.live(
        'a Run with no Team starts one in the Team of the repository it names, whose child reads its ChangeRequest',
        () =>
          Effect.gen(function* () {
            const starter = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(starter.id)))
            const repoBindingId = `${id}-repo`
            const changeRequestId = `${id}-team-of-input-${createId()}`
            const now = toDate(wallClockMillis())

            yield* run(
              withDb(db =>
                Effect.all([
                  db.update(runs).set({ teamId: null }).where(eq(runs.id, starter.id)),
                  db.insert(changeRequests).values({
                    id: changeRequestId,
                    workspaceId,
                    teamId,
                    repoBindingId,
                    provider: 'gitlab',
                    host: 'gitlab.com',
                    owner: repositoryOwner,
                    repositoryName: 'platform',
                    providerRepositoryId: '42',
                    url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/9961`,
                    externalId: '9961',
                    title: 'Land the Mission branch',
                    sourceBranch: `integration/${changeRequestId}`,
                    targetBranch: 'master',
                    status: 'open',
                    lastObservedAt: now,
                    createdByActorType: 'human',
                    createdByActorId: 'user-1',
                    createdAt: now,
                    updatedAt: now
                  })
                ])
              )
            )

            const start = (step: string, input: JsonObject) =>
              run(withStore(store => store.startRun(lease, { step, loop: loopSlug, input })))

            const teamOf = (runId: string) =>
              Effect.map(
                run(withDb(db => db.select({ teamId: runs.teamId }).from(runs).where(eq(runs.id, runId)))),
                rows => rows[0]?.teamId
              )

            const land = yield* start('land', { name: 'land', repoBindingId })
            const shepherd = yield* start('shepherd', { name: 'shepherd', changeRequestId })
            const plain = yield* start('plain', { name: 'plain' })
            const set = yield* start('set', { name: 'set', repositories: [{ repoBindingId }] })

            expect(yield* teamOf(land.runId)).toBe(teamId)
            expect(yield* teamOf(set.runId)).toBe(teamId)
            expect(yield* teamOf(shepherd.runId)).toBe(teamId)
            expect(yield* teamOf(plain.runId)).toBeNull()

            yield* run(withDb(db => db.update(runs).set({ status: 'canceled' }).where(eq(runs.id, shepherd.runId))))

            const child = yield* run(
              startedChildOf(leaseOf(yield* run(claimRun(land.runId))), { name: 'child', changeRequestId })
            )

            const childLease = leaseOf(yield* run(claimRun(child)))

            yield* run(
              withDb(db =>
                db
                  .update(runs)
                  .set({ grantedCapabilities: ['read_change_request'] })
                  .where(eq(runs.id, child))
              )
            )

            expect(
              yield* run(
                withStore(store =>
                  store.hostEffectTarget(childLease, { capability: 'read_change_request', changeRequestId })
                )
              )
            ).toMatchObject({ workspaceId, teamId })
          })
      )

      it.live(
        "refuses a ChangeRequest or repository its Delivery Owner may not see, and another Team's, binding no Run",
        () =>
          Effect.gen(function* () {
            const key = createId()
            const hiddenTeam = `${id}-start-hidden-${key}`
            const otherTeam = `${id}-start-other-${key}`
            const hiddenRepository = `${hiddenTeam}-repo`
            const sharedRepository = `${id}-repo`
            const now = toDate(wallClockMillis())
            const starter = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(starter.id)))

            const changeOf = (name: string, change: { teamId: string | null; repoBindingId: string }) => {
              const changeRequestId = `${name}-${key}`

              return {
                id: changeRequestId,
                workspaceId,
                ...change,
                provider: 'gitlab' as const,
                host: 'gitlab.com',
                owner: repositoryOwner,
                repositoryName: 'platform',
                providerRepositoryId: '42',
                url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/${changeRequestId}`,
                externalId: changeRequestId,
                title: name,
                sourceBranch: `integration/${changeRequestId}`,
                targetBranch: 'master',
                status: 'open' as const,
                lastObservedAt: now,
                createdByActorType: 'human' as const,
                createdByActorId: 'user-1',
                createdAt: now,
                updatedAt: now
              }
            }

            const hidden = changeOf('hidden', { teamId: hiddenTeam, repoBindingId: hiddenRepository })
            const unowned = changeOf('unowned', { teamId: null, repoBindingId: sharedRepository })
            const unownedInHidden = changeOf('unowned-hidden', { teamId: null, repoBindingId: hiddenRepository })
            const own = changeOf('own', { teamId, repoBindingId: sharedRepository })
            const others = changeOf('others', { teamId: otherTeam, repoBindingId: sharedRepository })
            // Recorded in the public Team before its repository moved to the private one.
            const beforeMove = changeOf('before-move', { teamId, repoBindingId: hiddenRepository })

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  yield* seedTeam(db, { workspaceId, teamId: hiddenTeam, key: 'SRH' })
                  yield* seedTeam(db, { workspaceId, teamId: otherTeam, key: 'SRO' })
                  yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, hiddenTeam))
                  yield* db.insert(repoBindings).values({
                    id: hiddenRepository,
                    workspaceId,
                    teamId: hiddenTeam,
                    provider: 'gitlab',
                    host: 'gitlab.com',
                    owner: repositoryOwner,
                    name: hiddenRepository,
                    defaultTargetBranch: 'master',
                    createdAt: now,
                    updatedAt: now
                  })
                  yield* db.insert(changeRequests).values([hidden, unowned, unownedInHidden, own, others, beforeMove])
                })
              )
            )

            const startIn = (starterTeam: string | null, step: string, input: JsonObject) =>
              Effect.andThen(
                run(withDb(db => db.update(runs).set({ teamId: starterTeam }).where(eq(runs.id, starter.id)))),
                run(
                  withStore(store =>
                    store.startRun(lease, { step, loop: loopSlug, input: { name: step, ...input } })
                  ).pipe(
                    Effect.as('started'),
                    Effect.catch(refused =>
                      Effect.succeed(refused instanceof ApplicationError ? refused.code : String(refused))
                    )
                  )
                )
              )

            for (const starterTeam of [null, teamId]) {
              const refusal = (step: string, input: JsonObject) =>
                startIn(starterTeam, `${step}:${starterTeam ?? 'none'}`, input)

              expect(yield* refusal('repository', { repoBindingId: hiddenRepository })).toBe('repo_binding_not_found')
              expect(
                yield* refusal('listed-repository', {
                  repositories: [{ repoBindingId: sharedRepository }, { repoBindingId: hiddenRepository }]
                })
              ).toBe('repo_binding_not_found')
              expect(yield* refusal('no-repository', { repoBindingId: `no-${key}` })).toBe('repo_binding_not_found')
              expect(yield* refusal('change', { changeRequestId: hidden.id })).toBe('change_request_not_found')
              expect(yield* refusal('no-change', { changeRequestId: `no-${key}` })).toBe('change_request_not_found')
              expect(yield* refusal('merged', { mergedChangeRequestId: hidden.id })).toBe('change_request_not_found')
              expect(yield* refusal('unowned-hidden', { changeRequestId: unownedInHidden.id })).toBe(
                'change_request_not_found'
              )
              expect(yield* refusal('both', { changeRequestId: unowned.id, repoBindingId: hiddenRepository })).toBe(
                'repo_binding_not_found'
              )
            }

            yield* run(
              withDb(db =>
                db.insert(teamMembers).values({ id: createId(), teamId: hiddenTeam, userId: 'user-1', createdAt: now })
              )
            )

            expect(yield* startIn(teamId, 'cross-repository', { repoBindingId: hiddenRepository })).toBe('step_refused')
            expect(yield* startIn(teamId, 'cross-change', { changeRequestId: others.id })).toBe('step_refused')

            for (const starterTeam of [null, teamId]) {
              const refusal = (step: string, input: JsonObject) =>
                startIn(starterTeam, `${step}:${starterTeam ?? 'none'}`, input)

              expect(yield* refusal('moved', { changeRequestId: beforeMove.id })).toBe('step_refused')
              expect(yield* refusal('moved-merged', { mergedChangeRequestId: beforeMove.id })).toBe('step_refused')
              expect(
                yield* refusal('moved-behind', {
                  changeRequestId: own.id,
                  mergedChangeRequestId: beforeMove.id,
                  repoBindingId: sharedRepository
                })
              ).toBe('step_refused')
              expect(
                yield* refusal('mixed-set', {
                  repositories: [{ repoBindingId: sharedRepository }, { repoBindingId: hiddenRepository }]
                })
              ).toBe('step_refused')
            }

            expect(yield* startIn(null, 'teamless', { changeRequestId: unownedInHidden.id })).toBe('step_refused')
            expect(
              yield* startIn(null, 'merged-elsewhere', {
                mergedChangeRequestId: own.id,
                repoBindingId: hiddenRepository
              })
            ).toBe('step_refused')

            expect(
              yield* run(withDb(db => db.select({ id: runs.id }).from(runs).where(eq(runs.startedByRunId, starter.id))))
            ).toEqual([])

            expect(yield* startIn(null, 'member', { repoBindingId: hiddenRepository })).toBe('started')
            expect(
              yield* run(
                withDb(db =>
                  db
                    .select({ teamId: runs.teamId, repoBindingId: runs.repoBindingId })
                    .from(runs)
                    .where(eq(runs.startedByRunId, starter.id))
                )
              )
            ).toEqual([{ teamId: hiddenTeam, repoBindingId: hiddenRepository }])
          })
      )

      it.live('puts the Run in the Team it names, which its Delivery Owner must see', () =>
        Effect.gen(function* () {
          const privateTeam = `${id}-start-private-${createId()}`

          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                yield* seedTeam(db, { workspaceId, teamId: privateTeam, key: 'SPT' })
                yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeam))
              })
            )
          )

          const starter = yield* run(admit())
          const lease = leaseOf(yield* run(claimRun(starter.id)))

          const start = withStore(store =>
            store.startRun(lease, { step: 'private', loop: loopSlug, input: { name: 'private' }, teamId: privateTeam })
          )

          expect((yield* run(Effect.flip(start))).message).toBe('Team not found')

          yield* run(
            withDb(db => db.insert(teamMembers).values({ id: createId(), teamId: privateTeam, userId: 'user-1' }))
          )

          const { runId } = yield* run(start)

          expect(yield* run(withStore(store => store.runResult(lease, { runId })))).toMatchObject({
            teamId: privateTeam
          })

          const seenByOther = yield* run(
            withDb(db =>
              Effect.map(
                db
                  .select({ seen: sql<boolean>`${readableRun({ person: 'user-2' })}` })
                  .from(runs)
                  .where(eq(runs.id, runId)),
                ([row]) => row?.seen
              )
            )
          )

          expect(seenByOther).toBe(false)
        })
      )

      describe('one that failed, as a PM reads it', () => {
        const failedWith = (failureSummary: string) =>
          Effect.gen(function* () {
            const starter = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(starter.id)))
            const { runId } = yield* run(startRun(lease, `fails-${createId()}`))
            const startedLease = leaseOf(yield* run(claimRun(runId)))

            yield* run(withStore(store => store.finish(startedLease, { status: 'failed', failureSummary })))

            return (yield* run(withStore(store => store.runResult(lease, { runId })))).failure
          })

        it.live('names the error its Loop failed with as its code, and none outside the catalog', () =>
          Effect.gen(function* () {
            const summary = 'ReviewNotConverging: Plan review did not converge after 1 revision'

            expect(yield* failedWith(summary)).toEqual({ summary, code: 'ReviewNotConverging' })
            expect(yield* failedWith('PaymentLeaked: 4242')).toMatchObject({ code: 'unknown' })
          })
        )

        it.live('names a stopped Runner when the Step that failed it kept losing its own', () =>
          Effect.gen(function* () {
            const starter = yield* run(admit())
            const starterLease = leaseOf(yield* run(claimRun(starter.id)))
            const { runId } = yield* run(startRun(starterLease, 'loses-its-runner'))
            const lease = leaseOf(yield* run(claimRun(runId)))

            yield* run(launchStep(lease, 'build'))
            yield* run(withStore(store => store.suspend(lease)))

            for (let lost = 0; lost < lossesLimit; lost++) yield* loseStepOn(runId, runnerId)

            const resumed = leaseOf(yield* run(claimRun(runId)))

            yield* run(
              withStore(store =>
                store.finish(resumed, {
                  status: 'failed',
                  failureSummary: `StepFailed: Step "build" failed: ${failedRunner}`
                })
              )
            )

            expect((yield* run(withStore(store => store.runResult(starterLease, { runId })))).failure).toMatchObject({
              code: 'RunnerStopped'
            })
          })
        )

        it.live("leaves its summary and its plan's concerns out for a lead who cannot see the Plan's Team", () =>
          Effect.gen(function* () {
            const privateTeam = `${id}-unsettled-private-${createId()}`
            const concern = 'api bundles two domains'
            const failureSummary = `ReviewNotConverging: Still raised: ${concern}`

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  yield* seedTeam(db, { workspaceId, teamId: privateTeam, key: 'UPT' })
                  yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeam))
                  yield* db.insert(teamMembers).values({ id: createId(), teamId: privateTeam, userId: 'user-1' })
                })
              )
            )

            const pm = yield* run(admit())
            const pmLease = leaseOf(yield* run(claimRun(pm.id)))

            const startPlan = (step: string) =>
              run(
                withStore(store =>
                  store.startRun(pmLease, { step, loop: loopSlug, input: { name: step }, teamId: privateTeam })
                )
              )

            const { runId } = yield* startPlan('plan')

            const claimPlan = Effect.gen(function* () {
              const claimed = yield* run(
                withStore(store =>
                  store.claimOrchestration({
                    workspaceId,
                    teamIds: [privateTeam],
                    runnerId,
                    runnerReplicaId: replicaA,
                    capacitySlot: 'slot-1',
                    idempotencyKey: createId(),
                    leaseDurationSeconds: 60
                  })
                )
              )

              return claimed === undefined
                ? yield* new TestFailure({ message: 'the private Team has no Plan Run to claim' })
                : leaseOf(claimed)
            })

            const planLease = yield* claimPlan

            yield* run(
              withStore(store =>
                Effect.gen(function* () {
                  yield* store.storeArtifact(planLease, {
                    step: 'unsettled-plan',
                    kind: 'plan_unsettled',
                    title: 'Not settled: SSO',
                    text: concern,
                    data: { concerns: [{ id: 'c1', concern }] }
                  })
                  yield* store.finish(planLease, { status: 'failed', failureSummary })
                })
              )
            )

            yield* startPlan('plan-again')

            const againLease = yield* claimPlan

            const readAs = (lease: ProgramLease, kind: string) =>
              withStore(store => store.runArtifact(lease, { runId, kind }))

            // The next Plan Run is in the same Team, so it reads what the last one kept.
            expect(yield* run(readAs(againLease, 'plan_unsettled'))).toEqual({
              artifact: {
                artifactId: expect.any(String),
                title: 'Not settled: SSO',
                text: concern,
                data: { concerns: [{ id: 'c1', concern }] }
              }
            })
            expect(yield* run(readAs(againLease, 'plan_spec'))).toEqual({})
            expect(yield* run(Effect.flip(readAs(againLease, 'transcripts')))).toMatchObject({ code: 'step_refused' })

            // Everyone in the Workspace reads the PM's Run, so it is given the code and none of the concerns.
            expect((yield* run(Effect.flip(readAs(pmLease, 'plan_unsettled')))).message).toBe(`Run ${runId} not found`)

            const { failure } = yield* run(withStore(store => store.runResult(pmLease, { runId })))

            expect(failure?.code).toBe('ReviewNotConverging')

            const shownTo = (person: string) =>
              run(
                Effect.gen(function* () {
                  const plans = yield* withDb(db =>
                    db
                      .select({ summary: runs.failureSummary })
                      .from(runs)
                      .where(and(eq(runs.id, runId), readableRun({ person })))
                  )

                  const artifacts = yield* withStore(store => store.lineageArtifacts(runId, { person }))

                  return { plans, artifacts: artifacts.map(({ text }) => text) }
                })
              )

            expect(yield* shownTo('user-2')).toEqual({ plans: [], artifacts: [] })
            expect(yield* shownTo('user-1')).toEqual({
              plans: [{ summary: failureSummary }],
              artifacts: [concern]
            })
          })
        )

        it.live.each(['Mission', 'Vision'] as const)(
          'hands what it kept for a private %s only to a Run that no one outside it reads',
          kind =>
            Effect.gen(function* () {
              const scopeId = `${id}-kept-${createId()}`

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    const secret = {
                      id: scopeId,
                      workspaceId,
                      name: 'Secret',
                      status: 'active' as const,
                      visibility: 'private' as const
                    }

                    if (kind === 'Mission') {
                      yield* db.insert(missions).values(secret)
                      yield* db.insert(missionMembers).values({ missionId: scopeId, userId: 'user-1' })
                    } else {
                      yield* db.insert(visions).values(secret)
                      yield* db.insert(visionMembers).values({ visionId: scopeId, userId: 'user-1' })
                    }
                  })
                )
              )

              const starter = yield* run(admit())
              const starterLease = leaseOf(yield* run(claimRun(starter.id)))

              const startInside = (step: string) =>
                Effect.gen(function* () {
                  const { runId } = yield* run(
                    withStore(store =>
                      store.startRun(starterLease, {
                        step,
                        loop: loopSlug,
                        input: { name: step },
                        ...(kind === 'Mission' ? { missionId: scopeId } : { visionId: scopeId })
                      })
                    )
                  )

                  return { runId, lease: leaseOf(yield* run(claimRun(runId))) }
                })

              const source = yield* startInside('plan')

              yield* run(
                withStore(store =>
                  store.storeArtifact(source.lease, { step: 'kept', kind: 'plan', title: 'Plan', text: 'secret plan' })
                )
              )

              const readAs = (lease: ProgramLease) =>
                withStore(store => store.runArtifact(lease, { runId: source.runId, kind: 'plan' }))

              const inside = yield* startInside('plan-again')
              const kept = { artifact: { text: 'secret plan' } }

              expect((yield* run(Effect.flip(readAs(starterLease)))).message).toBe(`Run ${source.runId} not found`)
              expect(yield* run(readAs(inside.lease))).toMatchObject(kept)

              // Everyone who may read its parent is handed what a Child Run reads.
              yield* run(
                withDb(db => db.update(runs).set({ parentRunId: starter.id }).where(eq(runs.id, inside.runId)))
              )
              expect((yield* run(Effect.flip(readAs(inside.lease)))).message).toBe(`Run ${source.runId} not found`)

              yield* run(
                withDb(db =>
                  kind === 'Mission'
                    ? db.update(missions).set({ visibility: 'workspace' }).where(eq(missions.id, scopeId))
                    : db.update(visions).set({ visibility: 'workspace' }).where(eq(visions.id, scopeId))
                )
              )
              expect(yield* run(readAs(starterLease))).toMatchObject(kept)
            })
        )
      })

      it.live('refuses a Loop that needs a capability the starting Run was not granted', () =>
        Effect.gen(function* () {
          const starter = yield* run(admit())
          const lease = leaseOf(yield* run(claimRun(starter.id)))

          const refusal = yield* run(
            Effect.flip(withStore(store => store.startRun(lease, { step: 'writes', loop: writerSlug, input: {} })))
          )

          expect(refusal instanceof ApplicationError ? refusal.code : refusal).toBe('loop_capability_missing')
          expect(
            yield* run(withDb(db => db.select({ id: runs.id }).from(runs).where(eq(runs.startedByRunId, starter.id))))
          ).toEqual([])
        })
      )

      it.live("a Run an unattended Run starts is unattended, and takes a Question's default at once", () =>
        Effect.gen(function* () {
          const starter = yield* run(admit())

          yield* run(
            withDb(db =>
              db
                .update(runs)
                .set({
                  triggerJson: {
                    event: 'schedule.fired',
                    eventId: createId(),
                    occurredAt: toIso(wallClockMillis()),
                    metadata: { requestedByUserId: 'user-1' }
                  }
                })
                .where(eq(runs.id, starter.id))
            )
          )

          const started = yield* run(startRun(leaseOf(yield* run(claimRun(starter.id))), 'unattended'))
          const startedLease = leaseOf(yield* run(claimRun(started.runId)))

          const question = yield* run(
            withStore(store =>
              store.putQuestion(startedLease, {
                step: 'fix',
                prompt: 'Start a fix?',
                options: ['Start a fix', 'Not now'],
                default: 'Not now',
                deferredName: 'ask/fix'
              })
            )
          )

          expect(question).toMatchObject({ status: 'answered', answer: { value: 'Not now', byDefault: true } })
        })
      )

      it.live('two Runs starting at once with the same idempotency key get the one Run', () =>
        Effect.gen(function* () {
          const [first, second] = yield* Effect.all([run(admit()), run(admit())])
          const firstLease = leaseOf(yield* run(claimRun(first.id)))
          const secondLease = leaseOf(yield* run(claimRun(second.id)))
          const key = `plan:${createId()}`

          const [a, b] = yield* Effect.all(
            [run(startRun(firstLease, 'plan', key)), run(startRun(secondLease, 'plan', key))],
            {
              concurrency: 2
            }
          )

          expect(b.runId).toBe(a.runId)
        })
      )

      it.live(
        'records run.settled with no Output for a started Run that expires, and a replayed start starts nothing',
        () =>
          Effect.gen(function* () {
            const starter = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(starter.id)))
            const cursor = yield* run(settledCursor(lease))
            const started = yield* run(startRun(lease, 'expires'))

            expect(yield* run(startRun(lease, 'expires'))).toEqual(started)

            const expire = Effect.flatMap(KitmanDb, db =>
              db.transaction(tx =>
                Effect.gen(function* () {
                  const [expired] = yield* tx
                    .update(runs)
                    .set({ status: 'expired', completedAt: toDate(wallClockMillis()) })
                    .where(eq(runs.id, started.runId))
                    .returning()

                  if (expired === undefined) return yield* Effect.die('no expired Run')
                  yield* runSettledEventIn(tx, expired)
                })
              )
            )

            yield* run(expire)

            expect(
              (yield* run(settledAfter(lease, cursor, { startedByRunId: starter.id }))).events.map(event => event.data)
            ).toEqual([{ runId: started.runId, startedByRunId: starter.id, loop: loopSlug, status: 'expired' }])
            expect(yield* run(startRun(lease, 'expires'))).toEqual({ ...started, status: 'expired' })

            const startedRows = yield* run(
              withDb(db =>
                db
                  .select({ id: runs.id, parentRunId: runs.parentRunId })
                  .from(runs)
                  .where(eq(runs.startedByRunId, starter.id))
              )
            )

            expect(startedRows).toEqual([{ id: started.runId, parentRunId: null }])
          })
      )
    })

    describe('Child Runs a Run starts without awaiting them', () => {
      const settledAfter = (lease: ProgramLease, after: number, parentRunId: string) =>
        readAfter(lease, after, { types: [runSettledEvent], correlate: { parentRunId } })

      /** A reader Run's lease, and the cursor past every `run.settled` recorded so far. */
      const readerAt = Effect.gen(function* () {
        const reader = yield* admit()
        const lease = leaseOf(yield* claimRun(reader.id))
        let batch = yield* readAfter(lease, 0, { types: [runSettledEvent] })

        while (batch.more === true) batch = yield* readAfter(lease, batch.cursor, { types: [runSettledEvent] })

        return { lease, cursor: batch.cursor }
      })

      const startChild = (lease: ProgramLease, step: string) =>
        withStore(store =>
          store.admitChild(lease, { step, loop: loopSlug, input: { name: step }, deferredName: `start_child/${step}` })
        )

      const finishChild = (runId: string, outcome: ProgramOutcome) =>
        Effect.gen(function* () {
          const child = leaseOf(yield* claimRun(runId))

          yield* withStore(store => store.finish(child, outcome))
        })

      it.live('records run.settled with parentRunId as a started child completes, which nextEvents reads by it', () =>
        Effect.gen(function* () {
          const reader = yield* run(readerAt)
          const parent = yield* run(admit())
          const lease = leaseOf(yield* run(claimRun(parent.id)))
          const started = yield* run(startChild(lease, 'build-a'))

          expect(yield* run(startChild(lease, 'build-a'))).toEqual(started)
          expect(started.parentRunId).toBe(parent.id)

          yield* run(withStore(store => store.suspend(lease)))
          yield* run(finishChild(started.runId, { status: 'completed', output: { merged: true } }))

          const batch = yield* run(settledAfter(reader.lease, reader.cursor, parent.id))

          expect(
            batch.events.map(event => ({ type: event.type, correlation: event.correlation, data: event.data }))
          ).toEqual([
            {
              type: 'run.settled',
              correlation: { runId: started.runId, parentRunId: parent.id },
              data: {
                runId: started.runId,
                parentRunId: parent.id,
                loop: loopSlug,
                status: 'completed',
                step: 'build-a',
                output: { merged: true }
              }
            }
          ])
          expect((yield* run(withStore(store => store.journal(parent.id)))).deferreds).toEqual({})
          expect((yield* run(settledAfter(reader.lease, reader.cursor, createId()))).events).toEqual([])
        })
      )

      it.live('records one run.settled with no Output for a child that expires and one for a child that fails', () =>
        Effect.gen(function* () {
          const reader = yield* run(readerAt)
          const parent = yield* run(admit())
          const lease = leaseOf(yield* run(claimRun(parent.id)))
          const failing = yield* run(startChild(lease, 'fails'))
          const expiring = yield* run(startChild(lease, 'expires'))

          yield* run(withStore(store => store.suspend(lease)))
          yield* run(finishChild(failing.runId, { status: 'failed', failureSummary: 'The agent gave up' }))

          const expire = Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const [expired] = yield* tx
                  .update(runs)
                  .set({ status: 'expired', completedAt: toDate(wallClockMillis()) })
                  .where(eq(runs.id, expiring.runId))
                  .returning()

                if (expired === undefined) return yield* Effect.die('no expired child')
                yield* runSettledEventIn(tx, expired)
                // The same transition recorded again is the one Event.
                yield* runSettledEventIn(tx, expired)
              })
            )
          )

          yield* run(expire)

          const batch = yield* run(settledAfter(reader.lease, reader.cursor, parent.id))

          expect(batch.events.map(event => event.data)).toEqual([
            {
              runId: failing.runId,
              parentRunId: parent.id,
              loop: loopSlug,
              status: 'failed',
              step: 'fails',
              failure: { summary: 'The agent gave up', code: expect.any(String) }
            },
            { runId: expiring.runId, parentRunId: parent.id, loop: loopSlug, status: 'expired', step: 'expires' }
          ])
        })
      )

      it.live("stops one started child with its reason and leaves the other running; refuses another Run's child", () =>
        Effect.gen(function* () {
          const reader = yield* run(readerAt)
          const parent = yield* run(admit())
          const lease = leaseOf(yield* run(claimRun(parent.id)))
          const first = yield* run(startChild(lease, 'first'))
          const second = yield* run(startChild(lease, 'second'))
          const other = yield* run(admit())
          const otherLease = leaseOf(yield* run(claimRun(other.id)))
          const theirs = yield* run(startChild(otherLease, 'theirs'))

          const stopped = yield* run(
            withStore(store => store.stopChild(lease, { runId: first.runId, reason: 'Superseded by a narrower Task' }))
          )

          expect(stopped).toMatchObject({ runId: first.runId, status: 'canceled', step: 'first' })
          expect(
            yield* run(withStore(store => store.stopChild(lease, { runId: first.runId, reason: 'Again' })))
          ).toEqual(stopped)

          const refused = yield* run(
            Effect.flip(withStore(store => store.stopChild(lease, { runId: theirs.runId, reason: 'Mine now' })))
          )

          expect(refused).toMatchObject({ code: 'run_not_child' })

          const rows = yield* run(
            withDb(db =>
              db
                .select({ id: runs.id, status: runs.status, failureSummary: runs.failureSummary })
                .from(runs)
                .where(inArray(runs.id, [first.runId, second.runId, theirs.runId]))
            )
          )

          expect(Object.fromEntries(rows.map(row => [row.id, [row.status, row.failureSummary]]))).toEqual({
            [first.runId]: ['canceled', 'Superseded by a narrower Task'],
            [second.runId]: [expect.not.stringMatching(/canceled|completed|failed|expired/), null],
            [theirs.runId]: [expect.not.stringMatching(/canceled|completed|failed|expired/), null]
          })
          expect((yield* run(withStore(store => store.childRuns(lease)))).map(child => child.runId)).toEqual([
            first.runId,
            second.runId
          ])
          expect(
            (yield* run(settledAfter(reader.lease, reader.cursor, parent.id))).events.map(event => event.data.status)
          ).toEqual(['canceled'])
        })
      )

      it.live('pauses one started child, keeping its open wait, and resumes it while the other runs on', () =>
        Effect.gen(function* () {
          const parent = yield* run(admit())
          const starting = leaseOf(yield* run(claimRun(parent.id)))
          const held = yield* run(startChild(starting, 'held'))
          const free = yield* run(startChild(starting, 'free'))

          yield* run(withStore(store => store.suspend(starting)))

          // A claim suspends what it takes besides the Run it waits for, so both children are taken together.
          const leases = new Map<string, ProgramLease>()

          while (leases.size < 2) {
            const claimed = yield* run(claim(replicaA))

            if (claimed === undefined) continue

            if (claimed.runId === held.runId || claimed.runId === free.runId)
              leases.set(claimed.runId, leaseOf(claimed))
            else yield* run(withStore(store => store.suspend(leaseOf(claimed))))
          }

          const heldLease = leases.get(held.runId)
          const freeLease = leases.get(free.runId)

          if (heldLease === undefined || freeLease === undefined) return yield* Effect.die('a child was not claimed')
          const now = toDate(wallClockMillis())

          yield* run(
            withStore(store =>
              store.recordActivity(heldLease, { name: 'checkpoint', attempt: 1, exit: journalSuccess('built') })
            )
          )
          yield* run(
            withStore(store =>
              store.awaitEvent(heldLease, {
                step: 'approved',
                deferredName: 'wait_for/approved',
                event: 'change_request.closed',
                startedAt: now,
                timeoutAt: toDate(now.getTime() + 600_000)
              })
            )
          )
          yield* run(withStore(store => store.suspend(heldLease)))

          const waitsOf = withDb(db =>
            db
              .select({ deferredName: runEventWaits.deferredName, settledAt: runEventWaits.settledAt })
              .from(runEventWaits)
              .where(eq(runEventWaits.runId, held.runId))
          )

          const before = yield* run(waitsOf)

          yield* run(withDb(db => db.transaction(tx => offerResume(tx, parent.id, toDate(wallClockMillis())))))

          const lease = leaseOf(yield* run(claimRun(parent.id)))
          const paused = yield* run(withStore(store => store.pauseChild(lease, { runId: held.runId, reason: 'Hold' })))

          expect(paused).toMatchObject({ runId: held.runId, paused: true })

          // A wake offers the held child's work again, which no claim takes while it is paused.
          yield* run(withDb(db => db.transaction(tx => offerResume(tx, held.runId, toDate(wallClockMillis())))))
          const claimedWhilePaused: string[] = []

          for (let tries = 0; tries < 10; tries++) {
            const claimed = yield* run(claim(replicaA))

            if (claimed === undefined) break
            claimedWhilePaused.push(claimed.runId)
            yield* run(withStore(store => store.suspend(leaseOf(claimed))))
          }

          expect(claimedWhilePaused).not.toContain(held.runId)

          const otherParent = yield* run(admit())
          const otherLease = leaseOf(yield* run(claimRun(otherParent.id)))

          expect(
            yield* run(
              Effect.flip(withStore(store => store.pauseChild(otherLease, { runId: held.runId, reason: 'Mine' })))
            )
          ).toMatchObject({ code: 'run_not_child' })

          yield* run(withStore(store => store.finish(freeLease, { status: 'completed', output: {} })))

          const resumed = yield* run(
            withStore(store => store.resumeChild(lease, { runId: held.runId, reason: 'Decided' }))
          )

          expect(resumed).toMatchObject({ runId: held.runId, paused: false })

          const continued = leaseOf(yield* run(claimRun(held.runId)))

          yield* run(
            withStore(store =>
              store.recordActivity(continued, { name: 'after-resume', attempt: 1, exit: journalSuccess('went on') })
            )
          )

          expect((yield* run(withStore(store => store.journal(held.runId)))).activities).toEqual({
            'checkpoint/1': journalSuccess('built'),
            'after-resume/1': journalSuccess('went on')
          })
          expect(before).toEqual([{ deferredName: 'wait_for/approved', settledAt: null }])
          expect(yield* run(waitsOf)).toEqual(before)
          expect(
            Object.fromEntries(
              (yield* run(withStore(store => store.childRuns(lease)))).map(child => [child.runId, child.status])
            )
          ).toMatchObject({ [free.runId]: 'completed' })
        })
      )

      it.live("lists a Run's Child Runs with their status through runs.children", () =>
        Effect.gen(function* () {
          const parent = yield* run(admit())
          const lease = leaseOf(yield* run(claimRun(parent.id)))
          const first = yield* run(startChild(lease, 'listed-a'))
          const second = yield* run(startChild(lease, 'listed-b'))

          yield* run(withStore(store => store.stopChild(lease, { runId: first.runId, reason: 'Superseded' })))

          expect(yield* run(withOperations(operations => operations.children(parent.id)))).toEqual([
            { runId: first.runId, loop: loopSlug, step: 'listed-a', status: 'canceled', paused: false },
            { runId: second.runId, loop: loopSlug, step: 'listed-b', status: 'running', paused: false }
          ])
        })
      )

      it.live('refuses to resume a started child a person paused', () =>
        Effect.gen(function* () {
          const parent = yield* run(admit())
          const lease = leaseOf(yield* run(claimRun(parent.id)))
          const child = yield* run(startChild(lease, 'held-by-person'))

          yield* run(
            Effect.flatMap(KitmanDb, db =>
              db.transaction(tx => pauseIn(tx, child.runId, { actorType: 'human', actorId: 'user-1' }))
            )
          )

          expect(
            yield* run(
              Effect.flip(
                withStore(store => store.resumeChild(lease, { runId: child.runId, reason: 'Mine to decide' }))
              )
            )
          ).toMatchObject({ code: 'run_paused_by_another' })
          expect(yield* run(withStore(store => store.childRuns(lease)))).toEqual([
            expect.objectContaining({ runId: child.runId, paused: true })
          ])
        })
      )
    })

    describe('Events a PM drives on', () => {
      const missionOf = (name: string, more?: { readonly visibility?: 'private'; readonly visionId?: string }) =>
        Effect.gen(function* () {
          const missionId = `${id}-mission-${name}-${createId()}`

          yield* withDb(db =>
            db.insert(missions).values({ id: missionId, workspaceId, name, status: 'active', ...more })
          )

          return missionId
        })

      let pmTaskNumber = 87_000

      const taskOf = (missionId: string | undefined, taskTeamId = `${id}-team`, key = 'GRT') =>
        Effect.gen(function* () {
          const taskId = yield* seededTask(taskTeamId, key, (pmTaskNumber += 1))

          if (missionId !== undefined)
            yield* withDb(db => db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId)))

          return taskId
        })

      const privateTeam = (key: string) =>
        Effect.gen(function* () {
          const privateId = `${id}-pm-${key}-${createId()}`

          yield* withDb(db =>
            Effect.gen(function* () {
              yield* seedTeam(db, { workspaceId, teamId: privateId, key })
              yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateId))
            })
          )

          return privateId
        })

      type EndedRun = {
        readonly loopId?: string
        readonly status?: 'completed' | 'failed' | 'canceled' | 'running'
        readonly input?: JsonObject
        readonly output?: JsonObject
        readonly trigger?: { readonly event: string; readonly eventId: string }
        readonly parentRunId?: string
      }

      /** A Release Run, or another Loop's, as it stands when it ends. */
      const releaseRun = (ended: EndedRun = {}) =>
        Effect.gen(function* () {
          const runId = `${id}-release-${createId()}`
          const now = toDate(wallClockMillis())
          const loopId = ended.loopId ?? 'release'
          const status = ended.status ?? 'completed'

          const [row] = yield* withDb(db =>
            db
              .insert(runs)
              .values({
                id: runId,
                workspaceId,
                teamId,
                loopId,
                resourceVersion: 1,
                claimable: false,
                resumeRequested: false,
                createdAt: now,
                updatedAt: now,
                role: loopId === 'release' ? 'release' : null,
                status,
                triggerJson: {
                  event: ended.trigger?.event ?? 'manual',
                  eventId: ended.trigger?.eventId ?? `${runId}-start`,
                  occurredAt: now.toISOString(),
                  metadata: {}
                },
                stateJson: { stepStates: [], resultMetadata: {} },
                inputJson: ended.input ?? {},
                outputJson: ended.output ?? null,
                parentRunId: ended.parentRunId ?? null,
                completedAt: status === 'running' ? null : now
              })
              .returning()
          )

          if (row === undefined) return yield* Effect.die('no Run')

          return row
        })

      const finished = (row: typeof runs.$inferSelect) =>
        Effect.flatMap(KitmanDb, db => db.transaction(tx => releaseFinishedIn(tx, row)))

      const recordedOf = (eventType: string, runId: string) =>
        withDb(db =>
          db
            .select({ data: events.payloadJson, correlation: events.correlationJson })
            .from(events)
            .where(
              and(
                eq(events.workspaceId, workspaceId),
                eq(events.eventType, eventType),
                sql`${events.correlationJson} ->> 'runId' = ${runId}`
              )
            )
        ).pipe(
          Effect.map(rows =>
            rows
              .map(row => ({ data: asJsonObject(row.data), correlation: asJsonObject(row.correlation) }))
              .toSorted((a, b) => JSON.stringify(a.data.missionId).localeCompare(JSON.stringify(b.data.missionId)))
          )
        )

      const asJsonObject = (value: JsonValue | null): JsonObject => (RuntimeType.isJsonObject(value) ? value : {})

      const readTypes = (lease: ProgramLease, after: number, types: readonly string[], more?: Partial<EventRead>) =>
        readAfter(lease, after, { types, ...more })

      const visionOf = (name: string, visibility: 'workspace' | 'private' = 'workspace') =>
        Effect.gen(function* () {
          const visionId = `${id}-vision-${name}-${createId()}`

          yield* withDb(db =>
            db.insert(visions).values({ id: visionId, workspaceId, name, status: 'active', visibility })
          )

          return visionId
        })

      /** A Mission change as Kitman records it. */
      const missionChange = (eventType: string, missionId: string, correlation: JsonObject, data: JsonObject) =>
        pmEvent({
          eventType,
          workspaceId,
          producer: 'task_management',
          subject: { kind: 'mission', id: missionId },
          version: 1,
          at: toDate(wallClockMillis()),
          id: `${missionId}-${eventType}-${createId()}`,
          scope: `${missionId}-${eventType}`,
          occurrence: createId(),
          correlation,
          data
        })

      it.live(
        'leaves out the private Mission and Visions a reader may not see, and answers no read narrowed by one',
        () =>
          Effect.gen(function* () {
            const admitted = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(admitted.id)))
            const open = yield* run(visionOf('Open'))
            const hidden = yield* run(visionOf('Hidden', 'private'))
            const secret = yield* run(missionOf('Secret', { visibility: 'private', visionId: open }))
            const shown = yield* run(missionOf('Shown', { visionId: hidden }))
            const taskId = yield* run(taskOf(secret))
            const cursor = yield* run(latest(lease))
            const moved = stateChanged(taskId, `${id}-team`, 1)

            yield* run(record({ ...moved, correlation: { ...moved.correlation, missionId: secret, visionId: open } }))
            yield* run(
              record(
                missionChange(
                  'mission.status_changed',
                  shown,
                  { missionId: shown, visionId: hidden },
                  { missionId: shown, visionId: hidden, from: 'planned', to: 'active' }
                )
              )
            )
            yield* run(
              record(
                missionChange(
                  'mission.vision_changed',
                  shown,
                  { missionId: shown, visionId: [hidden, open] },
                  { missionId: shown, from: hidden, to: open }
                )
              )
            )

            const byVision = yield* run(
              readTypes(lease, cursor, ['task.state_changed'], { correlate: { visionId: open } })
            )

            expect(byVision.events.map(event => [event.data.taskId, event.correlation])).toEqual([
              [taskId, { taskId, visionId: open }]
            ])
            expect(
              (yield* run(readTypes(lease, cursor, ['task.state_changed'], { correlate: { missionId: secret } })))
                .events
            ).toEqual([])

            const changes = yield* run(
              readTypes(lease, cursor, ['mission.status_changed', 'mission.vision_changed'], {
                correlate: { missionId: shown }
              })
            )

            expect(changes.events.map(event => [event.type, event.data, event.correlation])).toEqual([
              ['mission.status_changed', { missionId: shown, from: 'planned', to: 'active' }, { missionId: shown }],
              ['mission.vision_changed', { missionId: shown, to: open }, { missionId: shown, visionId: [open] }]
            ])
            expect(
              (yield* run(
                readTypes(lease, cursor, ['mission.status_changed', 'mission.vision_changed'], {
                  correlate: { visionId: hidden }
                })
              )).events
            ).toEqual([])
          })
      )

      it.live(
        "keeps from a public Team's When Clauses and waits a private Mission's Events and a release.finished naming a private Team's Task",
        () =>
          Effect.gen(function* () {
            const hiddenTeam = yield* run(privateTeam('PMS'))
            const secret = yield* run(missionOf('Kept', { visibility: 'private' }))
            const open = yield* run(missionOf('Seen'))
            const readable = yield* run(taskOf(open))
            const hidden = yield* run(taskOf(open, hiddenTeam, 'PMS'))

            const seenIn = (eventType: string, data: JsonObject, subject: { kind: string; id: string }) =>
              run(
                Effect.flatMap(KitmanDb, db =>
                  db.transaction(tx =>
                    eventSeenIn(tx, { workspaceId, eventType, subject, payload: { data }, correlation: data }, teamId)
                  )
                )
              )

            for (const eventType of [
              'mission.status_changed',
              'mission.lead_changed',
              'mission.target_date_changed',
              'mission.vision_changed',
              'milestone.closed',
              'release.finished',
              'mission.deploy_finished'
            ]) {
              expect([
                eventType,
                yield* seenIn(eventType, { missionId: secret }, { kind: 'mission', id: secret })
              ]).toEqual([eventType, false])
              expect([eventType, yield* seenIn(eventType, { missionId: open }, { kind: 'mission', id: open })]).toEqual(
                [eventType, true]
              )
            }

            const mission = { kind: 'mission', id: open }

            expect(yield* seenIn('release.finished', { missionId: open, taskIds: [readable, hidden] }, mission)).toBe(
              false
            )
            expect(yield* seenIn('release.finished', { missionId: open, taskIds: [readable] }, mission)).toBe(true)
            expect(
              yield* seenIn(
                'deploy.finished',
                { deployId: 'deploy-1', tag: 'v1.0.0' },
                { kind: 'deploy', id: 'deploy-1' }
              )
            ).toBe(true)
          })
      )

      it.live('reads a Task closing correlated by its Mission, and not one closing in another Mission', () =>
        Effect.gen(function* () {
          const admitted = yield* run(admit())
          const lease = leaseOf(yield* run(claimRun(admitted.id)))
          const mine = yield* run(missionOf('Mine'))
          const theirs = yield* run(missionOf('Theirs'))
          const inMine = yield* run(taskOf(mine))
          const inTheirs = yield* run(taskOf(theirs))
          const cursor = yield* run(latest(lease))

          for (const [taskId, missionId] of [
            [inTheirs, theirs],
            [inMine, mine]
          ] as const) {
            const moved = stateChanged(taskId, `${id}-team`, 1)

            yield* run(record({ ...moved, correlation: { ...moved.correlation, missionId } }))
          }

          const batch = yield* run(readAfter(lease, cursor, { correlate: { missionId: mine } }))

          expect(batch.events.map(event => [event.data.taskId, event.correlation.missionId])).toEqual([[inMine, mine]])
        })
      )

      it.live(
        'records one release.finished per Mission a Release shipped, each with its own Tasks, and a reader outside the private Mission reads only the public one',
        () =>
          Effect.gen(function* () {
            const admitted = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(admitted.id)))
            const hidden = yield* run(missionOf('Hidden', { visibility: 'private' }))
            const open = yield* run(missionOf('Open'))
            const hiddenTask = yield* run(taskOf(hidden))
            const openTask = yield* run(taskOf(open))
            const cursor = yield* run(latest(lease))

            const release = yield* run(
              releaseRun({
                output: {
                  status: 'deployed',
                  reason: 'Shipped',
                  tag: 'v1.2.0',
                  changeRequests: [
                    {
                      id: 'cr-1',
                      number: '1',
                      title: 'One',
                      url: 'u',
                      mergedAt: 'm',
                      tasks: [{ id: hiddenTask, key: 'GRT-1', title: 'h' }]
                    },
                    {
                      id: 'cr-2',
                      number: '2',
                      title: 'Two',
                      url: 'u',
                      mergedAt: 'm',
                      tasks: [{ id: openTask, key: 'GRT-2', title: 'o' }]
                    }
                  ]
                }
              })
            )

            yield* run(finished(release))

            const recorded = yield* run(recordedOf('release.finished', release.id))

            expect(recorded.map(event => [event.data.missionId, event.data.taskIds, event.data.outcome])).toEqual(
              [
                [hidden, [hiddenTask], 'published'],
                [open, [openTask], 'published']
              ].toSorted((a, b) => String(a[0]).localeCompare(String(b[0])))
            )

            const read = yield* run(readTypes(lease, cursor, ['release.finished']))

            expect(read.events.map(event => [event.data.missionId, event.data.taskIds, event.data.tag])).toEqual([
              [open, [openTask], 'v1.2.0']
            ])
            expect(
              (yield* run(readTypes(lease, cursor, ['release.finished'], { correlate: { missionId: hidden } }))).events
            ).toEqual([])
          })
      )

      it.live(
        "shows a public Mission's release.finished with only the Tasks the reader's Team may see, and no Task Event of the private Team",
        () =>
          Effect.gen(function* () {
            const admitted = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(admitted.id)))
            const hiddenTeam = yield* run(privateTeam('PMH'))
            const mission = yield* run(missionOf('Mixed'))
            const readable = yield* run(taskOf(mission))
            const hidden = yield* run(taskOf(mission, hiddenTeam, 'PMH'))
            const cursor = yield* run(latest(lease))

            const release = yield* run(
              releaseRun({
                input: {
                  releaseScope: {
                    kind: 'mission',
                    missionId: mission,
                    tasks: [
                      { id: readable, key: 'GRT-1', title: 'r' },
                      { id: hidden, key: 'PMH-1', title: 'h' }
                    ]
                  }
                },
                output: { status: 'published', reason: 'Published', tag: 'v2.0.0' }
              })
            )

            yield* run(finished(release))

            const moved = stateChanged(hidden, hiddenTeam, 1)

            yield* run(record({ ...moved, correlation: { ...moved.correlation, missionId: mission } }))

            const read = yield* run(
              readTypes(lease, cursor, ['release.finished', 'task.state_changed'], {
                correlate: { missionId: mission }
              })
            )

            expect(read.events.map(event => event.type)).toEqual(['release.finished'])
            expect(read.events[0]?.data).toEqual({
              missionId: mission,
              runId: release.id,
              outcome: 'published',
              status: 'published',
              tag: 'v2.0.0',
              taskIds: [readable],
              deploys: []
            })
          })
      )

      it.live('attributes a failed Release whose scope was never known to the Mission its release.due named', () =>
        Effect.gen(function* () {
          const mission = yield* run(missionOf('Due'))
          const dueId = `${id}-due-${createId()}`
          const due = stateChanged(`${id}-none`, `${id}-team`, 1)

          yield* run(
            record({
              ...due,
              id: dueId,
              eventType: 'release.due',
              correlation: {},
              payload: {
                ...due.payload,
                data: { missionId: mission },
                digest: canonicalSha256({ missionId: mission })
              },
              deduplication: { ...due.deduplication, scope: dueId }
            })
          )

          const release = yield* run(
            releaseRun({ status: 'failed', trigger: { event: 'release.due', eventId: dueId } })
          )

          yield* run(finished(release))

          expect(
            (yield* run(recordedOf('release.finished', release.id))).map(event => [
              event.data.missionId,
              event.data.outcome
            ])
          ).toEqual([[mission, 'failed']])
        })
      )

      it.live("attributes a merge-triggered Release that failed to its triggering ChangeRequest's Task's Mission", () =>
        Effect.gen(function* () {
          const mission = yield* run(missionOf('Merged'))
          const taskId = yield* run(taskOf(mission))
          const changeRequestId = `${id}-cr-${createId()}`
          const now = toDate(wallClockMillis())

          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                yield* db.insert(changeRequests).values({
                  id: changeRequestId,
                  workspaceId,
                  teamId,
                  repoBindingId: `${id}-repo`,
                  provider: 'gitlab',
                  host: 'gitlab.com',
                  owner: repositoryOwner,
                  repositoryName: 'platform',
                  providerRepositoryId: `${repositoryOwner}/platform`,
                  url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/1`,
                  externalId: changeRequestId,
                  title: 'Merged',
                  sourceBranch: 'merged',
                  targetBranch: 'master',
                  status: 'merged',
                  lastObservedAt: now,
                  createdByActorType: 'agent',
                  createdByActorId: 'run:build',
                  createdAt: now,
                  updatedAt: now
                })
                yield* db.insert(changeRequestTasks).values({
                  changeRequestId,
                  taskId,
                  workspaceId,
                  linkedByActorType: 'agent',
                  linkedByActorId: 'run:build'
                })
              })
            )
          )

          const mergedId = `${id}-merged-${createId()}`
          const merged = stateChanged(taskId, `${id}-team`, 1)

          yield* run(
            record({
              ...merged,
              id: mergedId,
              eventType: 'change_request.merged',
              correlation: { changeRequestId },
              deduplication: { ...merged.deduplication, scope: mergedId }
            })
          )

          const release = yield* run(
            releaseRun({ status: 'failed', trigger: { event: 'change_request.merged', eventId: mergedId } })
          )

          yield* run(finished(release))

          expect(
            (yield* run(recordedOf('release.finished', release.id))).map(event => [
              event.data.missionId,
              event.data.taskIds
            ])
          ).toEqual([[mission, [taskId]]])
        })
      )

      it.live(
        'attributes a manual Mission Release, each nested scope of a Release Set, and records gate_failed as failed',
        () =>
          Effect.gen(function* () {
            const manual = yield* run(missionOf('Manual'))
            const first = yield* run(missionOf('First'))
            const second = yield* run(missionOf('Second'))

            const byHand = yield* run(
              releaseRun({
                input: { releaseScope: { kind: 'mission', missionId: manual, tasks: [] } },
                output: { status: 'gate_failed', reason: 'The checks failed', revision: 'abc' }
              })
            )

            yield* run(finished(byHand))

            expect(
              (yield* run(recordedOf('release.finished', byHand.id))).map(event => [
                event.data.missionId,
                event.data.outcome,
                event.data.failure,
                event.data.tag
              ])
            ).toEqual([[manual, 'failed', 'gate_failed', undefined]])

            const empty = yield* run(
              releaseRun({
                input: { releaseScope: { kind: 'mission', missionId: manual, tasks: [] } },
                output: { status: 'nothing_to_release', reason: 'Nothing merged since v1.0.0' }
              })
            )

            yield* run(finished(empty))

            expect(
              (yield* run(recordedOf('release.finished', empty.id))).map(event => [
                event.data.outcome,
                event.data.failure
              ])
            ).toEqual([['not_released', undefined]])

            const set = yield* run(
              releaseRun({
                loopId: 'release-set',
                input: {
                  repositories: [
                    { repoBindingId: 'repo-a', releaseScope: { kind: 'mission', missionId: first, tasks: [] } },
                    { repoBindingId: 'repo-b', releaseScope: { kind: 'milestone', missionId: second, tasks: [] } }
                  ]
                },
                output: { status: 'not_released', reason: 'Nothing tagged', repositories: [] }
              })
            )

            yield* run(finished(set))

            expect(
              (yield* run(recordedOf('release.finished', set.id))).map(event => [
                event.data.missionId,
                event.data.outcome
              ])
            ).toEqual(
              [
                [first, 'failed'],
                [second, 'failed']
              ].toSorted((a, b) => String(a[0]).localeCompare(String(b[0])))
            )
          })
      )

      it.live(
        'records mission.deploy_finished for the Mission of the Release that started a pending Deploy as it settles',
        () =>
          Effect.gen(function* () {
            const mission = yield* run(missionOf('Deployed'))

            const release = yield* run(
              releaseRun({
                status: 'running',
                input: { releaseScope: { kind: 'mission', missionId: mission, tasks: [] } }
              })
            )

            const pending = yield* run(
              releaseRun({ loopId: 'deploy', status: 'running', input: { target: 'staging' }, parentRunId: release.id })
            )

            const [failed] = yield* run(
              withDb(db =>
                db
                  .update(runs)
                  .set({ status: 'failed', completedAt: toDate(wallClockMillis()) })
                  .where(eq(runs.id, release.id))
                  .returning()
              )
            )

            if (failed === undefined) return yield* Effect.die('no Release Run')

            const ended = yield* run(finished(failed).pipe(Effect.andThen(recordedOf('release.finished', release.id))))

            expect(ended.map(event => event.data.deploys)).toEqual([
              [{ runId: pending.id, deployIds: [], status: 'pending' }]
            ])

            const [settled] = yield* run(
              withDb(db =>
                db
                  .update(runs)
                  .set({
                    status: 'completed',
                    outputJson: { status: 'deployed' },
                    completedAt: toDate(wallClockMillis())
                  })
                  .where(eq(runs.id, pending.id))
                  .returning()
              )
            )

            if (settled === undefined) return yield* Effect.die('no Deploy Run')

            yield* run(Effect.flatMap(KitmanDb, db => db.transaction(tx => deployFinishedIn(tx, settled))))

            expect((yield* run(recordedOf('mission.deploy_finished', release.id))).map(event => event.data)).toEqual([
              {
                missionId: mission,
                runId: release.id,
                deployRunId: pending.id,
                deployIds: [],
                environment: 'staging',
                status: 'succeeded'
              }
            ])
          })
      )

      describe("A Vision's PM shaping it", () => {
        const pmOfVision = (visionId: string) =>
          Effect.gen(function* () {
            const pm = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(pm.id)))

            yield* run(withDb(db => db.update(visions).set({ pmRunId: pm.id }).where(eq(visions.id, visionId))))

            return { runId: pm.id, lease }
          })

        const memberOf = (role: 'member' | 'admin') =>
          Effect.gen(function* () {
            const userId = `${id}-shaper-${role}-${createId()}`

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  yield* db.insert(users).values({ id: userId, name: role, email: `${userId}@example.com` })
                  yield* db.insert(members).values({
                    id: `${userId}-member`,
                    organizationId: workspaceId,
                    userId,
                    role,
                    createdAt: toDate(wallClockMillis())
                  })
                })
              )
            )

            return userId
          })

        const askForProposals = (visionId: string, personId: string) =>
          withStore(store => store.requestProposals({ workspaceId, visionId, personId }))

        it.live(
          'wakes a Vision PM waiting in nextEvents on the ask to shape and no other Event, and refuses a member who is neither owner nor admin',
          () =>
            Effect.gen(function* () {
              const visionId = yield* run(visionOf('Ask to shape'))
              const stranger = yield* memberOf('member')
              const admin = yield* memberOf('admin')

              yield* run(withDb(db => db.update(visions).set({ ownerId: 'user-1' }).where(eq(visions.id, visionId))))

              const { runId, lease } = yield* pmOfVision(visionId)
              const cursor = yield* run(latest(lease))
              const until = toDate(wallClockMillis() + 600_000)

              expect(
                yield* run(
                  readTypes(lease, cursor, ['vision.shape_requested', 'vision.status_changed'], {
                    correlate: { visionId },
                    wait: { deferredName: 'next_events/events', until }
                  })
                )
              ).toEqual({ events: [], cursor, waiting: true })

              const refused = yield* run(Effect.flip(askForProposals(visionId, stranger)))

              expect(refused).toBeInstanceOf(PmNotAllowed)
              expect((yield* run(withStore(store => store.journal(runId)))).deferreds).toEqual({})

              yield* run(askForProposals(visionId, 'user-1'))

              expect((yield* run(withStore(store => store.journal(runId)))).deferreds).toEqual({
                'next_events/events': journalSuccess({ type: nextEventsWait, payload: {} })
              })

              yield* run(askForProposals(visionId, admin))

              const read = yield* run(
                readTypes(lease, cursor, ['vision.shape_requested', 'vision.status_changed'], {
                  correlate: { visionId }
                })
              )

              expect(read.events.map(event => [event.type, event.data])).toEqual([
                ['vision.shape_requested', { visionId, requestedBy: 'user-1' }],
                ['vision.shape_requested', { visionId, requestedBy: admin }]
              ])
            })
        )

        const mission = (name: string, measureId: string, rank = 1) => ({
          name,
          promise: `${name} holds.`,
          scope: { in: [name], out: [] },
          rationale: `Serves Build finish rate (${name}).`,
          measureIds: [measureId],
          rank,
          teamId
        })

        const measureOf = (visionId: string) =>
          Effect.gen(function* () {
            const measureId = `${visionId}-measure`

            yield* run(
              withDb(db =>
                db.insert(visionMeasures).values({
                  id: measureId,
                  visionId,
                  name: 'Build finish rate',
                  unit: '%',
                  direction: 'up',
                  target: 95,
                  source: 'recorded'
                })
              )
            )

            return measureId
          })

        /** A mission Proposal a person filed for the Vision. */
        const personsProposal = (visionId: string, measureId: string) =>
          Effect.gen(function* () {
            const proposalId = `${visionId}-persons-${createId()}`

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  yield* db.insert(proposals).values({
                    id: proposalId,
                    workspaceId,
                    teamId,
                    targetType: 'mission',
                    targetId: visionId,
                    title: 'Theirs',
                    summary: 'Theirs holds.',
                    riskLevel: 'low',
                    approvalPolicyJson: {
                      mode: 'require_workspace_owner_or_admin',
                      autonomousAgentApprovalAllowed: false,
                      deniedViolationCodes: []
                    },
                    proposedByActorType: 'human',
                    proposedByActorId: 'user-1'
                  })
                  yield* db.insert(proposalRevisions).values({
                    id: `${proposalId}-1`,
                    proposalId,
                    revisionNumber: 1,
                    payloadJson: { mission: mission('Theirs', measureId) },
                    renderedDiffJson: { format: 'summary', title: 'Theirs', summary: 'Theirs', sections: [], refs: [] },
                    riskSummaryJson: { level: 'low', summary: 'Low', reasons: [] },
                    createdByActorType: 'human',
                    createdByActorId: 'user-1'
                  })
                })
              )
            )

            return proposalId
          })

        const proposalRow = (proposalId: string) =>
          withDb(db =>
            Effect.map(
              db
                .select({
                  status: proposals.status,
                  pmVisionId: proposals.pmVisionId,
                  actor: proposals.proposedByActorId
                })
                .from(proposals)
                .where(eq(proposals.id, proposalId)),
              ([row]) => row
            )
          )

        it.live(
          'grounds a shape in the description, when the Vision became active and why a measure has no value, counting its record rather than holding it',
          () =>
            Effect.gen(function* () {
              const visionId = yield* run(visionOf('Grounded'))
              const measureId = yield* measureOf(visionId)
              const activeSince = toDate(Date.UTC(2026, 11, 1))
              const missionId = `${visionId}-mission`
              const taskId = `${visionId}-task`
              const secretTeamId = `${visionId}-secret`
              const many = 2_000
              const pm = yield* pmOfVision(visionId)

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    yield* db
                      .update(visions)
                      .set({ description: `${'d'.repeat(7_999)}😀 and more`, lastActivatedAt: activeSince })
                      .where(eq(visions.id, visionId))
                    yield* db
                      .insert(missions)
                      .values({ id: missionId, workspaceId, name: 'Held', status: 'active', visionId })
                    yield* db.insert(teams).values({
                      id: secretTeamId,
                      organizationId: workspaceId,
                      name: 'Secret',
                      visibility: 'private',
                      createdAt: activeSince
                    })
                    yield* seedTask(db, { id: taskId, workspaceId, teamId, key: 'GRT', number: 9_741 })
                    yield* db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))

                    const [copied] = yield* db.select().from(runs).where(eq(runs.id, pm.runId))

                    if (copied === undefined) return yield* Effect.die('no Run to copy')

                    const buildRow = (index: number) => ({
                      id: `${visionId}-build-${index}`,
                      workspaceId,
                      teamId: index === 0 ? secretTeamId : teamId,
                      taskId,
                      loopId: 'build',
                      claimable: false,
                      resourceVersion: 1,
                      status: 'failed' as const,
                      triggerJson: copied.triggerJson,
                      stateJson: copied.stateJson,
                      failureSummary: 'The checks failed',
                      completedAt: activeSince
                    })

                    for (const part of [0, 1, 2, 3])
                      yield* db
                        .insert(runs)
                        .values(Array.from({ length: many / 4 }, (_, index) => buildRow((part * many) / 4 + index)))
                  })
                )
              )

              const grounds = yield* run(withStore(store => store.proposalGrounds(pm.lease, { visionId })))

              expect(grounds.vision).toMatchObject({
                description: 'd'.repeat(7_999),
                descriptionCut: true,
                activeSince: activeSince.toISOString()
              })
              expect(grounds.measures).toEqual([expect.objectContaining({ id: measureId, noValue: 'unrecorded' })])
              expect(grounds.teams.map(team => team.id)).not.toContain(secretTeamId)
              // The Build in a Team its Delivery Owner is not in is not counted.
              expect(grounds.record.runs.outcomes.failed).toBe(many - 1)
              expect(proposalPrompt(grounds, 'asked').length).toBeLessThan(60_000)
            })
        )

        it.live('refuses grounds to a PM Run whose Delivery Owner cannot see the Vision or left the Workspace', () =>
          Effect.gen(function* () {
            const visionId = yield* run(visionOf('Withheld'))
            const pm = yield* pmOfVision(visionId)
            const owner = yield* memberOf('member')
            const read = withStore(store => store.proposalGrounds(pm.lease, { visionId }))

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  const [held] = yield* db.select().from(runs).where(eq(runs.id, pm.runId))

                  if (held === undefined) return yield* Effect.die('no PM Run')

                  yield* db
                    .update(runs)
                    .set({
                      triggerJson: {
                        ...held.triggerJson,
                        metadata: { ...held.triggerJson.metadata, requestedByUserId: owner }
                      }
                    })
                    .where(eq(runs.id, pm.runId))
                })
              )
            )

            expect((yield* run(read)).vision.id).toBe(visionId)

            yield* run(withDb(db => db.update(visions).set({ visibility: 'private' }).where(eq(visions.id, visionId))))
            expect(yield* failure(read)).toBe('not_the_pm')

            yield* run(withDb(db => db.insert(visionMembers).values({ visionId, userId: owner })))
            expect((yield* run(read)).vision.id).toBe(visionId)

            yield* run(
              withDb(db => db.update(visions).set({ visibility: 'workspace' }).where(eq(visions.id, visionId)))
            )
            yield* run(withDb(db => db.delete(members).where(eq(members.userId, owner))))
            expect(yield* failure(read)).toBe('not_the_pm')
          })
        )

        it.live(
          'lets a new PM Run of the Vision revise and withdraw a Proposal its predecessor filed, and refuses one a person filed with NotYourProposal',
          () =>
            Effect.gen(function* () {
              const visionId = yield* run(visionOf('Shaped'))
              const measureId = yield* measureOf(visionId)
              const owner = yield* memberOf('member')
              const bystander = yield* memberOf('member')

              yield* run(withDb(db => db.update(visions).set({ ownerId: owner }).where(eq(visions.id, visionId))))

              const first = yield* pmOfVision(visionId)

              const filed = yield* run(
                withStore(store =>
                  store.proposeMission(first.lease, { visionId, mission: mission('Faster builds', measureId) })
                )
              )

              expect(filed).toEqual({ proposalId: expect.any(String), revision: 1, revised: false })
              expect(yield* run(proposalRow(filed.proposalId))).toEqual({
                status: 'proposed',
                pmVisionId: visionId,
                actor: `run:${first.runId}`
              })

              const second = yield* run(
                withStore(store =>
                  store.proposeMission(first.lease, { visionId, mission: mission('Faster builds', measureId, 2) })
                )
              )

              expect(second).toEqual({ proposalId: filed.proposalId, revision: 2, revised: true })

              const waiting = withDb(db =>
                db
                  .select({ recipient: notifications.recipientUserId, resolvedAt: notifications.resolvedAt })
                  .from(notifications)
                  .where(
                    and(
                      eq(notifications.subjectKind, 'proposal'),
                      eq(notifications.subjectId, filed.proposalId),
                      eq(notifications.kind, 'proposal_waiting')
                    )
                  )
              )

              const told = yield* run(waiting)

              expect(told.map(row => row.recipient)).toContain(owner)
              expect(told.map(row => row.recipient)).not.toContain(bystander)
              expect(told.every(row => row.resolvedAt === null)).toBe(true)

              // A new PM Run of the same Vision, with a new Run id.
              const next = yield* pmOfVision(visionId)

              expect(next.runId).not.toBe(first.runId)
              expect(
                yield* failure(
                  withStore(store =>
                    store.proposeMission(first.lease, { visionId, mission: mission('Stale', measureId) })
                  )
                )
              ).toBe('not_the_pm')

              expect(
                yield* run(
                  withStore(store =>
                    store.reviseMissionProposal(next.lease, {
                      visionId,
                      proposalId: filed.proposalId,
                      mission: mission('Faster builds', measureId, 3)
                    })
                  )
                )
              ).toEqual({ proposalId: filed.proposalId, revision: 3, revised: true })
              expect((yield* run(proposalRow(filed.proposalId)))?.status).toBe('in_review')

              const grounds = yield* run(withStore(store => store.proposalGrounds(next.lease, { visionId })))

              // A read alone records no shape; only recordProposalRound, once a shape finished, moves the next one's since.
              expect(grounds.since).toBeUndefined()
              expect(
                (yield* run(withStore(store => store.proposalGrounds(next.lease, { visionId })))).since
              ).toBeUndefined()
              expect(
                yield* failure(
                  withStore(store =>
                    store.recordProposalRound(next.lease, {
                      visionId,
                      at: '2999-01-01T00:00:00.000Z'
                    })
                  )
                )
              ).toBe('invalid_round')
              expect(
                yield* run(withStore(store => store.recordProposalRound(next.lease, { visionId, at: grounds.at })))
              ).toEqual({ recorded: true })
              expect((yield* run(withStore(store => store.proposalGrounds(next.lease, { visionId })))).since).toBe(
                grounds.at
              )

              const theirs = yield* personsProposal(visionId, measureId)

              expect(
                grounds.proposals.map(proposal => [proposal.proposalId, proposal.ours, proposal.mission.rank])
              ).toEqual([[filed.proposalId, true, 3]])
              expect(grounds.measures.map(measure => measure.name)).toEqual(['Build finish rate'])
              expect(grounds.teams.map(team => team.id)).toContain(teamId)

              expect(
                yield* failure(
                  withStore(store =>
                    store.reviseMissionProposal(next.lease, {
                      visionId,
                      proposalId: theirs,
                      mission: mission('Theirs', measureId)
                    })
                  )
                )
              ).toBe('NotYourProposal')
              expect(
                yield* failure(
                  withStore(store =>
                    store.withdrawMissionProposal(next.lease, { visionId, proposalId: theirs, reason: 'Not ranked' })
                  )
                )
              ).toBe('NotYourProposal')
              expect((yield* run(proposalRow(theirs)))?.status).toBe('proposed')

              // Another Vision's current PM is refused this Vision's PM Proposal with NotYourProposal.
              const elsewhere = yield* pmOfVision(yield* run(visionOf('Elsewhere')))

              expect(
                yield* failure(
                  withStore(store =>
                    store.reviseMissionProposal(elsewhere.lease, {
                      visionId,
                      proposalId: filed.proposalId,
                      mission: mission('Faster builds', measureId)
                    })
                  )
                )
              ).toBe('NotYourProposal')
              expect(
                yield* failure(
                  withStore(store =>
                    store.withdrawMissionProposal(elsewhere.lease, {
                      visionId,
                      proposalId: filed.proposalId,
                      reason: 'Not mine'
                    })
                  )
                )
              ).toBe('NotYourProposal')

              expect(
                yield* run(
                  withStore(store =>
                    store.withdrawMissionProposal(next.lease, {
                      visionId,
                      proposalId: filed.proposalId,
                      reason: 'No longer ranked'
                    })
                  )
                )
              ).toEqual({ proposalId: filed.proposalId, withdrawn: true })
              expect((yield* run(proposalRow(filed.proposalId)))?.status).toBe('canceled')
              expect((yield* run(waiting)).every(row => row.resolvedAt !== null)).toBe(true)

              const audit = yield* run(
                withDb(db =>
                  db
                    .select({ action: auditEvents.action, metadata: auditEvents.metadataJson })
                    .from(auditEvents)
                    .where(and(eq(auditEvents.entityType, 'proposal'), eq(auditEvents.entityId, filed.proposalId)))
                    .orderBy(auditEvents.createdAt, auditEvents.id)
                )
              )

              expect(audit.map(row => row.action)).toEqual([
                'proposal_proposed',
                'proposal_amended',
                'proposal_amended',
                'proposal_withdrawn'
              ])
              expect(
                audit.filter(row => row.action === 'proposal_amended').map(row => row.metadata.revisionId)
              ).toEqual([expect.any(String), expect.any(String)])
            })
        )
      })

      describe('What a conversation with a PM starts from', () => {
        const grounds = (
          lease: ProgramLease,
          subject: { readonly visionId: string } | { readonly missionId: string }
        ) => withStore(store => store.pmConversationGrounds(lease, subject))

        const remember = (scopeType: 'vision' | 'mission', scopeId: string, content: string, status: string) =>
          withDb(db =>
            db.insert(memories).values({
              id: `${id}-memory-${createId()}`,
              workspaceId,
              scopeType,
              scopeId,
              content,
              status,
              createdByActorType: 'human',
              createdByActorId: 'user-1'
            })
          )

        it.live(
          "reads a Vision's measures, accepted Memory, PM and open Proposals, and a Mission's Promise, Tasks, Memory and Vision, hiding a Vision its starter cannot see",
          () =>
            Effect.gen(function* () {
              const visionId = yield* run(visionOf('Conversation'))
              const measureId = `${id}-measure-${createId()}`
              const pm = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(pm.id)))
              const missionId = `${id}-talk-mission-${createId()}`
              const standaloneId = `${id}-talk-standalone-${createId()}`
              const taskId = `${id}-talk-task-${createId()}`

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    yield* db.update(visions).set({ pmRunId: pm.id }).where(eq(visions.id, visionId))
                    yield* db.insert(visionMeasures).values({
                      id: measureId,
                      visionId,
                      name: 'Build finish rate',
                      unit: '%',
                      direction: 'up',
                      target: 95,
                      source: 'recorded'
                    })
                    yield* db.insert(missions).values([
                      {
                        id: missionId,
                        workspaceId,
                        name: 'Stable API',
                        status: 'active',
                        visionId,
                        promise: 'The API stays stable.'
                      },
                      { id: standaloneId, workspaceId, name: 'Alone', status: 'active' }
                    ])
                    yield* seedTask(db, {
                      id: taskId,
                      workspaceId,
                      teamId: `${id}-team`,
                      key: 'TLK',
                      number: 7101,
                      title: 'Pin the schema'
                    })
                    yield* db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))
                  })
                )
              )
              yield* run(remember('vision', visionId, 'Ship the PM first.', 'accepted'))
              yield* run(remember('vision', visionId, 'Not yet reviewed.', 'proposed'))
              yield* run(remember('mission', missionId, 'Keep the schema.', 'accepted'))

              const vision = yield* run(grounds(lease, { visionId }))

              expect(vision._tag).toBe('Vision')
              expect(vision).toMatchObject({
                vision: { id: visionId, name: 'Conversation', status: 'active' },
                measures: [{ id: measureId, name: 'Build finish rate', target: 95, values: [] }],
                memories: [{ content: 'Ship the PM first.' }],
                pm: { state: 'running', runId: pm.id, actions: [] },
                proposals: []
              })

              const underVision = yield* run(grounds(lease, { missionId }))

              expect(underVision._tag).toBe('Mission')
              expect(underVision).toMatchObject({
                mission: { id: missionId, name: 'Stable API', promise: 'The API stays stable.' },
                vision: { id: visionId, name: 'Conversation' },
                tasks: [{ key: 'TLK-7101', title: 'Pin the schema', state: 'backlog' }],
                memories: [{ content: 'Keep the schema.' }],
                pm: { state: 'running', runId: pm.id }
              })

              const standalone = yield* run(grounds(lease, { missionId: standaloneId }))

              expect(standalone._tag).toBe('Mission')
              expect(standalone).toMatchObject({
                tasks: [],
                memories: [],
                pm: { state: 'off', actions: [] }
              })
              expect('vision' in standalone).toBe(false)

              const hiddenVisionId = yield* run(visionOf('Hidden', 'private'))
              const underHiddenId = `${id}-talk-hidden-${createId()}`

              yield* run(
                withDb(db =>
                  db.insert(missions).values({
                    id: underHiddenId,
                    workspaceId,
                    name: 'Under hidden',
                    status: 'active',
                    visionId: hiddenVisionId
                  })
                )
              )

              const underHidden = yield* run(grounds(lease, { missionId: underHiddenId }))

              expect(underHidden._tag).toBe('Mission')
              expect(underHidden).toMatchObject({ vision: { hidden: true } })
              expect(yield* failure(grounds(lease, { missionId: `${id}-no-such-mission` }))).toBe('not_found')
            })
        )
      })

      describe('Missions a PM Loop reads and drives', () => {
        const pmOf = (lease: ProgramLease) => ({
          list: (scope: MissionScope) => withStore(store => store.listMissions(lease, scope)),
          get: (missionId: string) => withStore(store => store.getMission(lease, missionId)),
          claim: (missionId: string, childRunId: string) =>
            withStore(store => store.claimMissionPm(lease, { missionId, childRunId })),
          release: (missionId: string, childRunId: string) =>
            withStore(store => store.releaseMissionPm(lease, { missionId, childRunId }))
        })

        const statusChanged = (missionId: string, visionId: string, to: string) =>
          record(
            missionChange(
              'mission.status_changed',
              missionId,
              { missionId, visionId },
              { missionId, visionId, from: 'planned', to }
            )
          )

        it.live(
          "lists a Vision's Missions its Delivery Owner may see, with a cursor nextEvents reads every later change after",
          () =>
            Effect.gen(function* () {
              const admitted = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(admitted.id)))
              const visionId = yield* run(visionOf('Listed'))
              const shown = yield* run(missionOf('Shown', { visionId }))
              const secret = yield* run(missionOf('Secret', { visibility: 'private', visionId }))
              yield* run(missionOf('Elsewhere'))

              yield* run(statusChanged(shown, visionId, 'active'))

              const snapshot = yield* run(pmOf(lease).list({ visionId }))

              yield* run(statusChanged(shown, visionId, 'paused'))

              expect(snapshot.missions).toEqual([
                { id: shown, name: 'Shown', status: 'active', visionId, gateReady: false }
              ])
              expect(snapshot.missions.map(mission => mission.id)).not.toContain(secret)
              expect(
                (yield* run(
                  readTypes(lease, snapshot.cursor, ['mission.status_changed'], { correlate: { missionId: shown } })
                )).events.map(event => event.data.to)
              ).toEqual(['paused'])
              expect((yield* run(pmOf(lease).list({ missionId: shown }))).missions.map(mission => mission.id)).toEqual([
                shown
              ])
              expect((yield* run(pmOf(lease).list({ missionId: secret }))).missions).toEqual([])
            })
        )

        it.live(
          "names a Mission's latest top-level Plan Run any PM started, also before it changed Vision, that its Delivery Owner may read",
          () =>
            Effect.gen(function* () {
              const pm = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(pm.id)))
              const visionId = yield* run(visionOf('Planned'))
              const earlierVisionId = yield* run(visionOf('Earlier'))
              const missionId = yield* run(missionOf('Planned', { visionId: earlierVisionId }))
              const hiddenTeam = yield* run(privateTeam('TPH'))
              let minute = 0

              const pmRunOf = (subject: { readonly visionId: string } | { readonly missionId: string }) =>
                Effect.gen(function* () {
                  const { id: runId } = yield* releaseRun({ loopId: 'pm', status: 'completed' })

                  yield* withDb(db =>
                    db
                      .insert(pmRuns)
                      .values({ runId, workspaceId, ...subject, startedBy: 'user-2', idempotencyKey: `${runId}-key` })
                  )

                  return runId
                })

              const visionPm = yield* run(pmRunOf({ visionId }))
              const missionPm = yield* run(pmRunOf({ missionId }))
              const earlierVisionPm = yield* run(pmRunOf({ visionId: earlierVisionId }))
              const { id: noPm } = yield* run(releaseRun({ loopId: 'dev', status: 'running' }))

              const planRun = (more: {
                readonly loopId?: string
                readonly purpose?: string
                readonly parentRunId?: string
                readonly startedByRunId?: string | null
                readonly teamId?: string
                readonly missionId?: string
              }) =>
                Effect.gen(function* () {
                  const row = yield* releaseRun({
                    loopId: more.loopId ?? 'plan',
                    status: 'running',
                    ...(more.parentRunId === undefined ? undefined : { parentRunId: more.parentRunId })
                  })

                  minute += 1

                  yield* withDb(db =>
                    db
                      .update(runs)
                      .set({
                        purpose: more.purpose ?? pmPlanPurpose,
                        startedByRunId: more.startedByRunId === undefined ? visionPm : more.startedByRunId,
                        contextJson: sql`${JSON.stringify({ mission: { id: more.missionId ?? missionId, name: 'Planned' } })}::jsonb`,
                        createdAt: toDate(Date.parse('2026-01-01T00:00:00Z') + minute * 60_000),
                        triggerJson: { ...row.triggerJson, metadata: { requestedByUserId: 'user-2' } },
                        ...(more.teamId === undefined ? undefined : { teamId: more.teamId })
                      })
                      .where(eq(runs.id, row.id))
                  )

                  return row.id
                })

              const planRunIdOf = () =>
                pmOf(lease)
                  .list({ visionId })
                  .pipe(Effect.map(({ missions }) => missions.find(mission => mission.id === missionId)?.planRunId))

              yield* run(withDb(db => db.update(missions).set({ visionId }).where(eq(missions.id, missionId))))

              expect(yield* run(planRunIdOf())).toBeUndefined()

              const beforeTheMove = yield* run(planRun({ startedByRunId: earlierVisionPm }))

              expect(yield* run(planRunIdOf())).toBe(beforeTheMove)

              const byMissionPm = yield* run(planRun({ startedByRunId: missionPm }))

              expect(yield* run(planRunIdOf())).toBe(byMissionPm)

              const latest = yield* run(planRun({}))

              yield* run(planRun({ loopId: 'dev' }))
              yield* run(planRun({ startedByRunId: noPm }))
              yield* run(planRun({ startedByRunId: null }))

              yield* run(planRun({ purpose: 'pm:other' }))
              yield* run(planRun({ parentRunId: pm.id }))
              yield* run(planRun({ teamId: hiddenTeam }))
              yield* run(planRun({ missionId: yield* run(missionOf('Other', { visionId })) }))

              expect(yield* run(planRunIdOf())).toBe(latest)
              expect((yield* run(pmOf(lease).get(missionId))).planRunId).toBe(latest)
            })
        )

        it.live("lets only the Vision's current PM Run claim a Mission, until the Child Run holding it settles", () =>
          Effect.gen(function* () {
            const pm = yield* run(admit())
            const pmLease = leaseOf(yield* run(claimRun(pm.id)))
            const visionId = yield* run(visionOf('Driven'))
            const missionId = yield* run(missionOf('Driven', { visionId }))

            yield* run(withDb(db => db.update(visions).set({ pmRunId: pm.id }).where(eq(visions.id, visionId))))

            const first = yield* run(releaseRun({ loopId: 'build', status: 'running', parentRunId: pm.id }))
            const second = yield* run(releaseRun({ loopId: 'build', status: 'running', parentRunId: pm.id }))

            expect((yield* run(pmOf(pmLease).claim(missionId, first.id)))._tag).toBe('Claimed')

            const held = yield* run(pmOf(pmLease).claim(missionId, second.id))

            expect([held._tag, 'runId' in held ? held.runId : undefined]).toEqual(['HeldBy', first.id])
            expect((yield* run(pmOf(pmLease).get(missionId))).pmChildRunId).toBe(first.id)

            yield* run(withDb(db => db.update(runs).set({ status: 'failed' }).where(eq(runs.id, first.id))))

            expect((yield* run(pmOf(pmLease).claim(missionId, second.id)))._tag).toBe('Claimed')
            expect(yield* run(pmOf(pmLease).release(missionId, first.id))).toEqual({ released: false })

            const other = yield* run(admit())
            const otherLease = leaseOf(yield* run(claimRun(other.id)))

            expect(yield* failure(pmOf(otherLease).claim(missionId, other.id))).toBe('not_the_pm')
            expect(yield* failure(pmOf(otherLease).release(missionId, second.id))).toBe('not_the_pm')
            expect(yield* run(pmOf(pmLease).release(missionId, second.id))).toEqual({ released: true })
            expect((yield* run(pmOf(pmLease).get(missionId))).pmChildRunId).toBeUndefined()

            const third = yield* run(releaseRun({ loopId: 'build', status: 'running', parentRunId: pm.id }))
            const fourth = yield* run(releaseRun({ loopId: 'build', status: 'running', parentRunId: pm.id }))

            expect((yield* run(pmOf(pmLease).claim(missionId, third.id)))._tag).toBe('Claimed')

            yield* run(withDb(db => db.update(runs).set({ status: 'expired' }).where(eq(runs.id, third.id))))

            expect((yield* run(pmOf(pmLease).claim(missionId, fourth.id)))._tag).toBe('Claimed')
          })
        )

        it.live('lets a PM Run claim a Mission only for a live Child Run of its own', () =>
          Effect.gen(function* () {
            const pm = yield* run(admit())
            const pmLease = leaseOf(yield* run(claimRun(pm.id)))
            const missionId = yield* run(missionOf('Standalone'))

            yield* run(withDb(db => db.update(missions).set({ pmRunId: pm.id }).where(eq(missions.id, missionId))))

            const stranger = yield* run(releaseRun({ loopId: 'build', status: 'running' }))
            const settled = yield* run(releaseRun({ loopId: 'build', status: 'completed', parentRunId: pm.id }))
            const child = yield* run(releaseRun({ loopId: 'build', status: 'running', parentRunId: pm.id }))

            expect(yield* failure(pmOf(pmLease).claim(missionId, stranger.id))).toBe('not_found')
            expect(yield* failure(pmOf(pmLease).claim(missionId, settled.id))).toBe('child_run_settled')
            expect((yield* run(pmOf(pmLease).claim(missionId, child.id)))._tag).toBe('Claimed')
          })
        )

        it.live("says what a Mission's lead may do to it, and that its Vision's owner may only start its gate", () =>
          Effect.gen(function* () {
            const admitted = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(admitted.id)))
            const visionId = yield* run(visionOf('Owned'))

            yield* run(withDb(db => db.update(visions).set({ ownerId: 'user-1' }).where(eq(visions.id, visionId))))

            const led = yield* run(missionOf('Led', { visionId }))
            const unled = yield* run(missionOf('Unled', { visionId }))

            yield* run(withDb(db => db.update(missions).set({ leadId: 'user-1' }).where(eq(missions.id, led))))

            expect((yield* run(pmOf(lease).get(led))).may.updateTargetDate).toBe(true)
            expect((yield* run(pmOf(lease).get(unled))).may).toEqual({
              updateTargetDate: false,
              moveGateToPickup: false
            })

            const gateTaskId = yield* run(taskOf(unled))

            yield* run(withDb(db => db.update(missions).set({ gateTaskId }).where(eq(missions.id, unled))))

            expect((yield* run(pmOf(lease).get(unled))).may).toEqual({
              updateTargetDate: false,
              moveGateToPickup: true
            })
          })
        )

        it.live(
          "reads a Mission's own branch, its done Tasks over all but canceled ones, and its release trigger",
          () =>
            Effect.gen(function* () {
              const admitted = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(admitted.id)))
              const missionId = yield* run(missionOf('Branched'))

              expect(yield* run(pmOf(lease).get(missionId))).toMatchObject({ progress: { completed: 0, total: 0 } })
              expect((yield* run(pmOf(lease).get(missionId))).targetBranch).toBeUndefined()

              const done = yield* run(taskOf(missionId))
              const canceled = yield* run(taskOf(missionId))
              yield* run(taskOf(missionId))

              yield* run(
                withDb(db =>
                  Effect.all([
                    db.update(tasks).set({ stateCategory: 'completed' }).where(eq(tasks.id, done)),
                    db.update(tasks).set({ stateCategory: 'canceled' }).where(eq(tasks.id, canceled)),
                    db
                      .update(missions)
                      .set({ targetBranch: 'integration/branched', releaseTrigger: 'manual' })
                      .where(eq(missions.id, missionId))
                  ])
                )
              )

              expect(yield* run(pmOf(lease).get(missionId))).toMatchObject({
                targetBranch: 'integration/branched',
                progress: { completed: 1, total: 2 },
                releaseTrigger: 'manual'
              })
            })
        )

        it.live(
          "reads, once a Mission's Tasks are done, the repositories they merged into its branch and what already delivers it there",
          () =>
            Effect.gen(function* () {
              const admitted = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(admitted.id)))
              const missionId = yield* run(missionOf('Landing'))
              const branch = `integration/landing-${createId()}`
              const done = yield* run(taskOf(missionId))
              const repoBindingId = `${id}-repo`

              const changeOf = (
                number: string,
                change: {
                  readonly sourceBranch: string
                  readonly targetBranch: string
                  readonly status: 'open' | 'merged'
                }
              ) =>
                withDb(db =>
                  Effect.gen(function* () {
                    const now = toDate(wallClockMillis())
                    const changeRequestId = `${id}-landing-${number}-${createId()}`

                    yield* db.insert(changeRequests).values({
                      id: changeRequestId,
                      workspaceId,
                      teamId,
                      repoBindingId,
                      provider: 'gitlab',
                      host: 'gitlab.com',
                      owner: repositoryOwner,
                      repositoryName: 'platform',
                      providerRepositoryId: '42',
                      url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/${number}`,
                      externalId: number,
                      title: `Change ${number}`,
                      ...change,
                      lastObservedAt: now,
                      createdByActorType: 'human',
                      createdByActorId: 'user-1',
                      createdAt: now,
                      updatedAt: now
                    })

                    return changeRequestId
                  })
                )

              const merged = yield* run(
                changeOf('9951', { sourceBranch: 'glo-67', targetBranch: branch, status: 'merged' })
              )

              yield* run(
                withDb(db =>
                  Effect.all([
                    db.update(missions).set({ targetBranch: branch }).where(eq(missions.id, missionId)),
                    db.insert(changeRequestTasks).values({
                      changeRequestId: merged,
                      taskId: done,
                      workspaceId,
                      linkedByActorType: 'human',
                      linkedByActorId: 'user-1',
                      createdAt: toDate(wallClockMillis()),
                      updatedAt: toDate(wallClockMillis())
                    })
                  ])
                )
              )

              expect((yield* run(pmOf(lease).get(missionId))).branchRepositories).toBeUndefined()

              yield* run(withDb(db => db.update(tasks).set({ stateCategory: 'completed' }).where(eq(tasks.id, done))))

              const repositoriesNow = Effect.map(run(pmOf(lease).get(missionId)), read => read.branchRepositories)
              const [repository] = (yield* repositoriesNow) ?? []

              expect(repository).toMatchObject({ repoBindingId })
              expect(repository).not.toHaveProperty('openDelivery')

              const land = yield* run(admit())

              yield* run(
                withDb(db =>
                  db
                    .update(runs)
                    .set({ loopId: 'land', repoBindingId, inputJson: { source: branch } })
                    .where(eq(runs.id, land.id))
                )
              )

              expect(yield* repositoriesNow).toMatchObject([{ repoBindingId, openDelivery: `Land Run ${land.id}` }])

              yield* run(
                withDb(db =>
                  db
                    .update(runs)
                    .set({ inputJson: { source: branch, hold: true } })
                    .where(eq(runs.id, land.id))
                )
              )

              const [besideHeld] = (yield* repositoriesNow) ?? []

              expect(besideHeld).not.toHaveProperty('openDelivery')

              yield* run(
                withDb(db =>
                  db
                    .update(runs)
                    .set({ inputJson: { source: branch } })
                    .where(eq(runs.id, land.id))
                )
              )

              const delivered = yield* run(
                changeOf('9953', { sourceBranch: branch, targetBranch: 'master', status: 'merged' })
              )

              yield* run(
                withDb(db =>
                  db
                    .update(changeRequests)
                    .set({ mergedAt: toDate(wallClockMillis() + 1000) })
                    .where(eq(changeRequests.id, delivered))
                )
              )

              const [afterMerge] = (yield* repositoriesNow) ?? []

              expect(afterMerge).not.toHaveProperty('openDelivery')

              // A held ChangeRequest that Land opened and no Land is working delivers nothing.
              yield* run(withDb(db => db.update(runs).set({ status: 'completed' }).where(eq(runs.id, land.id))))

              const held = yield* run(
                changeOf('9952', { sourceBranch: branch, targetBranch: 'master', status: 'open' })
              )

              const [heldOnly] = (yield* repositoriesNow) ?? []

              expect(heldOnly).not.toHaveProperty('openDelivery')
              expect(heldOnly).toMatchObject({ changeRequestId: held })

              const teamManual = (releaseTrigger: 'manual' | null) =>
                run(
                  withDb(db =>
                    db
                      .insert(teamDeliverySettings)
                      .values({ teamId, workspaceId, releaseTrigger })
                      .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { releaseTrigger } })
                  )
                )

              yield* teamManual('manual')

              const underTeam = yield* repositoriesNow.pipe(Effect.ensuring(Effect.orDie(teamManual(null))))

              expect(underTeam).toMatchObject([{ repoBindingId, releaseTrigger: 'manual' }])
            })
        )

        it.live(
          "reads the Workspace's repositories a Milestone's branch delivered the work into, under its Tasks' Team, but where the branch is the default",
          () =>
            Effect.gen(function* () {
              const admitted = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(admitted.id)))
              const missionId = yield* run(missionOf('Landing by Milestone'))
              const key = createId()
              const branch = `integration/by-milestone-${key}`
              const milestoneBranch = `${branch}-m1`
              const viaMilestone = `${id}-via-milestone-${key}`
              const undelivered = `${id}-undelivered-${key}`
              const alreadyThere = `${id}-already-there-${key}`
              const now = toDate(wallClockMillis())

              const changeOf = (
                name: string,
                change: {
                  readonly repoBindingId: string
                  readonly sourceBranch: string
                  readonly targetBranch: string
                },
                minutesLater = 0
              ) => ({
                id: `${name}-${key}`,
                workspaceId,
                teamId,
                ...change,
                provider: 'gitlab' as const,
                host: 'gitlab.com',
                owner: repositoryOwner,
                repositoryName: change.repoBindingId,
                providerRepositoryId: change.repoBindingId,
                url: `https://gitlab.com/${repositoryOwner}/${change.repoBindingId}/-/merge_requests/${name}`,
                externalId: name,
                title: name,
                status: 'merged' as const,
                mergedAt: toDate(now.getTime() + minutesLater * 60_000),
                lastObservedAt: now,
                createdByActorType: 'human' as const,
                createdByActorId: 'user-1',
                createdAt: now,
                updatedAt: now
              })

              const works = [viaMilestone, undelivered].map(repoBindingId =>
                changeOf(`work-${repoBindingId}`, {
                  repoBindingId,
                  sourceBranch: 'work',
                  targetBranch: milestoneBranch
                })
              )

              const direct = changeOf('work-direct', {
                repoBindingId: alreadyThere,
                sourceBranch: 'work',
                targetBranch: branch
              })

              const delivery = changeOf(
                'milestone',
                { repoBindingId: viaMilestone, sourceBranch: milestoneBranch, targetBranch: branch },
                1
              )

              const taskId = yield* run(taskOf(missionId))

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    yield* db.insert(repoBindings).values(
                      [viaMilestone, undelivered, alreadyThere].map(repoBindingId => ({
                        id: repoBindingId,
                        workspaceId,
                        teamId: null,
                        provider: 'gitlab' as const,
                        host: 'gitlab.com',
                        owner: repositoryOwner,
                        name: repoBindingId,
                        defaultTargetBranch: repoBindingId === alreadyThere ? branch : 'master',
                        createdAt: now,
                        updatedAt: now
                      }))
                    )
                    yield* db.insert(changeRequests).values([...works, direct, delivery])
                    yield* db.insert(changeRequestTasks).values(
                      [...works, direct].map(work => ({
                        changeRequestId: work.id,
                        taskId,
                        workspaceId,
                        linkedByActorType: 'human' as const,
                        linkedByActorId: 'user-1',
                        createdAt: now,
                        updatedAt: now
                      }))
                    )
                    yield* db.update(missions).set({ targetBranch: branch }).where(eq(missions.id, missionId))
                    yield* db.update(tasks).set({ stateCategory: 'completed' }).where(eq(tasks.id, taskId))
                  })
                )
              )

              const teamTrigger = (releaseTrigger: 'manual' | null) =>
                run(
                  withDb(db =>
                    db
                      .insert(teamDeliverySettings)
                      .values({ teamId, workspaceId, releaseTrigger })
                      .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { releaseTrigger } })
                  )
                )

              yield* teamTrigger('manual')

              const read = yield* run(pmOf(lease).get(missionId)).pipe(Effect.ensuring(Effect.orDie(teamTrigger(null))))

              expect(read.branchRepositories).toEqual([{ repoBindingId: viaMilestone, releaseTrigger: 'manual' }])
            })
        )

        it.live(
          "reads no private Team's repository or ChangeRequest a finished Mission merged through, but for its members",
          () =>
            Effect.gen(function* () {
              const admitted = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(admitted.id)))
              const missionId = yield* run(missionOf('Landing privately'))
              const branch = `integration/private-${createId()}`
              const sharedRepository = `${id}-repo`
              const hiddenTeam = yield* run(privateTeam('LPH'))
              const hiddenRepository = `${hiddenTeam}-repo`
              const openTask = yield* run(taskOf(missionId))
              const hiddenTask = yield* run(taskOf(missionId, hiddenTeam, 'LPH'))
              const now = toDate(wallClockMillis())

              const changeOf = (
                name: string,
                change: {
                  readonly teamId: string
                  readonly repoBindingId: string
                  readonly sourceBranch: string
                  readonly targetBranch: string
                }
              ) => {
                const changeRequestId = `${name}-${createId()}`

                return {
                  id: changeRequestId,
                  workspaceId,
                  ...change,
                  provider: 'gitlab' as const,
                  host: 'gitlab.com',
                  owner: repositoryOwner,
                  repositoryName: 'platform',
                  providerRepositoryId: '42',
                  url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/${changeRequestId}`,
                  externalId: changeRequestId,
                  title: name,
                  status: 'merged' as const,
                  lastObservedAt: now,
                  createdByActorType: 'human' as const,
                  createdByActorId: 'user-1',
                  createdAt: now,
                  updatedAt: now
                }
              }

              const intoBranch = (name: string, changeTeam: string, repoBindingId: string) =>
                changeOf(name, { teamId: changeTeam, repoBindingId, sourceBranch: name, targetBranch: branch })

              const open = intoBranch('open', teamId, sharedRepository)
              const hidden = intoBranch('hidden', hiddenTeam, hiddenRepository)

              const linkOf = (changeRequestId: string, taskId: string) => ({
                changeRequestId,
                taskId,
                workspaceId,
                linkedByActorType: 'human' as const,
                linkedByActorId: 'user-1',
                createdAt: now,
                updatedAt: now
              })

              const land = yield* run(admit())

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    yield* db.insert(repoBindings).values({
                      id: hiddenRepository,
                      workspaceId,
                      teamId: hiddenTeam,
                      provider: 'gitlab',
                      host: 'gitlab.com',
                      owner: repositoryOwner,
                      name: hiddenRepository,
                      defaultTargetBranch: 'master',
                      createdAt: now,
                      updatedAt: now
                    })
                    yield* db.insert(changeRequests).values([
                      open,
                      hidden,
                      changeOf('landed-hidden', {
                        teamId: hiddenTeam,
                        repoBindingId: sharedRepository,
                        sourceBranch: branch,
                        targetBranch: 'master'
                      })
                    ])
                    yield* db
                      .insert(changeRequestTasks)
                      .values([linkOf(open.id, openTask), linkOf(hidden.id, hiddenTask)])
                    yield* db.update(missions).set({ targetBranch: branch }).where(eq(missions.id, missionId))
                    yield* db.update(tasks).set({ stateCategory: 'completed' }).where(eq(tasks.missionId, missionId))
                    yield* db
                      .update(runs)
                      .set({
                        loopId: 'land',
                        repoBindingId: sharedRepository,
                        inputJson: { source: branch },
                        createdAt: toDate(now.getTime() - 60_000)
                      })
                      .where(eq(runs.id, land.id))
                  })
                )
              )

              const repositoriesNow = Effect.map(run(pmOf(lease).get(missionId)), read =>
                (read.branchRepositories ?? []).map(({ repoBindingId, openDelivery }) => ({
                  repoBindingId,
                  openDelivery
                }))
              )

              expect(yield* repositoriesNow).toEqual([
                { repoBindingId: sharedRepository, openDelivery: `Land Run ${land.id}` }
              ])

              yield* run(
                withDb(db =>
                  db
                    .insert(teamMembers)
                    .values({ id: createId(), teamId: hiddenTeam, userId: 'user-1', createdAt: now })
                )
              )

              const asMember = yield* repositoriesNow

              expect(asMember).toHaveLength(2)
              expect(asMember).toContainEqual({ repoBindingId: hiddenRepository, openDelivery: undefined })
              expect(asMember).toContainEqual({ repoBindingId: sharedRepository, openDelivery: undefined })
            })
        )

        it.live(
          "starts a ready gate through the gate's own check for the Missions its PM Run's Delivery Owner leads, and refuses the others",
          () =>
            Effect.gen(function* () {
              const pm = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(pm.id)))
              const visionId = yield* run(visionOf('Gated'))
              const startGate = (missionId: string) => withStore(store => store.startGate(lease, { missionId }))

              yield* run(withDb(db => db.update(visions).set({ pmRunId: pm.id }).where(eq(visions.id, visionId))))

              const readyGate = (name: string, more: { readonly leadId?: string; readonly visibility?: 'private' }) =>
                Effect.gen(function* () {
                  const missionId = yield* missionOf(name, {
                    visionId,
                    ...(more.visibility === undefined ? undefined : { visibility: more.visibility })
                  })

                  const gateTaskId = yield* taskOf(missionId)

                  yield* withDb(db =>
                    db
                      .update(missions)
                      .set({
                        gateTaskId,
                        gateReadyTaskId: gateTaskId,
                        ...(more.leadId === undefined ? undefined : { leadId: more.leadId })
                      })
                      .where(eq(missions.id, missionId))
                  )

                  return { missionId, gateTaskId }
                })

              const stateOf = (taskId: string) =>
                withDb(db => db.select({ stateId: tasks.stateId }).from(tasks).where(eq(tasks.id, taskId))).pipe(
                  Effect.map(([task]) => task?.stateId)
                )

              const led = yield* run(readyGate('GateLed', { leadId: 'user-1' }))
              const unled = yield* run(readyGate('GateUnled', {}))
              const hidden = yield* run(readyGate('GateHidden', { leadId: 'user-1', visibility: 'private' }))
              const unledState = yield* run(stateOf(unled.gateTaskId))
              const hiddenState = yield* run(stateOf(hidden.gateTaskId))

              expect(yield* run(startGate(led.missionId))).toEqual(
                GateStarted.make({ taskId: led.gateTaskId, stateId: `${id}-team:Ready for agents` })
              )
              expect(yield* run(stateOf(led.gateTaskId))).toBe(`${id}-team:Ready for agents`)
              expect(yield* run(startGate(led.missionId))).toEqual(
                GateLeft.make({ taskId: led.gateTaskId, stateCategory: 'unstarted' })
              )

              expect(yield* failure(startGate(unled.missionId))).toBe('gate_start_not_allowed')
              expect(yield* run(stateOf(unled.gateTaskId))).toBe(unledState)

              expect(yield* failure(startGate(hidden.missionId))).toBe('not_found')
              expect(yield* run(stateOf(hidden.gateTaskId))).toBe(hiddenState)
            })
        )

        it.live(
          'sets a planned Mission with a gate active for its PM Run, completing one already done, and refuses the rest',
          () =>
            Effect.gen(function* () {
              const pm = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(pm.id)))
              const visionId = yield* run(visionOf('Activated'))
              const activate = (missionId: string) => withStore(store => store.activateMission(lease, { missionId }))

              yield* run(withDb(db => db.update(visions).set({ pmRunId: pm.id }).where(eq(visions.id, visionId))))

              const planned = (
                name: string,
                more: { readonly gated?: false; readonly visibility?: 'private'; readonly status?: 'paused' } = {}
              ) =>
                Effect.gen(function* () {
                  const missionId = yield* missionOf(name, {
                    visionId,
                    ...(more.visibility === undefined ? undefined : { visibility: more.visibility })
                  })

                  const gateTaskId = more.gated === false ? null : yield* taskOf(missionId)

                  yield* withDb(db =>
                    db
                      .update(missions)
                      .set({ status: more.status ?? 'planned', gateTaskId })
                      .where(eq(missions.id, missionId))
                  )

                  return { missionId, gateTaskId }
                })

              const statusOf = (missionId: string) =>
                withDb(db =>
                  db.select({ status: missions.status }).from(missions).where(eq(missions.id, missionId))
                ).pipe(Effect.map(([row]) => row?.status))

              const gated = yield* run(planned('Gated'))
              const { cursor } = yield* run(pmOf(lease).list({ missionId: gated.missionId }))

              expect(yield* run(activate(gated.missionId))).toEqual({ missionId: gated.missionId, activated: true })
              expect(yield* run(statusOf(gated.missionId))).toBe('active')
              expect(
                (yield* run(
                  readTypes(lease, cursor, ['mission.status_changed'], { correlate: { missionId: gated.missionId } })
                )).events.map(event => [event.data.from, event.data.to])
              ).toEqual([['planned', 'active']])
              expect(yield* run(activate(gated.missionId))).toEqual({ missionId: gated.missionId, activated: false })

              const done = yield* run(planned('Done'))

              yield* run(
                withDb(db =>
                  db
                    .update(tasks)
                    .set({ stateCategory: 'completed' })
                    .where(eq(tasks.id, done.gateTaskId ?? ''))
                )
              )

              expect(yield* run(activate(done.missionId))).toEqual({ missionId: done.missionId, activated: true })
              expect(yield* run(statusOf(done.missionId))).toBe('completed')

              const ungated = yield* run(planned('Ungated', { gated: false }))
              const paused = yield* run(planned('Paused', { status: 'paused' }))
              const hidden = yield* run(planned('Hidden', { visibility: 'private' }))

              expect(yield* failure(activate(ungated.missionId))).toBe('mission_has_no_gate')
              expect(yield* failure(activate(paused.missionId))).toBe('mission_not_planned')
              expect(yield* failure(activate(hidden.missionId))).toBe('not_found')
              expect(yield* run(statusOf(hidden.missionId))).toBe('planned')

              const other = yield* run(admit())
              const otherLease = leaseOf(yield* run(claimRun(other.id)))
              const notTheirs = yield* run(planned('NotTheirs'))

              expect(
                yield* failure(
                  withStore(store => store.activateMission(otherLease, { missionId: notTheirs.missionId }))
                )
              ).toBe('not_the_pm')
              expect(yield* run(statusOf(notTheirs.missionId))).toBe('planned')
            })
        )

        it.live(
          'answers activateMission alike for a missing Mission and one its Delivery Owner cannot see, whoever is its PM',
          () =>
            Effect.gen(function* () {
              const pm = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(pm.id)))
              const drivenVisionId = yield* run(visionOf('Driven'))
              const otherVisionId = yield* run(visionOf('Undriven'))
              const privateVisionId = yield* run(visionOf('UndrivenUnseen', 'private'))

              yield* run(withDb(db => db.update(visions).set({ pmRunId: pm.id }).where(eq(visions.id, drivenVisionId))))

              const missing = `${id}-mission-missing-${createId()}`
              const driven = yield* run(missionOf('DrivenHidden', { visionId: drivenVisionId, visibility: 'private' }))
              const undriven = yield* run(missionOf('OtherHidden', { visionId: otherVisionId, visibility: 'private' }))
              const underHidden = yield* run(missionOf('OtherUnderHidden', { visionId: privateVisionId }))
              const drivenOpen = yield* run(missionOf('DrivenOpen', { visionId: drivenVisionId }))
              const undrivenOpen = yield* run(missionOf('OtherOpen', { visionId: otherVisionId }))

              const refusals = (missionIds: readonly string[]) =>
                Effect.forEach(missionIds, missionId =>
                  failure(withStore(store => store.activateMission(lease, { missionId })))
                )

              expect(yield* refusals([missing, driven, undriven, underHidden])).toEqual(
                Array.from({ length: 4 }, () => 'not_found')
              )
              expect(yield* refusals([undrivenOpen])).toEqual(['not_the_pm'])

              yield* run(
                withDb(db =>
                  db
                    .update(runs)
                    .set({
                      triggerJson: sql`jsonb_set(${runs.triggerJson}, '{metadata,requestedByUserId}', to_jsonb(${`${id}-former-member`}::text))`
                    })
                    .where(eq(runs.id, pm.id))
                )
              )

              expect(yield* refusals([missing, drivenOpen, undrivenOpen])).toEqual(
                Array.from({ length: 3 }, () => 'not_found')
              )
            })
        )

        it.live(
          'tells a person outside a private Mission or Vision, or the Workspace, nothing of a Mission it cannot set active',
          () =>
            Effect.gen(function* () {
              const visionId = yield* run(visionOf('Seen'))
              const privateVisionId = yield* run(visionOf('Unseen', 'private'))

              const activate = (missionId: string, person: string) =>
                run(
                  Effect.flatMap(KitmanDb, db =>
                    db.transaction(tx => activatePlannedMissionIn(tx, workspaceId, missionId, person))
                  )
                ).pipe(Effect.map(activation => activation._tag))

              const inStatus = (missionId: string, status: 'active' | 'paused' | 'planned') =>
                run(withDb(db => db.update(missions).set({ status }).where(eq(missions.id, missionId))))

              const hidden = yield* run(missionOf('Hidden', { visionId, visibility: 'private' }))
              const underHidden = yield* run(missionOf('UnderHidden', { visionId: privateVisionId }))
              const open = yield* run(missionOf('Open', { visionId }))

              for (const status of ['active', 'paused', 'planned'] as const) {
                yield* Effect.forEach([hidden, underHidden, open], missionId => inStatus(missionId, status))

                expect(yield* activate(hidden, 'user-1')).toBe('NotVisible')
                expect(yield* activate(underHidden, 'user-1')).toBe('NotVisible')
                expect(yield* activate(open, `${id}-former-member`)).toBe('NotVisible')
              }

              expect(yield* activate(open, 'user-1')).toBe('NoGate')
            })
        )

        it.live(
          'starts a Run in the Team startRun names, in its default repository, and refuses a hidden Team or one with none',
          () =>
            Effect.gen(function* () {
              const starter = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(starter.id)))

              const start = (step: string, startTeamId: string) =>
                withStore(store =>
                  store.startRun(lease, {
                    step,
                    loop: loopSlug,
                    input: { name: step },
                    teamId: startTeamId,
                    defaultRepository: true
                  })
                )

              const defaulted = `${id}-pm-defaulted-${createId()}`
              const bare = `${id}-pm-bare-${createId()}`

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    yield* seedTeam(db, { workspaceId, teamId: defaulted, key: 'TDF' })
                    yield* seedTeam(db, { workspaceId, teamId: bare, key: 'TBR' })
                    yield* db
                      .insert(teamDeliverySettings)
                      .values({ teamId: defaulted, workspaceId, defaultRepoBindingId: `${id}-repo` })
                  })
                )
              )

              const started = yield* run(start('in-team', defaulted))

              expect(
                yield* run(
                  withDb(db =>
                    db
                      .select({ teamId: runs.teamId, repoBindingId: runs.repoBindingId })
                      .from(runs)
                      .where(eq(runs.id, started.runId))
                  )
                )
              ).toEqual([{ teamId: defaulted, repoBindingId: `${id}-repo` }])
              expect(yield* failure(start('no-default', bare))).toBe('repo_binding_not_found')
              expect(yield* failure(start('hidden', yield* run(privateTeam('THD'))))).toBe('team_not_found')
            })
        )

        it.live("looks for the default repository in a Task's own Team, whatever Team startRun names", () =>
          Effect.gen(function* () {
            const starter = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(starter.id)))
            const defaulted = `${id}-pm-task-defaulted-${createId()}`
            const bare = `${id}-pm-task-bare-${createId()}`
            const inDefaulted = `${id}-pm-task-${createId()}`
            const inBare = `${id}-pm-task-${createId()}`

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  yield* seedTeam(db, { workspaceId, teamId: defaulted, key: 'TTD' })
                  yield* seedTeam(db, { workspaceId, teamId: bare, key: 'TTB' })
                  yield* seedTask(db, { id: inDefaulted, workspaceId, teamId: defaulted, key: 'TTD', number: 1 })
                  yield* seedTask(db, { id: inBare, workspaceId, teamId: bare, key: 'TTB', number: 1 })
                  yield* db
                    .insert(teamDeliverySettings)
                    .values({ teamId: defaulted, workspaceId, defaultRepoBindingId: `${id}-repo` })
                })
              )
            )

            const start = (taskId: string, startTeamId: string) =>
              withStore(store =>
                store.startRun(lease, {
                  step: `start-${taskId}`,
                  loop: loopSlug,
                  input: { name: 'Ada' },
                  taskId,
                  teamId: startTeamId,
                  defaultRepository: true
                })
              )

            const started = yield* run(start(inDefaulted, bare))

            expect(
              yield* run(
                withDb(db =>
                  db
                    .select({ teamId: runs.teamId, repoBindingId: runs.repoBindingId })
                    .from(runs)
                    .where(eq(runs.id, started.runId))
                )
              )
            ).toEqual([{ teamId: defaulted, repoBindingId: `${id}-repo` }])
            expect(yield* failure(start(inBare, defaulted))).toBe('repo_binding_not_found')
          })
        )

        it.live("refuses to start a Run in a Team whose default repository is a private Team's", () =>
          Effect.gen(function* () {
            const starter = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(starter.id)))
            const owningTeam = yield* run(privateTeam('TPO'))
            const visibleTeam = `${id}-pm-borrowing-${createId()}`
            const repoBindingId = `${id}-private-repo-${createId()}`
            const now = toDate(wallClockMillis())

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  yield* seedTeam(db, { workspaceId, teamId: visibleTeam, key: 'TBO' })
                  yield* db.insert(repoBindings).values({
                    id: repoBindingId,
                    workspaceId,
                    teamId: owningTeam,
                    provider: 'gitlab',
                    host: 'gitlab.com',
                    owner: repositoryOwner,
                    name: repoBindingId,
                    defaultTargetBranch: 'master',
                    createdAt: now,
                    updatedAt: now
                  })
                  yield* db
                    .insert(teamDeliverySettings)
                    .values({ teamId: visibleTeam, workspaceId, defaultRepoBindingId: repoBindingId })
                })
              )
            )

            expect(
              yield* failure(
                withStore(store =>
                  store.startRun(lease, {
                    step: 'borrowed',
                    loop: loopSlug,
                    input: { name: 'Ada' },
                    teamId: visibleTeam,
                    defaultRepository: true
                  })
                )
              )
            ).toBe('repo_binding_not_found')
          })
        )

        it.live('starts nothing, and finds no Run it started, for a Delivery Owner no longer in the Workspace', () =>
          Effect.gen(function* () {
            const starter = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(starter.id)))

            const start = (step: string) =>
              withStore(store => store.startRun(lease, { step, loop: loopSlug, input: { name: step }, teamId }))

            yield* run(
              withDb(db =>
                db
                  .update(runs)
                  .set({
                    triggerJson: sql`jsonb_set(${runs.triggerJson}, '{metadata,requestedByUserId}', to_jsonb(${`${id}-former-member`}::text))`,
                    startKey: `run:${starter.id}:before`
                  })
                  .where(eq(runs.id, starter.id))
              )
            )

            expect(yield* failure(start('before'))).toBe('not_found')
            expect(yield* failure(start('after'))).toBe('not_found')
            expect(
              yield* run(withDb(db => db.select({ id: runs.id }).from(runs).where(eq(runs.startedByRunId, starter.id))))
            ).toEqual([])
          })
        )

        it.live('finds no Run a repeated start already started once its Delivery Owner may not read it', () =>
          Effect.gen(function* () {
            const starter = yield* run(admit())
            const lease = leaseOf(yield* run(claimRun(starter.id)))

            const start = withStore(store =>
              store.startRun(lease, { step: 'again', loop: loopSlug, input: { name: 'Ada' } })
            )

            const started = yield* run(start)
            const hiddenTeam = yield* run(privateTeam('TPR'))

            expect(yield* run(start)).toEqual(started)

            yield* run(withDb(db => db.update(runs).set({ teamId: hiddenTeam }).where(eq(runs.id, started.runId))))

            expect(yield* failure(start)).toBe('not_found')
          })
        )

        it.live(
          "parks a Task of the Mission in its Team's Backlog for the Mission's own PM Run or Child, and refuses another PM, a closed Task and one outside the Mission",
          () =>
            Effect.gen(function* () {
              const pm = yield* run(admit())
              const child = yield* run(admit())
              const otherPm = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(pm.id)))
              const childLease = leaseOf(yield* run(claimRun(child.id)))
              const otherLease = leaseOf(yield* run(claimRun(otherPm.id)))
              const visionId = yield* run(visionOf('Parked'))
              const otherVisionId = yield* run(visionOf('Parked elsewhere'))
              const missionId = yield* run(missionOf('Parked', { visionId }))
              const taskId = yield* run(taskOf(missionId))
              const done = yield* run(taskOf(missionId))
              const outside = yield* run(taskOf(undefined))
              const inReview = seededStateId(`${id}-team`, 'In Review')
              const backlog = seededStateId(`${id}-team`, 'Backlog')

              const parkTask = (of: string, by = lease) =>
                withStore(store =>
                  store.parkTask(by, { step: 'park', taskId: of, missionId, note: 'It needs a design first' })
                )

              const stateOf = (of: string) =>
                withDb(db => db.select({ stateId: tasks.stateId }).from(tasks).where(eq(tasks.id, of))).pipe(
                  Effect.map(([task]) => task?.stateId)
                )

              const pmOf = (runId: string, ofVision: string) =>
                withDb(db =>
                  Effect.gen(function* () {
                    yield* db.insert(pmRuns).values({
                      runId,
                      workspaceId,
                      visionId: ofVision,
                      startedBy: 'user-1',
                      idempotencyKey: `${runId}-key`
                    })
                    yield* db.update(visions).set({ pmRunId: runId }).where(eq(visions.id, ofVision))
                  })
                )

              yield* run(
                withDb(db =>
                  db.update(tasks).set({ stateId: inReview, stateCategory: 'started' }).where(eq(tasks.id, taskId))
                )
              )

              expect(yield* failure(parkTask(taskId))).toBe('not_the_pm')
              expect(yield* run(stateOf(taskId))).toBe(inReview)

              yield* run(pmOf(pm.id, visionId))
              yield* run(pmOf(otherPm.id, otherVisionId))

              // Another Vision's PM, its Delivery Owner able to read the Mission, is not this Mission's PM.
              expect(yield* failure(parkTask(taskId, otherLease))).toBe('not_the_pm')
              expect(yield* run(stateOf(taskId))).toBe(inReview)

              expect(yield* run(parkTask(taskId))).toEqual({ taskId, stateId: backlog })
              expect(yield* run(stateOf(taskId))).toBe(backlog)
              expect(yield* failure(parkTask(outside))).toBe('not_found')

              yield* run(
                withDb(db => db.update(missions).set({ pmChildRunId: child.id }).where(eq(missions.id, missionId)))
              )
              yield* run(
                withDb(db =>
                  db.update(tasks).set({ stateId: inReview, stateCategory: 'started' }).where(eq(tasks.id, taskId))
                )
              )

              expect(yield* run(parkTask(taskId, childLease))).toEqual({ taskId, stateId: backlog })

              const doneState = seededStateId(`${id}-team`, 'Done')

              yield* run(
                withDb(db =>
                  db.update(tasks).set({ stateId: doneState, stateCategory: 'completed' }).where(eq(tasks.id, done))
                )
              )

              expect(yield* failure(parkTask(done))).toBe('task_closed')
              expect(yield* run(stateOf(done))).toBe(doneState)
            })
        )

        it.live(
          "releases the Mission's unblocked Backlog Tasks to pickup for its PM, leaving a blocked Task, the gate, one a person parked with a Decision and one the PM parked",
          () =>
            Effect.gen(function* () {
              const pm = yield* run(admit())
              const lease = leaseOf(yield* run(claimRun(pm.id)))
              const visionId = yield* run(visionOf('Released'))
              const missionId = yield* run(missionOf('Released', { visionId }))
              const free = yield* run(taskOf(missionId))
              const blocked = yield* run(taskOf(missionId))
              const blocker = yield* run(taskOf(missionId))
              const parked = yield* run(taskOf(missionId))
              const gate = yield* run(taskOf(missionId))
              const outside = yield* run(taskOf(undefined))
              const backlog = seededStateId(`${id}-team`, 'Backlog')
              const pickup = seededStateId(`${id}-team`, 'Ready for agents')
              const done = seededStateId(`${id}-team`, 'Done')

              const releaseBacklog = () => withStore(store => store.releaseBacklog(lease, { missionId }))

              const stateOf = (of: string) =>
                withDb(db => db.select({ stateId: tasks.stateId }).from(tasks).where(eq(tasks.id, of))).pipe(
                  Effect.map(([task]) => task?.stateId)
                )

              expect(yield* failure(releaseBacklog())).toBe('not_the_pm')

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    yield* db.insert(pmRuns).values({
                      runId: pm.id,
                      workspaceId,
                      visionId,
                      startedBy: 'user-1',
                      idempotencyKey: `${pm.id}-key`
                    })
                    yield* db.update(visions).set({ pmRunId: pm.id }).where(eq(visions.id, visionId))
                    yield* db.update(missions).set({ gateTaskId: gate }).where(eq(missions.id, missionId))
                    yield* db
                      .update(tasks)
                      .set({ stateId: seededStateId(`${id}-team`, 'In Progress'), stateCategory: 'started' })
                      .where(eq(tasks.id, blocker))
                    yield* db.insert(taskRelations).values({
                      id: `${blocker}-blocks-${blocked}`,
                      workspaceId,
                      kind: 'blocks',
                      taskId: blocker,
                      relatedTaskId: blocked,
                      createdByActorType: 'human',
                      createdByActorId: 'user-1',
                      createdAt: toDate(wallClockMillis())
                    })
                    yield* db.insert(decisions).values({
                      id: `${parked}-parked`,
                      workspaceId,
                      scopeType: 'task',
                      scopeId: parked,
                      title: 'Parked',
                      decision: 'Wait for the launch',
                      rationale: 'A person parked it',
                      approvedByActorType: 'human',
                      approvedByActorId: 'user-1'
                    })
                  })
                )
              )

              expect(yield* run(releaseBacklog())).toEqual({ released: [{ taskId: free, stateId: pickup }] })
              expect(yield* run(stateOf(free))).toBe(pickup)
              expect(yield* run(stateOf(blocked))).toBe(backlog)
              expect(yield* run(stateOf(parked))).toBe(backlog)
              expect(yield* run(stateOf(gate))).toBe(backlog)
              expect(yield* run(stateOf(outside))).toBe(backlog)

              expect(
                yield* run(withStore(store => store.parkTask(lease, { step: 'park', taskId: free, missionId })))
              ).toEqual({
                taskId: free,
                stateId: backlog
              })

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    yield* db
                      .update(tasks)
                      .set({ stateId: done, stateCategory: 'completed' })
                      .where(eq(tasks.id, blocker))
                    yield* db.insert(decisions).values({
                      id: `${blocked}-designed`,
                      workspaceId,
                      scopeType: 'task',
                      scopeId: blocked,
                      title: 'Designed',
                      decision: 'Use the existing screen',
                      rationale: 'An agent chose it',
                      approvedByActorType: 'agent',
                      approvedByActorId: 'run:designer'
                    })
                  })
                )
              )

              expect(yield* run(releaseBacklog())).toEqual({ released: [{ taskId: blocked, stateId: pickup }] })
              expect(yield* run(releaseBacklog())).toEqual({ released: [] })
              expect(yield* run(stateOf(free))).toBe(backlog)
            })
        )

        describe('a Task that will not converge', () => {
          const backlog = seededStateId(`${id}-team`, 'Backlog')
          const started = seededStateId(`${id}-team`, 'In Progress')

          /** A Mission, and the leased Run that is its Vision's PM. */
          const drivenMission = Effect.gen(function* () {
            const pm = yield* admit()
            const lease = leaseOf(yield* claimRun(pm.id))
            const visionId = yield* visionOf('Stuck')
            const missionId = yield* missionOf('Stuck', { visionId })

            yield* withDb(db =>
              Effect.gen(function* () {
                yield* db.insert(pmRuns).values({
                  runId: pm.id,
                  workspaceId,
                  visionId,
                  startedBy: 'user-1',
                  idempotencyKey: `${pm.id}-key`
                })
                yield* db.update(visions).set({ pmRunId: pm.id }).where(eq(visions.id, visionId))
              })
            )

            return { pm, lease, missionId }
          })

          const stuckTask = (missionId: string, change: Partial<typeof tasks.$inferInsert> = {}) =>
            Effect.gen(function* () {
              const taskId = yield* taskOf(missionId)

              yield* withDb(db =>
                db
                  .update(tasks)
                  .set({
                    acceptanceCriteriaJson: ['It saves', 'It syncs', 'It prints'],
                    stateId: started,
                    stateCategory: 'started',
                    ...change
                  })
                  .where(eq(tasks.id, taskId))
              )

              return taskId
            })

          const taskRow = (taskId: string) =>
            Effect.flatMap(
              withDb(db => db.select().from(tasks).where(eq(tasks.id, taskId))),
              ([row]) => (row === undefined ? Effect.die(`no Task ${taskId}`) : Effect.succeed(row))
            )

          const labelsOf = (taskId: string) =>
            withDb(db =>
              db
                .select({ name: labels.name })
                .from(taskLabels)
                .innerJoin(labels, eq(labels.id, taskLabels.labelId))
                .where(eq(taskLabels.taskId, taskId))
            ).pipe(Effect.map(rows => rows.map(row => row.name)))

          it.live('is parked with a Label and one note, stays in Backlog, and loses the Label when moved out', () =>
            Effect.gen(function* () {
              const { lease, missionId } = yield* run(drivenMission)
              const taskId = yield* run(stuckTask(missionId, { stateId: backlog, stateCategory: 'backlog' }))

              const park = withStore(store =>
                store.parkTask(lease, { step: 'park:1', taskId, missionId, note: 'It needs a design first' })
              )

              yield* run(park)
              yield* run(park)

              expect(yield* run(labelsOf(taskId))).toEqual(['Parked by PM'])
              expect(
                yield* run(
                  withDb(db =>
                    db
                      .select({ content: taskThreadEntries.content })
                      .from(taskThreadEntries)
                      .where(eq(taskThreadEntries.taskId, taskId))
                  )
                )
              ).toEqual([{ content: 'It needs a design first' }])
              expect(yield* run(withStore(store => store.releaseBacklog(lease, { missionId })))).toEqual({
                released: []
              })

              const move = (stateId: string) =>
                Effect.flatMap(TaskCommands, commands =>
                  commands.changeState({
                    workspaceId,
                    taskId: TaskId.make(taskId),
                    actor: { type: 'human', id: UserId.make('user-1') },
                    stateId: WorkflowStateId.make(stateId)
                  })
                ).pipe(Effect.orDie)

              yield* run(move(started))

              expect(yield* run(labelsOf(taskId))).toEqual([])

              yield* run(move(backlog))

              expect(yield* run(labelsOf(taskId))).toEqual([])
            })
          )

          it.live('is narrowed once, its other criteria moved to one related Backlog Task of the Mission', () =>
            Effect.gen(function* () {
              const { lease, missionId } = yield* run(drivenMission)
              const taskId = yield* run(stuckTask(missionId, { domain: 'backend', priority: 2 }))

              const splitOff = {
                title: 'Sync and print',
                promise: 'Drafts sync and print',
                body: 'Moved off the Task that would not converge.',
                criteria: ['It syncs', 'It prints']
              }

              const narrow = (request: Partial<NarrowTaskRequest>) =>
                withStore(store => store.narrowTask(lease, { taskId, missionId, keep: ['It saves'], ...request }))

              expect(yield* failure(narrow({}))).toBe('narrow_criteria_mismatch')
              expect(yield* failure(narrow({ keep: ['It saves', 'It syncs'], splitOff }))).toBe(
                'narrow_criteria_mismatch'
              )
              expect(
                yield* failure(
                  narrow({ keep: [], splitOff: { ...splitOff, criteria: ['It saves', 'It syncs', 'It prints'] } })
                )
              ).toBe('narrow_takes_all')
              expect(yield* failure(narrow({ dropped: ['It syncs', 'It prints'] }))).toBe('narrow_not_approved')
              expect((yield* run(taskRow(taskId))).acceptanceCriteriaJson).toHaveLength(3)

              const narrowed = yield* run(narrow({ splitOff }))

              // The split-off Task took the Team's next number, which the seeded Tasks count on their own.
              pmTaskNumber += 1

              expect(yield* run(narrow({ splitOff }))).toEqual(narrowed)
              expect((yield* run(taskRow(taskId))).acceptanceCriteriaJson).toEqual(['It saves'])

              const inMission = yield* run(
                withDb(db => db.select().from(tasks).where(eq(tasks.missionId, missionId)).orderBy(tasks.createdAt))
              )

              expect(inMission).toHaveLength(2)
              expect(inMission.find(task => task.id !== taskId)).toMatchObject({
                id: narrowed.splitOff?.taskId,
                taskKey: narrowed.splitOff?.taskKey,
                title: 'Sync and print',
                promise: 'Drafts sync and print',
                acceptanceCriteriaJson: ['It syncs', 'It prints'],
                stateId: backlog,
                domain: 'backend',
                priority: 2
              })
              expect(
                yield* run(
                  withDb(db =>
                    db
                      .select({ kind: taskRelations.kind, relatedTaskId: taskRelations.relatedTaskId })
                      .from(taskRelations)
                      .where(eq(taskRelations.taskId, taskId))
                  )
                )
              ).toEqual([{ kind: 'related', relatedTaskId: narrowed.splitOff?.taskId }])
            })
          )

          it.live(
            "gives its PM's lesson to propose about the Mission or its Vision, and any other Run's to nobody",
            () =>
              Effect.gen(function* () {
                const { pm, lease, missionId } = yield* run(drivenMission)
                const stranger = yield* run(admit())
                const strangerLease = leaseOf(yield* run(claimRun(stranger.id)))
                const [mission] = yield* run(withDb(db => db.select().from(missions).where(eq(missions.id, missionId))))
                const given: PmLesson[] = []
                const text = 'Build one export at a time.'

                const propose = (about: 'mission' | 'vision', by = lease) =>
                  withStore(store =>
                    store.proposeLesson(by, { step: `lesson:${about}`, missionId, about, text }, lesson =>
                      Effect.sync(() => (given.push(lesson), { status: 'already_proposed' as const }))
                    )
                  )

                yield* run(propose('mission'))
                yield* run(propose('vision'))

                const lesson = {
                  runId: pm.id,
                  workspaceId,
                  actsFor: 'user-1',
                  text
                }

                expect(given).toEqual([
                  { ...lesson, subject: { missionId } },
                  { ...lesson, subject: { visionId: mission?.visionId } }
                ])
                expect(yield* failure(propose('mission', strangerLease))).toBe('not_the_pm')

                yield* run(
                  withDb(db =>
                    db.update(missions).set({ visionId: null, pmRunId: pm.id }).where(eq(missions.id, missionId))
                  )
                )

                expect(yield* failure(propose('vision'))).toBe('mission_without_vision')
                expect(given).toHaveLength(2)
              })
          )

          it.live(
            'proposes a lesson about the Vision only when all who see it may read the Mission and the PM Run',
            () =>
              Effect.gen(function* () {
                const { pm, lease, missionId } = yield* run(drivenMission)
                const [mission] = yield* run(withDb(db => db.select().from(missions).where(eq(missions.id, missionId))))
                const visionId = mission?.visionId ?? ''
                const other = `${pm.id}-other`

                const propose = (about: 'mission' | 'vision') =>
                  withStore(store =>
                    store.proposeLesson(lease, { step: 'lesson', missionId, about, text: 'Keep it apart.' }, () =>
                      Effect.succeed({ status: 'already_proposed' as const })
                    )
                  )

                const answered = { status: 'already_proposed' }

                yield* run(
                  withDb(db =>
                    Effect.gen(function* () {
                      yield* db.insert(users).values({ id: other, name: 'Other', email: `${other}@example.com` })
                      yield* db.update(missions).set({ visibility: 'private' }).where(eq(missions.id, missionId))
                      yield* db.insert(missionMembers).values({ missionId, userId: 'user-1' })
                    })
                  )
                )

                expect(yield* failure(propose('vision'))).toBe('vision_seen_more_widely')
                expect(yield* run(propose('mission'))).toEqual(answered)

                yield* run(
                  withDb(db =>
                    Effect.gen(function* () {
                      yield* db.update(visions).set({ visibility: 'private' }).where(eq(visions.id, visionId))
                      yield* db.insert(visionMembers).values({ visionId, userId: 'user-1' })
                    })
                  )
                )

                expect(yield* run(propose('vision'))).toEqual(answered)

                yield* run(withDb(db => db.insert(visionMembers).values({ visionId, userId: other })))

                expect(yield* failure(propose('vision'))).toBe('vision_seen_more_widely')

                yield* run(withDb(db => db.insert(missionMembers).values({ missionId, userId: other })))

                expect(yield* run(propose('vision'))).toEqual(answered)

                const hiddenTeam = yield* run(privateTeam('LSN'))

                yield* run(
                  withDb(db =>
                    Effect.gen(function* () {
                      yield* db.update(runs).set({ teamId: hiddenTeam }).where(eq(runs.id, pm.id))
                      yield* db.insert(teamMembers).values({ id: createId(), teamId: hiddenTeam, userId: 'user-1' })
                    })
                  )
                )

                expect(yield* failure(propose('vision'))).toBe('vision_seen_more_widely')

                yield* run(
                  withDb(db => db.insert(teamMembers).values({ id: createId(), teamId: hiddenTeam, userId: other }))
                )

                expect(yield* run(propose('vision'))).toEqual(answered)
              })
          )

          it.live('proposes a lesson once for its Step, answering the same Memory when the Step runs again', () =>
            Effect.gen(function* () {
              const { lease, missionId } = yield* run(drivenMission)
              const db = yield* run(withDb(Effect.succeed))
              const memoryId = createId()
              let made = 0

              const propose = (step: string) =>
                withStore(store =>
                  store.proposeLesson(
                    lease,
                    { step, missionId, about: 'mission', text: 'Build one export at a time.' },
                    (_lesson, record) =>
                      Effect.gen(function* () {
                        made += 1

                        if (made > 1) return { status: 'already_proposed' as const }

                        yield* db.transaction(tx => record(tx, { kind: 'memory', id: memoryId }))

                        return { status: 'proposed' as const, memoryId }
                      })
                  )
                )

              expect(yield* run(propose('lesson:1'))).toEqual({ status: 'proposed', memoryId })
              expect(yield* run(propose('lesson:1'))).toEqual({ status: 'proposed', memoryId })
              expect(made).toBe(1)
              expect(yield* run(propose('lesson:2'))).toEqual({ status: 'already_proposed' })
            })
          )

          it.live("drops a criterion only on a person's answer to a human-only Question of the PM", () =>
            Effect.gen(function* () {
              const { lease, missionId } = yield* run(drivenMission)
              const taskId = yield* run(stuckTask(missionId))

              const ask = (step: string, humanOnly: boolean) =>
                Effect.gen(function* () {
                  const { questionId } = yield* withStore(store =>
                    store.openQuestion(lease, step, {
                      prompt: 'Drop them?',
                      options: ['Narrow and rebuild', 'Park'],
                      humanOnly
                    })
                  )

                  yield* withStore(store =>
                    store.answerQuestion({
                      questionId,
                      value: 'Narrow and rebuild',
                      answeredByUserId: 'user-1',
                      idempotencyKey: questionId
                    })
                  )

                  return questionId
                })

              const drop = (approvedByQuestionId: string) =>
                withStore(store =>
                  store.narrowTask(lease, {
                    taskId,
                    missionId,
                    keep: ['It saves'],
                    dropped: ['It syncs', 'It prints'],
                    approvedByQuestionId
                  })
                )

              expect(yield* failure(drop(yield* run(ask('open', false))))).toBe('narrow_not_approved')

              const approved = yield* run(ask('human', true))

              expect(yield* run(drop(approved))).toEqual({ taskId })
              expect(yield* run(drop(approved))).toEqual({ taskId })
              expect((yield* run(taskRow(taskId))).acceptanceCriteriaJson).toEqual(['It saves'])
            })
          )

          it.live("is diagnosed from its Runs, and from the rebuild and take-over the Mission's PM started", () =>
            Effect.gen(function* () {
              const { pm, lease, missionId } = yield* run(drivenMission)
              const taskId = yield* run(stuckTask(missionId, { creatorActorType: 'agent', assigneeId: null }))
              const stranger = yield* run(admit())
              const strangerLease = leaseOf(yield* run(claimRun(stranger.id)))
              const grounds = withStore(store => store.diagnosisGrounds(lease, { taskId, missionId }))
              const start = { loop: loopSlug, input: { name: 'Ada', taskId }, taskId }

              const settle = (runId: string) =>
                run(
                  withDb(db =>
                    db
                      .update(runs)
                      .set({ status: 'failed', failureSummary: 'The checks stay red' })
                      .where(eq(runs.id, runId))
                  )
                )

              // Any Loop may start a Run with this purpose; only the PM's counts.
              const spoofed = yield* run(
                withStore(store => store.startRun(strangerLease, { step: 'spoof', ...start, purpose: 'pm:narrowed' }))
              )

              yield* settle(spoofed.runId)

              const before = yield* run(grounds)

              expect(before).toMatchObject({
                task: { id: taskId, requestedByPerson: false, closed: false, parked: false },
                mission: { id: missionId, name: 'Stuck', outOfScope: [] },
                runs: [{ id: spoofed.runId, status: 'failed', failure: 'The checks stay red' }]
              })
              expect(before.narrowed).toBeUndefined()

              const rebuild = yield* run(
                withStore(store =>
                  store.startRun(lease, {
                    step: 'narrow',
                    ...start,
                    purpose: 'pm:narrowed',
                    idempotencyKey: `pm-narrowed:${taskId}`,
                    steer: 'Start from the parser'
                  })
                )
              )

              yield* settle(rebuild.runId)

              const takeover = yield* run(
                withStore(store =>
                  store.admitChild(lease, {
                    step: 'take-over',
                    loop: loopSlug,
                    input: { name: 'Ada', taskId },
                    deferredName: 'start_child/take-over',
                    purpose: 'pm:takeover',
                    steer: 'Start from the printer'
                  })
                )
              )

              expect(takeover.parentRunId).toBe(pm.id)

              const after = yield* run(grounds)

              expect(after.narrowed).toEqual({
                runId: rebuild.runId,
                status: 'failed',
                steer: 'Start from the parser'
              })
              expect(after.takeover).toEqual({
                runId: takeover.runId,
                status: 'running',
                steer: 'Start from the printer'
              })
              expect(after.runs.map(entry => entry.purpose)).toEqual(['pm:takeover', 'pm:narrowed', 'pm:narrowed'])

              expect(
                yield* failure(withStore(store => store.diagnosisGrounds(strangerLease, { taskId, missionId })))
              ).toBe('not_the_pm')
            })
          )

          it.live("withholds a private Team's Task and Runs unless every reader of the PM Run may read that Team", () =>
            Effect.gen(function* () {
              const { pm, lease, missionId } = yield* run(drivenMission)
              const hiddenTeam = yield* run(privateTeam('PMG'))

              yield* run(
                withDb(db => db.insert(teamMembers).values({ id: createId(), teamId: hiddenTeam, userId: 'user-1' }))
              )

              const taskId = yield* run(stuckTask(missionId, { title: 'Merger table', description: 'Secret terms' }))
              const start = { loop: loopSlug, input: { name: 'Ada', taskId }, taskId }

              const rebuild = yield* run(
                withStore(store =>
                  store.startRun(lease, { step: 'narrow', ...start, purpose: 'pm:narrowed', steer: 'Drop the merger' })
                )
              )

              const grounds = withStore(store => store.diagnosisGrounds(lease, { taskId, missionId }))

              const inHiddenTeam = (runId: string) =>
                withDb(db => db.update(runs).set({ teamId: hiddenTeam }).where(eq(runs.id, runId)))

              yield* run(
                withDb(db =>
                  db
                    .update(runs)
                    .set({ status: 'failed', failureSummary: 'Secret cause' })
                    .where(eq(runs.id, rebuild.runId))
                )
              )

              const hiddenRun = {
                id: rebuild.runId,
                purpose: 'pm:narrowed',
                status: 'failed',
                steps: [],
                withheld: true
              }

              expect(yield* run(grounds)).toMatchObject({
                task: { title: 'Merger table' },
                runs: [{ id: rebuild.runId, failure: 'Secret cause' }],
                narrowed: { steer: 'Drop the merger' }
              })

              yield* run(inHiddenTeam(rebuild.runId))

              const runHidden = yield* run(grounds)

              expect(runHidden.task).toMatchObject({ title: 'Merger table' })
              expect(runHidden.runs).toEqual([expect.objectContaining(hiddenRun)])
              expect(runHidden.runs[0]?.failure).toBeUndefined()
              expect(runHidden.narrowed).toEqual({ runId: rebuild.runId, status: 'failed' })

              yield* run(
                withDb(db =>
                  db
                    .update(tasks)
                    .set({ teamId: hiddenTeam, stateId: seededStateId(hiddenTeam, 'In Progress') })
                    .where(eq(tasks.id, taskId))
                )
              )

              const withheld = yield* run(grounds)

              expect(withheld.task).toEqual({
                id: taskId,
                key: taskId,
                title: taskId,
                acceptanceCriteria: [],
                labels: [],
                withheld: true,
                requestedByPerson: expect.any(Boolean),
                closed: false,
                parked: false
              })
              expect(withheld.runs).toEqual([expect.objectContaining(hiddenRun)])
              expect(withheld.runs[0]?.failure).toBeUndefined()
              expect(withheld.narrowed).toEqual({ runId: rebuild.runId, status: 'failed' })

              yield* run(inHiddenTeam(pm.id))

              const shared = yield* run(grounds)

              expect(shared.task).toMatchObject({ title: 'Merger table', description: 'Secret terms' })
              expect(shared.task.withheld).toBeUndefined()
              expect(shared.narrowed?.steer).toBe('Drop the merger')
            })
          )

          describe('and its Mission as the PM reports it', () => {
            const hours = 60 * 60 * 1000
            const ago = (time: number) => toDate(wallClockMillis() - time)

            const reportingMission = Effect.gen(function* () {
              const driven = yield* drivenMission

              yield* withDb(db =>
                db
                  .update(runs)
                  .set({ grantedCapabilities: ['read_mission', 'draft_update'] })
                  .where(eq(runs.id, driven.pm.id))
              )

              return driven
            })

            /** A Task completed `took` after its latest move into a pickup state, which an earlier one preceded. */
            const doneTask = (missionId: string | undefined, took: number, doneTeam = `${id}-team`, key = 'GRT') =>
              Effect.gen(function* () {
                const doneId = yield* taskOf(missionId, doneTeam, key)
                const completedAt = ago(hours)

                const move = (sequence: number, at: Date, toCategory: string, toPickup: boolean) => ({
                  id: createId(),
                  taskId: doneId,
                  sequence,
                  event: 'TaskStateChanged',
                  payloadJson: { fromCategory: 'backlog', toCategory, toPickup },
                  actorType: 'human' as const,
                  actorId: 'user-1',
                  causeJson: { kind: 'user' },
                  occurredAt: at
                })

                yield* withDb(db =>
                  Effect.gen(function* () {
                    yield* db
                      .update(tasks)
                      .set({ stateId: seededStateId(doneTeam, 'Done'), stateCategory: 'completed', completedAt })
                      .where(eq(tasks.id, doneId))
                    yield* db
                      .insert(taskHistory)
                      .values([
                        move(1001, toDate(completedAt.getTime() - took - 50 * hours), 'unstarted', true),
                        move(1002, toDate(completedAt.getTime() - took), 'unstarted', true),
                        move(1003, completedAt, 'completed', false)
                      ])
                  })
                )

                return doneId
              })

            it.live(
              "reads its open and parked Tasks, its own Tasks' lead time and the health a PM Run last reported",
              () =>
                Effect.gen(function* () {
                  const { pm, lease, missionId } = yield* run(reportingMission)
                  const standing = withStore(store => store.missionStanding(lease, missionId))
                  const parked = yield* run(stuckTask(missionId))

                  yield* run(stuckTask(missionId))
                  yield* run(stuckTask(missionId, { stateCategory: 'canceled' }))

                  for (const took of [2, 4, 9]) yield* run(doneTask(missionId, took * hours))
                  yield* run(withStore(store => store.parkTask(lease, { step: 'park', taskId: parked, missionId })))
                  yield* run(
                    withDb(db =>
                      db.update(missions).set({ targetDate: '2030-01-02' }).where(eq(missions.id, missionId))
                    )
                  )

                  const read = yield* run(standing)

                  expect(read).toEqual({
                    at: expect.any(String),
                    status: 'active',
                    targetDate: '2030-01-02',
                    openTasks: 2,
                    parked: [{ id: parked, key: expect.stringMatching(/^GRT-/u) }],
                    leadTimes: { mission: 4 * hours }
                  })

                  const update = (
                    updateId: string,
                    health: 'on_track' | 'at_risk' | 'off_track',
                    runId: string,
                    at: Date
                  ) => ({
                    id: `${missionId}-${updateId}`,
                    workspaceId,
                    missionId,
                    authorId: 'user-1',
                    health,
                    note: 'Quiet.',
                    draftedAt: at,
                    draftedByRunId: runId
                  })

                  const other = yield* run(admit())

                  yield* run(
                    withDb(db =>
                      db
                        .insert(missionUpdates)
                        .values([
                          { ...update('posted', 'on_track', pm.id, ago(3 * hours)), postedAt: ago(hours) },
                          update('draft', 'at_risk', pm.id, ago(2 * hours)),
                          update('other', 'off_track', other.id, ago(hours))
                        ])
                    )
                  )

                  expect((yield* run(standing)).reported).toEqual({ updateId: `${missionId}-draft`, health: 'at_risk' })
                })
            )

            it.live('says when the version its Run was moved from last read Events', () =>
              Effect.gen(function* () {
                const { pm, lease, missionId } = yield* run(reportingMission)
                const standing = run(withStore(store => store.missionStanding(lease, missionId)))
                const digest = digestSha256(`${missionId}:moved`, 'hex')
                const readUntil = '2026-12-17T09:00:00.000Z'

                expect((yield* standing).handledUntil).toBeUndefined()

                yield* run(
                  withDb(db =>
                    Effect.gen(function* () {
                      yield* db.insert(kitBundles).values({ digest, bundle: Buffer.from('') })
                      yield* db.update(runs).set({ kitBundleDigest: digest }).where(eq(runs.id, pm.id))

                      yield* db.insert(runJournalActivities).values({
                        runId: pm.id,
                        name: `action/loop_moved:${digest}`,
                        attempt: 1,
                        exitJson: journalSuccess({ v: 1, kind: 'loop_moved', readUntil })
                      })
                    })
                  )
                )

                expect((yield* standing).handledUntil).toBe(readUntil)
              })
            )

            it.live(
              "goes by the lead time of its open Tasks' Teams since it became active when its own give none",
              () =>
                Effect.gen(function* () {
                  const { lease, missionId } = yield* run(reportingMission)
                  const busyTeam = yield* run(privateTeam('PMB'))

                  const leadTimes = run(withStore(store => store.missionStanding(lease, missionId))).pipe(
                    Effect.map(read => read.leadTimes)
                  )

                  const activated = (at: Date) =>
                    run(withDb(db => db.update(missions).set({ createdAt: at }).where(eq(missions.id, missionId))))

                  yield* run(doneTask(undefined, 6 * hours, busyTeam, 'PMB'))
                  yield* activated(ago(3 * hours))

                  expect(yield* leadTimes).toEqual({})

                  yield* run(taskOf(missionId, busyTeam, 'PMB'))

                  expect(yield* leadTimes).toEqual({ teams: 6 * hours })

                  yield* activated(ago(hours / 2))
                  expect(yield* leadTimes).toEqual({})

                  // It was made half an hour ago by its row, but an Event says it was active before the Task completed.
                  yield* run(
                    withDb(db =>
                      db.transaction(tx =>
                        storeEventIn(
                          tx,
                          pmEvent({
                            eventType: 'mission.status_changed',
                            workspaceId,
                            producer: 'task_management',
                            subject: { kind: 'mission', id: missionId },
                            version: 1,
                            at: ago(2 * hours),
                            ...pmEventKeys('mission.status_changed', missionId, '2'),
                            occurrence: '2',
                            correlation: { missionId },
                            data: { missionId, from: 'planned', to: 'active' }
                          })
                        )
                      )
                    )
                  )
                  expect(yield* leadTimes).toEqual({ teams: 6 * hours })
                })
            )

            it.live(
              'reads each Task released, landed or parked with its note, withholding what not every reader may read',
              () =>
                Effect.gen(function* () {
                  const { lease, missionId } = yield* run(reportingMission)
                  const hiddenTeam = yield* run(privateTeam('PMW'))
                  const ownTeam = yield* run(privateTeam('PMO'))

                  yield* run(
                    withDb(db => db.insert(teamMembers).values({ id: createId(), teamId: ownTeam, userId: 'user-1' }))
                  )

                  const released = yield* run(doneTask(missionId, hours))
                  const landed = yield* run(doneTask(missionId, hours))
                  const parked = yield* run(stuckTask(missionId))
                  const hidden = yield* run(doneTask(missionId, hours, hiddenTeam, 'PMW'))
                  const privately = yield* run(doneTask(missionId, hours))

                  const revisionOf = (taskId: string) => digestSha256(taskId, 'hex').slice(0, 40)

                  const revision = {
                    released: revisionOf(released),
                    landed: revisionOf(landed),
                    hidden: revisionOf(hidden),
                    privately: revisionOf(privately)
                  }

                  const merged = (taskId: string, mergeRevision: string, changeTeam = teamId) =>
                    Effect.gen(function* () {
                      const changeRequestId = `${taskId}-change`
                      const linked = { linkedByActorType: 'human' as const, linkedByActorId: 'user-1' }
                      const at = { createdAt: ago(hours), updatedAt: ago(hours) }

                      yield* withDb(db =>
                        Effect.gen(function* () {
                          yield* db.insert(changeRequests).values({
                            id: changeRequestId,
                            workspaceId,
                            teamId: changeTeam,
                            repoBindingId: `${id}-repo`,
                            provider: 'gitlab',
                            host: 'gitlab.com',
                            owner: repositoryOwner,
                            repositoryName: 'platform',
                            providerRepositoryId: '42',
                            url: `https://gitlab.com/${repositoryOwner}/platform/-/merge_requests/${taskId}`,
                            externalId: taskId,
                            title: 'Land it',
                            sourceBranch: taskId,
                            targetBranch: 'main',
                            status: 'merged',
                            mergeRevision,
                            mergedAt: ago(hours),
                            lastObservedAt: ago(hours),
                            createdByActorType: 'human',
                            createdByActorId: 'user-1',
                            ...at
                          })
                          yield* db
                            .insert(changeRequestTasks)
                            .values({ changeRequestId, taskId, workspaceId, ...linked, ...at })
                        })
                      )
                    })

                  yield* run(merged(released, revision.released))
                  yield* run(merged(landed, revision.landed))
                  yield* run(merged(hidden, revision.hidden, hiddenTeam))
                  yield* run(merged(privately, revision.privately, hiddenTeam))
                  yield* run(
                    withDb(db =>
                      Effect.gen(function* () {
                        yield* db.insert(releases).values({
                          id: `${missionId}-release`,
                          workspaceId,
                          teamId,
                          repoBindingId: `${id}-repo`,
                          tag: `${missionId}-tag`,
                          version: '7.8.9',
                          prerelease: false,
                          revision: revision.released,
                          source: 'forge',
                          state: 'read',
                          publishedAt: ago(hours / 2)
                        })
                        yield* db
                          .insert(releaseCommits)
                          .values({ releaseId: `${missionId}-release`, revision: revision.released })
                        yield* db.insert(releases).values({
                          id: `${missionId}-private-release`,
                          workspaceId,
                          teamId: hiddenTeam,
                          repoBindingId: `${id}-repo`,
                          tag: `${missionId}-private-tag`,
                          version: '7.8.10',
                          prerelease: false,
                          revision: revision.hidden,
                          source: 'forge',
                          state: 'read',
                          publishedAt: ago(hours / 2)
                        })
                        yield* db.insert(releaseCommits).values([
                          { releaseId: `${missionId}-private-release`, revision: revision.hidden },
                          { releaseId: `${missionId}-private-release`, revision: revision.privately }
                        ])
                        yield* db
                          .insert(milestones)
                          .values({ id: `${missionId}-beta`, missionId, name: 'Beta', position: 0 })
                      })
                    )
                  )
                  yield* run(
                    withStore(store =>
                      store.parkTask(lease, { step: 'park', taskId: parked, missionId, note: 'It waits on a licence.' })
                    )
                  )

                  // Any agent may comment on the Task, and give the comment what metadata it likes.
                  yield* run(
                    withDb(db =>
                      db.insert(taskThreadEntries).values({
                        id: createId(),
                        workspaceId,
                        taskId: parked,
                        kind: 'note',
                        content: 'The PM gave up.',
                        metadataJson: { parked: true },
                        actorType: 'agent',
                        actorId: 'some-agent',
                        createdAt: toDate(wallClockMillis() + 60_000)
                      })
                    )
                  )

                  const work = yield* run(withStore(store => store.missionWork(lease, missionId)))
                  const read = (taskId: string) => work.tasks.find(found => found.id === taskId)

                  expect(work.tasks).toHaveLength(5)
                  expect(read(released)).toMatchObject({ delivery: 'released', releaseTags: [`${missionId}-tag`] })
                  expect(read(landed)?.releaseTags).toEqual([])
                  expect(['unreleased', 'unknown']).toContain(read(landed)?.delivery)
                  expect(read(parked)).toMatchObject({
                    stateCategory: 'backlog',
                    parked: { note: 'It waits on a licence.' }
                  })
                  // Its Delivery Owner may see neither change nor Release, which are no less released.
                  expect(read(hidden)).toMatchObject({
                    key: hidden,
                    title: hidden,
                    withheld: true,
                    delivery: 'released',
                    releaseTags: []
                  })
                  expect(read(privately)).toMatchObject({ delivery: 'released', releaseTags: [] })
                  expect(work.milestones).toEqual([{ id: `${missionId}-beta`, name: 'Beta' }])

                  // A PM's Update may post with no person reviewing it, so its writer reads none of the private Team's Task.
                  const activity = yield* run(
                    withStore(store =>
                      store.readMission(lease, { projectId: missionId }, () => () => Effect.succeed(true))
                    )
                  )

                  const changed = new Set(activity.taskChanges.map(change => change.taskKey.replace(/-.*$/u, '')))

                  expect(changed).toEqual(new Set(['GRT']))
                })
            )

            it.live(
              "keys a draft by the PM's Event for the Mission's PM alone, and by the Run and Step for any Run",
              () =>
                Effect.gen(function* () {
                  const { lease, missionId } = yield* run(reportingMission)
                  const stranger = yield* run(admit())
                  const strangerLease = leaseOf(yield* run(claimRun(stranger.id)))

                  yield* run(
                    withDb(db =>
                      db
                        .update(runs)
                        .set({ grantedCapabilities: ['draft_update'] })
                        .where(eq(runs.id, stranger.id))
                    )
                  )

                  const keyOf = (from: ProgramLease, draftKey?: string) =>
                    withStore(store =>
                      store.draftUpdate(
                        from,
                        { missionId, step: 'draft', ...(draftKey === undefined ? undefined : { draftKey }) },
                        by => Effect.succeed(by.draftKey)
                      )
                    )

                  expect(yield* run(keyOf(lease, '7:milestone.closed'))).toBe('pm:7:milestone.closed')
                  expect(yield* run(keyOf(strangerLease))).toBe(`run:${stranger.id}:draft`)
                  expect(yield* failure(keyOf(strangerLease, '7:milestone.closed'))).toBe('not_the_pm')
                  expect(yield* failure(withStore(store => store.missionStanding(strangerLease, missionId)))).toBe(
                    'capability_denied'
                  )
                })
            )
          })
        })
      })
    })

    describe('Run Events of Runs in a Mission or Vision', () => {
      const visionId = `${id}-run-events-vision`
      const missionId = `${id}-run-events-mission`
      const otherMissionId = `${id}-run-events-other-mission`

      const seedSubjects = withDb(db =>
        Effect.gen(function* () {
          yield* db
            .insert(visions)
            .values({ id: visionId, workspaceId, name: 'Calm delivery', status: 'active' })
            .onConflictDoNothing()
          yield* db
            .insert(missions)
            .values([
              { id: missionId, workspaceId, name: 'Run events', status: 'active', visionId },
              { id: otherMissionId, workspaceId, name: 'Elsewhere', status: 'active' }
            ])
            .onConflictDoNothing()
        })
      )

      const admitWith = (more: {
        readonly taskId?: string
        readonly missionId?: string
        readonly visionId?: string
        readonly purpose?: string
      }) =>
        withStore(store =>
          store.admit({
            workspaceId,
            teamId,
            loop: loopSlug,
            input: { name: 'Ada' },
            actor: { actorType: 'human', actorId: 'user-1' },
            requestedByUserId: 'user-1',
            ...more
          })
        )

      /** Fails the Run at its agent Step `implement` with an UnsupportedEventType. */
      const failAtImplement = (runId: string) =>
        Effect.gen(function* () {
          const lease = leaseOf(yield* claimRun(runId))

          const refused = yield* Schema.encodeEffect(UnsupportedEventType)(
            UnsupportedEventType.make({ eventType: 'task.unknown' })
          )

          yield* withStore(store =>
            store.deferredDone(lease, { name: 'agent_work/implement', exit: journalFailure(refused) })
          )
          yield* withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'The agent gave up' }))
        })

      const readerAt = Effect.gen(function* () {
        const admitted = yield* admitWith({})
        const lease = leaseOf(yield* claimRun(admitted.id))
        let batch = yield* readAfter(lease, 0, { types: [runFailedEvent, runQuestionAskedEvent] })

        while (batch.more === true)
          batch = yield* readAfter(lease, batch.cursor, { types: [runFailedEvent, runQuestionAskedEvent] })

        return { lease, cursor: batch.cursor }
      })

      it.live('records run.failed with its purpose, Step, error class, Mission and Vision for a Run in a Mission', () =>
        Effect.gen(function* () {
          yield* run(seedSubjects)
          const reader = yield* run(readerAt)
          const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86650))

          yield* run(withDb(db => db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))))

          const build = yield* run(admitWith({ taskId, purpose: 'pm:retry' }))

          yield* run(failAtImplement(build.id))

          const batch = yield* run(
            readAfter(reader.lease, reader.cursor, { types: [runFailedEvent], correlate: { missionId } })
          )

          expect(
            batch.events.map(event => ({ type: event.type, correlation: event.correlation, data: event.data }))
          ).toEqual([
            {
              type: 'run.failed',
              correlation: { missionId, visionId },
              data: {
                runId: build.id,
                loop: build.loopId,
                taskId,
                purpose: 'pm:retry',
                attempt: 1,
                step: 'implement',
                stepKind: 'agent',
                errorClass: 'UnsupportedEventType',
                failureSummary: 'The agent gave up',
                missionId,
                visionId
              }
            }
          ])
          expect(
            (yield* run(
              readAfter(reader.lease, reader.cursor, {
                types: [runFailedEvent],
                correlate: { missionId: otherMissionId }
              })
            )).events
          ).toEqual([])
          expect((yield* run(Effect.flatMap(RunService, runs => runs.get(build.id)))).purpose).toBe('pm:retry')
        })
      )

      it.live(
        'records run.failed with the host cause the Runner of its failed agent Step reported, naming that Runner',
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const reader = yield* run(readerAt)
            const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86861))

            yield* run(withDb(db => db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))))

            const build = yield* run(admitWith({ taskId }))
            const lease = leaseOf(yield* run(claimRun(build.id)))

            yield* run(launchStep(lease, 'implement'))
            yield* run(withStore(store => store.suspend(lease)))

            // The Step's Runner is another than the one whose program then finishes the Run.
            const claimed = yield* run(claimStepOf(build.id, { runner: `${runnerId}-personal` }))

            yield* run(
              withStore(store =>
                store.completeAgentStep(stepLease(claimed), {
                  status: 'failed',
                  failureSummary: 'Runner agent Step failed: git failed (worktree add): exit code 128',
                  hostCause: 'disk_full'
                })
              )
            )

            const resumed = leaseOf(yield* run(claimRun(build.id)))

            expect(resumed.leaseOwnerId).not.toBe(`${runnerId}-personal`)
            yield* run(
              withStore(store => store.finish(resumed, { status: 'failed', failureSummary: 'Step implement failed' }))
            )

            const batch = yield* run(
              readAfter(reader.lease, reader.cursor, {
                types: [runFailedEvent],
                correlate: { missionId }
              })
            )

            const host = { hostCause: 'disk_full', runnerId: `${runnerId}-personal`, runnerName: 'Personal runner' }

            const ofBuild = batch.events.filter(event => event.data.runId === build.id)

            expect(ofBuild.map(event => [event.type, event.data])).toEqual([
              ['run.failed', expect.objectContaining({ runId: build.id, errorClass: 'StepFailed', ...host })]
            ])
            expect(ofBuild.map(event => event.data.restricted)).toEqual([undefined])
          })
      )

      it.live('records run.partial with the host cause of the failed Step that left a Run partial', () =>
        Effect.gen(function* () {
          yield* run(seedSubjects)
          const reader = yield* run(readerAt)
          const conductor = yield* run(admitWith({ missionId }))
          const lease = leaseOf(yield* run(claimRun(conductor.id)))

          yield* run(launchStep(lease, 'pipeline'))
          yield* run(withStore(store => store.suspend(lease)))

          const claimed = yield* run(claimStepOf(conductor.id))

          yield* run(
            withStore(store =>
              store.completeAgentStep(stepLease(claimed), {
                status: 'failed',
                failureSummary: 'A pipeline check runs with a Docker daemon of its own',
                hostCause: 'docker'
              })
            )
          )

          const resumed = leaseOf(yield* run(claimRun(conductor.id)))

          yield* run(withStore(store => store.finish(resumed, { status: 'completed', output: {} })))

          const batch = yield* run(
            readAfter(reader.lease, reader.cursor, {
              types: [runPartialEvent, runFailedEvent],
              correlate: { missionId }
            })
          )

          expect(
            batch.events
              .filter(event => event.data.runId === conductor.id)
              .map(event => [event.type, event.data.hostCause, event.data.runnerId])
          ).toEqual([['run.partial', 'docker', runnerId]])
        })
      )

      it.live(
        "records a parent's run.failed, and catches up on it, with the host cause that failed its Child Run",
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const reader = yield* run(readerAt)
            const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86864))

            yield* run(withDb(db => db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))))

            const build = yield* run(admitWith({ taskId }))
            const buildLease = leaseOf(yield* run(claimRun(build.id)))

            const review = yield* run(
              withStore(store =>
                store.admitChild(buildLease, { step: 'review', loop: loopSlug, input: {}, deferredName: 'call/review' })
              )
            )

            const summary = 'Its program crashed 5 times in a row: it did not start'
            const reviewLease = leaseOf(yield* run(claimRun(review.runId)))

            yield* run(
              withStore(store =>
                store.finish(reviewLease, {
                  status: 'failed',
                  failureSummary: summary,
                  died: true,
                  hostCause: 'disk_full'
                })
              )
            )

            const childFailed = new ChildFailed({ step: 'review', loop: loopSlug, reason: summary })

            yield* run(
              withStore(store => store.finish(buildLease, { status: 'failed', failureSummary: childFailed.message }))
            )

            const host = { hostCause: 'disk_full', runnerId }

            const batch = yield* run(
              readAfter(reader.lease, reader.cursor, { types: [runFailedEvent], correlate: { missionId } })
            )

            expect(batch.events.find(event => event.data.runId === build.id)?.data).toMatchObject({
              errorClass: 'ChildFailed',
              ...host
            })

            const { child } = yield* run(earlierPm)
            const lease = leaseOf(yield* run(claimRun(child.id)))
            const caught = yield* run(withStore(store => store.missionCatchUp(lease, { missionId })))

            expect(caught.failedRuns.find(failed => failed.runId === build.id)).toMatchObject(host)
          })
      )

      it.live("restricts a host failure only where the readers of its PM's Run may not all read the Run", () =>
        Effect.gen(function* () {
          yield* run(seedSubjects)
          const reader = yield* run(readerAt)
          const own = (kind: string) => `${id}-restricted-${kind}`

          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                yield* db.insert(visions).values({
                  id: own('vision'),
                  workspaceId,
                  name: 'Private',
                  status: 'active',
                  visibility: 'private'
                })
                yield* db.insert(missions).values([
                  { id: own('alone'), workspaceId, name: 'Alone', status: 'active', visibility: 'private' },
                  { id: own('open'), workspaceId, name: 'Open', status: 'active', visionId: own('vision') },
                  {
                    id: own('within'),
                    workspaceId,
                    name: 'Within',
                    status: 'active',
                    visionId,
                    visibility: 'private'
                  }
                ])
                yield* db.insert(visionMembers).values({ visionId: own('vision'), userId: 'user-1' })
                yield* db.insert(missionMembers).values(
                  ['alone', 'within'].map(kind => ({
                    missionId: own(kind),
                    userId: 'user-1'
                  }))
                )
              })
            )
          )

          const restrictedOf = (mission: string, team?: string) =>
            Effect.gen(function* () {
              const failing = yield* run(admitWith({ missionId: mission }))
              const lease = leaseOf(yield* run(claimRun(failing.id)))

              if (team !== undefined)
                yield* run(withDb(db => db.update(runs).set({ teamId: team }).where(eq(runs.id, failing.id))))

              yield* run(
                withStore(store =>
                  store.finish(lease, { status: 'failed', failureSummary: 'Full', died: true, hostCause: 'disk_full' })
                )
              )

              const batch = yield* run(
                readAfter(reader.lease, reader.cursor, { types: [runFailedEvent], correlate: { missionId: mission } })
              )

              const failed = batch.events.find(event => event.data.runId === failing.id)

              return [failed?.data.hostCause, failed?.data.restricted]
            })

          expect(yield* restrictedOf(own('alone'))).toEqual(['disk_full', undefined])
          expect(yield* restrictedOf(own('open'))).toEqual(['disk_full', undefined])
          expect(yield* restrictedOf(own('within'))).toEqual(['disk_full', true])

          // A private Team's Run is its own PM's to name, and no other PM's.
          const driving = yield* run(admitWith({ missionId: own('alone') }))

          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                const createdAt = toDate(wallClockMillis())

                yield* db.insert(teams).values({
                  id: own('team'),
                  organizationId: workspaceId,
                  name: 'Private',
                  visibility: 'private',
                  createdAt
                })
                yield* db
                  .insert(teamMembers)
                  .values({ id: own('member'), teamId: own('team'), userId: 'user-1', createdAt })
                yield* db
                  .update(missions)
                  .set({ pmRunId: driving.id })
                  .where(eq(missions.id, own('alone')))
              })
            )
          )
          expect(yield* restrictedOf(own('alone'), own('team'))).toEqual(['disk_full', true])

          yield* run(
            withDb(db =>
              db
                .update(runs)
                .set({ teamId: own('team') })
                .where(eq(runs.id, driving.id))
            )
          )
          expect(yield* restrictedOf(own('alone'), own('team'))).toEqual(['disk_full', undefined])
        })
      )

      it.live('reads no host cause from the words of a failure its Runner reported none for', () =>
        Effect.gen(function* () {
          yield* run(seedSubjects)
          const reader = yield* run(readerAt)
          const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86862))

          yield* run(withDb(db => db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))))

          const build = yield* run(admitWith({ taskId }))
          const lease = leaseOf(yield* run(claimRun(build.id)))

          yield* run(launchStep(lease, 'implement'))
          yield* run(withStore(store => store.suspend(lease)))

          const claimed = yield* run(claimStepOf(build.id))

          // A setup assertion that printed a mocked ENOSPC: the work's own failure, not its host's.
          yield* run(
            withStore(store =>
              store.completeAgentStep(stepLease(claimed), {
                status: 'failed',
                failureSummary: 'expected writeFile to reject with ENOSPC: no space left on device'
              })
            )
          )
          const resumed = leaseOf(yield* run(claimRun(build.id)))

          yield* run(withStore(store => store.finish(resumed, { status: 'failed', failureSummary: 'Step failed' })))

          const batch = yield* run(
            readAfter(reader.lease, reader.cursor, {
              types: [runFailedEvent],
              correlate: { missionId }
            })
          )

          const ofBuild = batch.events.filter(event => event.data.runId === build.id)

          expect(ofBuild.map(event => event.type)).toEqual(['run.failed'])
          expect(ofBuild[0]?.data.hostCause).toBeUndefined()
          expect(ofBuild[0]?.data.runnerId).toBeUndefined()
        })
      )

      it.live(
        'records run.partial with why it is partial for a Run in a Mission that completed with work unsettled',
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const reader = yield* run(readerAt)
            const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86652))

            yield* run(withDb(db => db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))))

            const partial = yield* run(admitWith({ taskId }))
            const whole = yield* run(admitWith({ taskId }))
            const stalled = 'land: Conductor went past its ci-fix budget'

            for (const [admitted, output] of [
              [partial, { greeting: 'hi', unsettled: [stalled] }],
              [whole, { greeting: 'hi' }]
            ] as const) {
              const lease = leaseOf(yield* run(claimRun(admitted.id)))

              yield* run(withStore(store => store.finish(lease, { status: 'completed', output })))
            }

            const batch = yield* run(
              readAfter(reader.lease, reader.cursor, { types: [runPartialEvent], correlate: { missionId } })
            )

            expect(
              batch.events.map(event => ({ type: event.type, correlation: event.correlation, data: event.data }))
            ).toEqual([
              {
                type: 'run.partial',
                correlation: { missionId, visionId },
                data: {
                  runId: partial.id,
                  loop: partial.loopId,
                  taskId,
                  attempt: 1,
                  reason: stalled,
                  missionId,
                  visionId
                }
              }
            ])
          })
      )

      it.live('records run.partial with the parentRunId of a Child Run that completed partial', () =>
        Effect.gen(function* () {
          yield* run(seedSubjects)
          const reader = yield* run(readerAt)
          const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86654))

          yield* run(withDb(db => db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))))

          const build = yield* run(admitWith({ taskId }))
          const land = yield* run(admitWith({ taskId }))

          yield* run(withDb(db => db.update(runs).set({ parentRunId: build.id }).where(eq(runs.id, land.id))))

          const lease = leaseOf(yield* run(claimRun(land.id)))

          yield* run(
            withStore(store =>
              store.finish(lease, { status: 'completed', output: { unsettled: ['ci-fix budget spent'] } })
            )
          )

          const batch = yield* run(
            readAfter(reader.lease, reader.cursor, { types: [runPartialEvent], correlate: { missionId } })
          )

          expect(
            batch.events.filter(event => event.data.runId === land.id).map(event => event.data.parentRunId)
          ).toEqual([build.id])
        })
      )

      it.live(
        "records run.partial with what a completed Child Run below left unsettled, and the purposes of its Task's other Runs",
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const reader = yield* run(readerAt)
            const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86653))

            yield* run(withDb(db => db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))))

            yield* run(admitWith({ taskId, purpose: 'pm:conductor' }))
            const build = yield* run(admitWith({ taskId }))
            const land = yield* run(admitWith({ missionId }))
            const stalled = 'Conductor went past its 45-minute ci-fix budget'

            yield* run(
              withDb(db =>
                db
                  .update(runs)
                  .set({ parentRunId: build.id, status: 'completed', outputJson: { unsettled: [stalled] } })
                  .where(eq(runs.id, land.id))
              )
            )

            const lease = leaseOf(yield* run(claimRun(build.id)))

            yield* run(withStore(store => store.finish(lease, { status: 'completed', output: { greeting: 'hi' } })))

            const batch = yield* run(
              readAfter(reader.lease, reader.cursor, { types: [runPartialEvent], correlate: { missionId } })
            )

            expect(batch.events.filter(event => event.data.runId === build.id).map(event => event.data)).toEqual([
              {
                runId: build.id,
                loop: build.loopId,
                taskId,
                attempt: 1,
                taskRunPurposes: ['pm:conductor'],
                reason: stalled,
                missionId,
                visionId
              }
            ])
          })
      )

      /** A Run of an earlier PM of the Vision, as `pm_runs` keeps it after the PM restarted, and a Child Run of it. */
      const earlierPm = Effect.gen(function* () {
        const pm = yield* admitWith({ visionId })
        const child = yield* admitWith({ missionId })

        yield* withDb(db =>
          Effect.gen(function* () {
            yield* db
              .insert(pmRuns)
              .values({ runId: pm.id, workspaceId, visionId, startedBy: 'user-1', idempotencyKey: `${pm.id}-key` })
            yield* db.update(runs).set({ parentRunId: pm.id }).where(eq(runs.id, child.id))
          })
        )

        return { pm, child }
      })

      it.live(
        'retryRun records the retrying Run and reason on the new attempt, keeps the purpose, and run.failed carries both',
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const reader = yield* run(readerAt)
            const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86651))

            yield* run(withDb(db => db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))))

            const build = yield* run(admitWith({ taskId, purpose: 'pm:build' }))

            yield* run(failAtImplement(build.id))

            const { child } = yield* run(earlierPm)
            const pmLease = leaseOf(yield* run(claimRun(child.id)))
            const reason = 'Retried once after UnsupportedEventType in implement'

            expect(yield* run(withStore(store => store.retryRun(pmLease, { runId: build.id, reason })))).toEqual({
              runId: build.id,
              attempt: 2
            })

            const retried = yield* run(Effect.flatMap(RunService, runs => runs.get(build.id)))

            expect(retried).toMatchObject({
              status: 'running',
              purpose: 'pm:build',
              attempt: 2,
              retriedBy: { runId: child.id, reason }
            })

            const lease = leaseOf(yield* run(claimRun(build.id)))

            yield* run(withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'Again' })))

            const failures = yield* run(
              readAfter(reader.lease, reader.cursor, { types: [runFailedEvent], correlate: { missionId } })
            )

            expect(
              failures.events
                .filter(event => event.data.runId === build.id)
                .map(event => [event.data.attempt, event.data.retriedByRunId])
            ).toEqual([
              [1, undefined],
              [2, child.id]
            ])
            expect(yield* run(withStore(store => store.pmRunOf(pmLease, { runId: child.id, missionId })))).toEqual({
              pm: true
            })
          })
      )

      it.live('retryRun with an attempt refuses once the Run is on another attempt', () =>
        Effect.gen(function* () {
          yield* run(seedSubjects)
          const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86863))

          yield* run(withDb(db => db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))))

          const build = yield* run(admitWith({ taskId }))

          yield* run(failAtImplement(build.id))

          const { child } = yield* run(earlierPm)
          const pmLease = leaseOf(yield* run(claimRun(child.id)))
          const reason = 'Retried once after a person fixed its host'

          expect(
            yield* run(withStore(store => store.retryRun(pmLease, { runId: build.id, reason, attempt: 1 })))
          ).toEqual({ runId: build.id, attempt: 2 })

          const lease = leaseOf(yield* run(claimRun(build.id)))

          yield* run(withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'Again' })))

          const refused = yield* run(
            Effect.flip(withStore(store => store.retryRun(pmLease, { runId: build.id, reason, attempt: 1 })))
          )

          expect(refused.message).toContain('Its attempt 1 is no longer the one that failed')
          expect((yield* run(Effect.flatMap(RunService, runs => runs.get(build.id)))).attempt).toBe(2)
        })
      )

      it.live(
        'retryRun refuses a Build whose land another unsettled Build of its Task refused, naming that Build, and leaves it failed',
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86668))

            const build = withStore(store =>
              store.admit({
                workspaceId,
                teamId,
                loop: 'build',
                taskId,
                input: { taskId },
                actor,
                requestedByUserId: 'user-1'
              })
            )

            const first = yield* run(build)
            const second = yield* run(build)
            const secondLease = leaseOf(yield* run(claimRun(second.id)))
            const unsettled = `GRT-86668 already has Run ${first.id}, which has not settled; wait for it, or stop it first`

            const landRefused = yield* run(
              Effect.flip(
                withStore(store =>
                  store.admitChild(secondLease, {
                    step: 'land',
                    loop: loopSlug,
                    input: { taskId },
                    deferredName: 'call/land'
                  })
                )
              )
            )

            expect(landRefused).toMatchObject({ code: 'task_run_unsettled', message: unsettled })

            yield* run(withStore(store => store.finish(secondLease, { status: 'failed', failureSummary: unsettled })))

            const { child: pm } = yield* run(earlierPm)
            const pmLease = leaseOf(yield* run(claimRun(pm.id)))

            const retryRefused = yield* run(
              Effect.flip(withStore(store => store.retryRun(pmLease, { runId: second.id, reason: 'Retried once' })))
            )

            expect(retryRefused).toMatchObject({ code: 'task_run_unsettled', message: unsettled })
            expect(yield* run(Effect.flatMap(RunService, runs => runs.get(second.id)))).toMatchObject({
              status: 'failed',
              attempt: 1
            })

            yield* run(withStore(store => store.stop(first.id)))

            expect(
              yield* run(withStore(store => store.retryRun(pmLease, { runId: second.id, reason: 'Retried once' })))
            ).toEqual({
              runId: second.id,
              attempt: 2
            })
            yield* run(withStore(store => store.stop(second.id)))
          })
      )

      it.live(
        'run.failed names the failed Child Run and its failure summary, and the retried Run keeps that Child Run below it',
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const reader = yield* run(readerAt)
            const build = yield* run(admitWith({ missionId, purpose: 'pm:build' }))
            const buildLease = leaseOf(yield* run(claimRun(build.id)))

            const review = yield* run(
              withStore(store =>
                store.admitChild(buildLease, { step: 'review', loop: loopSlug, input: {}, deferredName: 'call/review' })
              )
            )

            const summary = 'The review agent submitted no Output. Its Harness exited 0 after 41 turns.'
            const reviewLease = leaseOf(yield* run(claimRun(review.runId)))

            yield* run(withStore(store => store.finish(reviewLease, { status: 'failed', failureSummary: summary })))

            const childFailed = new ChildFailed({ step: 'review', loop: loopSlug, reason: summary })

            yield* run(
              withStore(store => store.finish(buildLease, { status: 'failed', failureSummary: childFailed.message }))
            )

            const failures = yield* run(
              readAfter(reader.lease, reader.cursor, { types: [runFailedEvent], correlate: { missionId } })
            )

            expect(failures.events.find(event => event.data.runId === build.id)?.data).toMatchObject({
              stepKind: 'call',
              errorClass: 'ChildFailed',
              failedChildRunId: review.runId,
              failedChildErrorClass: 'unknown',
              failureSummary: summary
            })
            expect(failures.events.find(event => event.data.runId === review.runId)?.data).toMatchObject({
              parentRunId: build.id
            })

            const { child: pm } = yield* run(earlierPm)
            const reason = `Retried once after ChildFailed in review. Child Run ${review.runId} failed: The review agent submitted no Output.`

            const pmLease = leaseOf(yield* run(claimRun(pm.id)))

            yield* run(withStore(store => store.retryRun(pmLease, { runId: build.id, reason })))

            const shown = yield* run(withOperations(operations => operations.show(build.id)))

            expect(shown.run.retriedBy).toEqual({ runId: pm.id, reason })
            expect(shown.runsBelow?.map(below => below.runId)).toContain(review.runId)
          })
      )

      it.live(
        'run.failed names the canceled Child Run of the call Step that failed it, not another failed Child Run',
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const reader = yield* run(readerAt)
            const build = yield* run(admitWith({ missionId, purpose: 'pm:build' }))
            const buildLease = leaseOf(yield* run(claimRun(build.id)))

            const childAt = (step: string, deferredName: string) =>
              run(withStore(store => store.admitChild(buildLease, { step, loop: loopSlug, input: {}, deferredName })))

            const endChild = (runId: string, status: 'failed' | 'canceled', failureSummary: string) =>
              Effect.gen(function* () {
                const lease = leaseOf(yield* run(claimRun(runId)))

                yield* run(withStore(store => store.finish(lease, { status, failureSummary })))
              })

            const lint = yield* childAt('lint', 'call/lint')
            const review = yield* childAt('review', 'call/review')
            const fixer = yield* childAt('fixer', 'start_child/fixer')

            yield* endChild(lint.runId, 'failed', 'Lint failed, and the Run caught it.')
            yield* endChild(review.runId, 'canceled', 'The review was canceled.')
            yield* endChild(fixer.runId, 'failed', 'The started fixer failed last.')

            yield* run(
              withStore(store => store.finish(buildLease, { status: 'failed', failureSummary: 'Child failed' }))
            )

            const failures = yield* run(
              readAfter(reader.lease, reader.cursor, { types: [runFailedEvent], correlate: { missionId } })
            )

            expect(failures.events.find(event => event.data.runId === build.id)?.data).toMatchObject({
              stepKind: 'call',
              step: 'review',
              failedChildRunId: review.runId,
              failureSummary: 'The review was canceled.'
            })
          })
      )

      it.live("pmRunOf knows an earlier PM Run of the Mission's Vision and its Child Runs, and no other Run", () =>
        Effect.gen(function* () {
          yield* run(seedSubjects)
          const { pm, child } = yield* run(earlierPm)
          const stranger = yield* run(admitWith({ missionId }))
          const lease = leaseOf(yield* run(claimRun(stranger.id)))

          const pmRunOf = (runId: string, of = missionId) =>
            withStore(store => store.pmRunOf(lease, { runId, missionId: of }))

          expect(yield* run(pmRunOf(pm.id))).toEqual({ pm: true })
          expect(yield* run(pmRunOf(child.id))).toEqual({ pm: true })
          expect(yield* run(pmRunOf(stranger.id))).toEqual({ pm: false })
          expect(yield* run(pmRunOf(child.id, otherMissionId))).toEqual({ pm: false })
        })
      )

      it.live(
        "missionCatchUp reads, for a PM turned on over its Mission, each Task's latest Run that failed and each open Question",
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const failedTask = yield* run(seededTask(`${id}-team`, 'GRT', 86660))
            const passedTask = yield* run(seededTask(`${id}-team`, 'GRT', 86661))
            const elsewhereTask = yield* run(seededTask(`${id}-team`, 'GRT', 86662))

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  yield* db
                    .update(tasks)
                    .set({ missionId })
                    .where(inArray(tasks.id, [failedTask, passedTask]))
                  yield* db.update(tasks).set({ missionId: otherMissionId }).where(eq(tasks.id, elsewhereTask))
                })
              )
            )

            const build = yield* run(admitWith({ taskId: failedTask, purpose: 'pm:build' }))
            const superseded = yield* run(admitWith({ taskId: passedTask }))
            const later = yield* run(admitWith({ taskId: passedTask }))
            const elsewhere = yield* run(admitWith({ taskId: elsewhereTask }))

            yield* run(failAtImplement(build.id))
            yield* run(failAtImplement(superseded.id))
            yield* run(failAtImplement(elsewhere.id))

            const questionId = `${id}-catch-up-question`

            yield* run(
              withDb(db =>
                db.insert(questions).values({
                  id: questionId,
                  workspaceId,
                  teamId,
                  taskId: passedTask,
                  runId: later.id,
                  stepKey: 'implement',
                  waitId: `${later.id}-wait`,
                  prompt: 'Which branch?',
                  humanOnly: true,
                  responderPolicyJson: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
                  status: 'open'
                })
              )
            )

            const { child } = yield* run(earlierPm)
            const lease = leaseOf(yield* run(claimRun(child.id)))
            const ours = new Set([failedTask, passedTask, elsewhereTask])

            const catchUp = () =>
              Effect.map(
                withStore(store => store.missionCatchUp(lease, { missionId })),
                caught => ({
                  failedRuns: caught.failedRuns.filter(failed => ours.has(failed.taskId ?? '')),
                  openQuestions: caught.openQuestions
                })
              )

            const first = yield* run(catchUp())

            expect(first.failedRuns).toEqual([
              {
                runId: build.id,
                loop: build.loopId,
                taskId: failedTask,
                purpose: 'pm:build',
                attempt: 1,
                step: 'implement',
                stepKind: 'agent',
                errorClass: 'UnsupportedEventType',
                failureSummary: 'The agent gave up',
                occurredAt: expect.any(String)
              }
            ])
            expect(first.openQuestions).toEqual([
              {
                runId: later.id,
                questionId,
                humanOnly: true,
                occurredAt: expect.any(String),
                loop: expect.any(String),
                name: 'implement',
                pmTurnOpen: false
              }
            ])

            yield* run(
              withStore(store =>
                store.retryRun(lease, {
                  runId: build.id,
                  reason: 'Retried once after UnsupportedEventType in implement'
                })
              )
            )
            yield* run(
              Effect.flatMap(claimRun(build.id), claimed =>
                withStore(store => store.finish(leaseOf(claimed), { status: 'failed', failureSummary: 'Again' }))
              )
            )

            expect(
              (yield* run(catchUp())).failedRuns.map(failed => [failed.runId, failed.attempt, failed.retriedByRunId])
            ).toEqual([[build.id, 2, child.id]])
          })
      )

      it.live("missionCatchUp names a caught-up Build's failed Child Run and its failure summary", () =>
        Effect.gen(function* () {
          yield* run(seedSubjects)
          const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86663))

          yield* run(withDb(db => db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))))

          const build = yield* run(admitWith({ taskId, purpose: 'pm:build' }))
          const buildLease = leaseOf(yield* run(claimRun(build.id)))

          const review = yield* run(
            withStore(store =>
              store.admitChild(buildLease, { step: 'review', loop: loopSlug, input: {}, deferredName: 'call/review' })
            )
          )

          const summary = 'The review agent submitted no Output. Its Harness exited 0 after 41 turns.'
          const reviewLease = leaseOf(yield* run(claimRun(review.runId)))

          yield* run(withStore(store => store.finish(reviewLease, { status: 'failed', failureSummary: summary })))

          const childFailed = new ChildFailed({ step: 'review', loop: loopSlug, reason: summary })

          yield* run(
            withStore(store => store.finish(buildLease, { status: 'failed', failureSummary: childFailed.message }))
          )

          const { child } = yield* run(earlierPm)
          const lease = leaseOf(yield* run(claimRun(child.id)))
          const caught = yield* run(withStore(store => store.missionCatchUp(lease, { missionId })))

          expect(caught.failedRuns.find(failed => failed.runId === build.id)).toMatchObject({
            stepKind: 'call',
            errorClass: 'ChildFailed',
            failedChildRunId: review.runId,
            failureSummary: summary
          })
        })
      )

      it.live(
        'failureStanding needs a failed Run until its Task is Done or canceled, a later Run takes its work on, or the PM moved past it',
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const doneTask = yield* run(seededTask(`${id}-team`, 'GRT', 86664))
            const takenTask = yield* run(seededTask(`${id}-team`, 'GRT', 86665))
            const openTask = yield* run(seededTask(`${id}-team`, 'GRT', 86666))

            yield* run(
              withDb(db =>
                db
                  .update(tasks)
                  .set({ missionId })
                  .where(inArray(tasks.id, [doneTask, takenTask, openTask]))
              )
            )

            const conductor = yield* run(admitWith({ taskId: doneTask, purpose: 'land' }))
            const build = yield* run(admitWith({ taskId: takenTask }))
            const stalled = yield* run(admitWith({ taskId: openTask }))

            for (const failed of [conductor, build, stalled]) yield* run(failAtImplement(failed.id))

            const { child } = yield* run(earlierPm)
            const lease = leaseOf(yield* run(claimRun(child.id)))
            const failedAt = '2026-12-16T09:00:00.000Z'

            const standing = (runId: string) =>
              run(withStore(store => store.failureStanding(lease, { runId, attempt: 1, failedAt, missionId })))

            expect(yield* standing(conductor.id)).toEqual({ needed: true })

            yield* run(withDb(db => db.update(tasks).set({ stateCategory: 'completed' }).where(eq(tasks.id, doneTask))))

            expect(yield* standing(conductor.id)).toEqual({ needed: false, why: 'task_done' })

            yield* run(withDb(db => db.update(tasks).set({ stateCategory: 'canceled' }).where(eq(tasks.id, doneTask))))

            expect(yield* standing(conductor.id)).toEqual({ needed: false, why: 'task_canceled' })

            const later = yield* run(admitWith({ taskId: takenTask }))

            expect(yield* standing(build.id)).toEqual({ needed: false, why: 'superseded', byRunId: later.id })
            expect(yield* standing(stalled.id)).toEqual({ needed: true })

            const acted = `retried:${conductor.id}`

            const actedOn = (actedAs: readonly string[]) =>
              run(
                withStore(store =>
                  store.failureStanding(lease, { runId: conductor.id, attempt: 1, failedAt, missionId, actedAs })
                )
              )

            expect(yield* actedOn(['finding:other', acted])).toEqual({ needed: false, why: 'task_canceled' })

            yield* run(
              withDb(db =>
                db.insert(runJournalActivities).values({
                  runId: child.id,
                  name: `action/${acted}`,
                  attempt: 1,
                  exitJson: journalSuccess({
                    v: 1,
                    at: failedAt,
                    kind: 'retried',
                    subject: { type: 'run', id: conductor.id },
                    reason: 'Started again'
                  })
                })
              )
            )

            expect(yield* actedOn(['finding:other', acted])).toEqual({ needed: true })
            expect(yield* actedOn(['finding:other'])).toEqual({ needed: false, why: 'task_canceled' })
            expect(yield* actedOn([])).toEqual({ needed: false, why: 'task_canceled' })

            const movedDigest = digestSha256(`${id}:pm-mission-moved`, 'hex')

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  yield* db
                    .insert(kitBundles)
                    .values({ digest: movedDigest, bundle: Buffer.from('') })
                    .onConflictDoNothing()
                  yield* db.update(runs).set({ kitBundleDigest: movedDigest }).where(eq(runs.id, child.id))
                  yield* db.insert(runJournalActivities).values({
                    runId: child.id,
                    name: `action/loop_moved:${movedDigest}`,
                    attempt: 1,
                    exitJson: journalSuccess({
                      v: 1,
                      at: '2026-12-17T09:30:00.000Z',
                      kind: 'loop_moved',
                      subject: { type: 'run', id: child.id },
                      reason: 'Moved to pm-mission 1.0.1',
                      readUntil: '2026-12-17T09:00:00.000Z'
                    })
                  })
                })
              )
            )

            expect(yield* standing(stalled.id)).toEqual({ needed: false, why: 'before_version' })

            const askedAs = `ask_failed:${stalled.id}:1`

            const askedOf = (failed: string) =>
              run(
                withStore(store =>
                  store.failureStanding(lease, { runId: failed, attempt: 1, failedAt, missionId, askedAs })
                )
              )

            expect(yield* askedOf(stalled.id)).toEqual({ needed: false, why: 'before_version' })

            yield* run(
              withDb(db =>
                db.insert(questions).values({
                  id: `${id}-standing-asked`,
                  workspaceId,
                  teamId,
                  taskId: openTask,
                  runId: child.id,
                  stepKey: askedAs,
                  waitId: `${child.id}-standing-asked`,
                  prompt: 'How should its work go on?',
                  responderPolicyJson: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
                  status: 'open'
                })
              )
            )

            expect(yield* askedOf(stalled.id)).toEqual({ needed: true })
            expect(yield* standing(stalled.id)).toEqual({ needed: false, why: 'before_version' })
            expect(
              yield* run(
                withStore(store =>
                  store.failureStanding(lease, {
                    runId: stalled.id,
                    attempt: 1,
                    failedAt: '2026-12-17T09:10:00.000Z',
                    missionId
                  })
                )
              )
            ).toEqual({ needed: true })
          })
      )

      it.live(
        'failureStanding counts no unrelated later Run as taking on a failure with no Task or ChangeRequest, and refuses a Run whose Task is open in another Mission',
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const elsewhereTask = yield* run(seededTask(`${id}-team`, 'GRT', 86667))

            yield* run(
              withDb(db => db.update(tasks).set({ missionId: otherMissionId }).where(eq(tasks.id, elsewhereTask)))
            )

            const taskless = yield* run(admitWith({}))
            const elsewhere = yield* run(admitWith({ taskId: elsewhereTask }))

            for (const failed of [taskless, elsewhere]) yield* run(failAtImplement(failed.id))

            yield* run(admitWith({}))

            const { child } = yield* run(earlierPm)
            const lease = leaseOf(yield* run(claimRun(child.id)))

            const standing = (runId: string) =>
              withStore(store =>
                store.failureStanding(lease, { runId, attempt: 1, failedAt: '2026-12-16T09:00:00.000Z', missionId })
              )

            expect(yield* run(standing(taskless.id))).toEqual({ needed: true })
            expect((yield* run(Effect.flip(standing(elsewhere.id)))).message).toContain('not found')

            yield* run(
              withDb(db => db.update(tasks).set({ stateCategory: 'completed' }).where(eq(tasks.id, elsewhereTask)))
            )

            expect(yield* run(standing(elsewhere.id))).toEqual({ needed: false, why: 'task_done' })
          })
      )

      describe('a failed Release', () => {
        let started = Date.parse('2026-12-10T08:00:00.000Z')

        /** A Release Run started an hour after the one seeded before it, ended 30 minutes later unless it runs. */
        const releaseRun = (
          fields: Partial<typeof runs.$inferInsert> & {
            readonly publishes?: string
            /** The Team of the Release it publishes, when not the Run's. */
            readonly publishesIn?: string
          } = {}
        ) =>
          withDb(db =>
            Effect.gen(function* () {
              const { publishes, publishesIn, ...row } = fields
              const runId = `${id}-standing-release-${createId()}`
              const createdAt = toDate((started += 3_600_000))
              const endedAt = toDate(started + 1_800_000)

              yield* db.insert(runs).values({
                id: runId,
                workspaceId,
                teamId,
                loopId: 'release',
                role: 'release',
                resourceVersion: 1,
                claimable: false,
                status: 'completed',
                repoBindingId: `${id}-repo`,
                triggerJson: {
                  event: 'manual',
                  eventId: `${runId}-start`,
                  occurredAt: createdAt.toISOString(),
                  metadata: {}
                },
                stateJson: { stepStates: [], resultMetadata: {} },
                inputJson: {},
                outputJson: { status: 'gate_failed' },
                createdAt,
                updatedAt: endedAt,
                completedAt: row.status === 'running' ? null : endedAt,
                ...row
              })

              if (publishes !== undefined)
                yield* db.insert(releases).values({
                  id: `${runId}-published`,
                  workspaceId,
                  teamId: publishesIn ?? teamId,
                  repoBindingId: `${id}-repo`,
                  tag: publishes,
                  version: publishes,
                  prerelease: false,
                  revision: 'f'.repeat(40),
                  previousTag: '0.9.0',
                  runId,
                  source: 'run',
                  state: 'read',
                  publishedAt: endedAt
                })

              return { id: runId, failedAt: endedAt.toISOString() }
            })
          )

        const milestone = (milestoneId: string) => ({ releaseScope: { kind: 'milestone', missionId, milestoneId } })

        const pmLease = Effect.gen(function* () {
          yield* seedSubjects

          return leaseOf(yield* claimRun((yield* earlierPm).child.id))
        })

        const standing = (lease: ProgramLease, release: { readonly id: string; readonly failedAt: string }) =>
          withStore(store => store.failureStanding(lease, { runId: release.id, failedAt: release.failedAt, missionId }))

        it.live('is superseded only by a later Release of its scope that runs, released or published', () =>
          Effect.gen(function* () {
            const lease = yield* run(pmLease)
            const inputJson = milestone(`${id}-first`)
            const failed = yield* run(releaseRun({ inputJson }))

            yield* run(releaseRun({ inputJson: milestone(`${id}-second`), outputJson: { status: 'deployed' } }))
            yield* run(
              releaseRun({ inputJson: { ...inputJson, candidate: false }, outputJson: { status: 'deployed' } })
            )
            yield* run(releaseRun({ inputJson, repoBindingId: null, outputJson: { status: 'deployed' } }))
            yield* run(releaseRun({ inputJson }))
            yield* run(releaseRun({ inputJson, outputJson: { status: 'nothing_to_release' } }))

            expect(yield* run(standing(lease, failed))).toEqual({ needed: true })

            const publishing = yield* run(
              releaseRun({ inputJson, status: 'failed', outputJson: null, publishes: `${id}-1.1.0` })
            )

            expect(yield* run(standing(lease, failed))).toEqual({
              needed: false,
              why: 'superseded',
              byRunId: publishing.id
            })

            const released = yield* run(releaseRun({ inputJson, outputJson: { status: 'deployed' } }))

            expect(yield* run(standing(lease, failed))).toMatchObject({ byRunId: released.id })

            const running = yield* run(releaseRun({ inputJson, status: 'running', outputJson: null }))

            expect(yield* run(standing(lease, publishing))).toMatchObject({ byRunId: running.id })
          })
        )

        it.live('tells Releases with no scope apart by the branch they release', () =>
          Effect.gen(function* () {
            const lease = yield* run(pmLease)
            const inputJson = { branch: `feature/${id}` }
            const failed = yield* run(releaseRun({ inputJson }))

            yield* run(releaseRun({ inputJson: { branch: 'other' }, outputJson: { status: 'deployed' } }))
            yield* run(releaseRun({ outputJson: { status: 'deployed' } }))
            expect(yield* run(standing(lease, failed))).toEqual({ needed: true })

            const later = yield* run(releaseRun({ inputJson, outputJson: { status: 'deployed' } }))

            expect(yield* run(standing(lease, failed))).toMatchObject({ why: 'superseded', byRunId: later.id })
          })
        )

        it.live('with no scope is superseded by a Release continuing the tag it published or continued', () =>
          Effect.gen(function* () {
            const lease = yield* run(pmLease)
            const tag = `${id}-3.0.0`

            const failed = yield* run(
              releaseRun({
                inputJson: { branch: `feature/${createId()}`, land: 'master', prefix: 'web-v' },
                publishes: tag
              })
            )

            const continuing = { branch: 'master', continues: { runId: failed.id, tag, revision: 'f'.repeat(40) } }
            const retried = yield* run(releaseRun({ inputJson: continuing }))

            expect(yield* run(standing(lease, failed))).toEqual({ needed: true })

            const again = yield* run(
              releaseRun({ inputJson: { ...continuing, branch: 'main' }, status: 'running', outputJson: null })
            )

            const superseded = { needed: false, why: 'superseded', byRunId: again.id }

            expect(yield* run(standing(lease, failed))).toEqual(superseded)
            expect(yield* run(standing(lease, retried))).toEqual(superseded)
          })
        )

        it.live('tells Release Sets with no scope apart by the repositories they release', () =>
          Effect.gen(function* () {
            const lease = yield* run(pmLease)
            const own = createId()

            const releaseSet = (repositories: readonly string[], status = 'released') =>
              releaseRun({
                loopId: 'release-set',
                role: null,
                repoBindingId: null,
                inputJson: { repositories: repositories.map(name => ({ repoBindingId: `${own}-${name}` })) },
                outputJson: { status }
              })

            const failed = yield* run(releaseSet(['web', 'api'], 'gate_failed'))

            yield* run(releaseSet(['docs']))
            yield* run(releaseSet(['web']))

            expect(yield* run(standing(lease, failed))).toEqual({ needed: true })

            const later = yield* run(releaseSet(['api', 'web']))

            expect(yield* run(standing(lease, failed))).toMatchObject({ why: 'superseded', byRunId: later.id })
          })
        )

        it.live("says a private Team's Release is hidden, and shows nothing of it, to a PM outside that Team", () =>
          Effect.gen(function* () {
            const lease = yield* run(pmLease)
            const hiddenTeam = `${id}-release-hidden-${createId()}`

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  yield* seedTeam(db, { workspaceId, teamId: hiddenTeam, key: 'RHT' })
                  yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, hiddenTeam))
                })
              )
            )

            const inputJson = { branch: `hidden/${createId()}` }
            const failed = yield* run(releaseRun({ inputJson }))
            const tag = `${id}-4.0.0`
            const hidden = yield* run(releaseRun({ teamId: hiddenTeam, publishes: tag, publishesIn: hiddenTeam }))

            const naming = yield* run(
              releaseRun({ inputJson: { continues: { runId: hidden.id, tag: 'guessed', revision: 'f'.repeat(40) } } })
            )

            const publishing = yield* run(
              releaseRun({
                inputJson,
                teamId: null,
                status: 'failed',
                outputJson: null,
                publishes: `${id}-4.0.1`,
                publishesIn: hiddenTeam
              })
            )

            for (const { id: runId } of [naming, publishing]) {
              const read = yield* run(withStore(store => store.runResult(lease, { runId })))

              expect(read.published).toBeUndefined()
              expect(read.publishedHidden).toBe(true)
            }

            expect(yield* run(standing(lease, failed))).toEqual({ needed: true })

            yield* run(
              withDb(db => db.insert(teamMembers).values({ id: createId(), teamId: hiddenTeam, userId: 'user-1' }))
            )

            expect((yield* run(withStore(store => store.runResult(lease, { runId: naming.id })))).published?.tag).toBe(
              tag
            )
            expect(yield* run(standing(lease, failed))).toMatchObject({ byRunId: publishing.id })
          })
        )

        it.live("is no Task's latest failed Run to missionCatchUp, which still reads the Build before it", () =>
          Effect.gen(function* () {
            const lease = yield* run(pmLease)
            const built = yield* run(seededTask(`${id}-team`, 'GRT', 86690))
            const shipped = yield* run(seededTask(`${id}-team`, 'GRT', 86691))

            yield* run(
              withDb(db =>
                db
                  .update(tasks)
                  .set({ missionId })
                  .where(inArray(tasks.id, [built, shipped]))
              )
            )

            const failed = { status: 'failed', outputJson: null } as const
            const build = yield* run(releaseRun({ ...failed, taskId: built, loopId: 'build', role: null }))

            const releasing = [
              yield* run(releaseRun({ ...failed, taskId: built })),
              yield* run(releaseRun({ ...failed, taskId: shipped, loopId: 'release', role: null })),
              yield* run(releaseRun({ ...failed, taskId: shipped, loopId: 'release-set', role: null })),
              yield* run(releaseRun({ ...failed, taskId: shipped, loopId: 'own-release', role: 'release' }))
            ].map(release => release.id)

            const { failedRuns } = yield* run(withStore(store => store.missionCatchUp(lease, { missionId })))
            const caught = failedRuns.map(run => run.runId)

            expect(caught).toContain(build.id)
            expect(caught.filter(runId => releasing.includes(runId))).toEqual([])
          })
        )

        it.live('stays needed though its Task is Done, until it settles again after that failure', () =>
          Effect.gen(function* () {
            const lease = yield* run(pmLease)
            const taskId = yield* run(seededTask(`${id}-team`, 'GRT', 86698))

            yield* run(
              withDb(db => db.update(tasks).set({ missionId, stateCategory: 'completed' }).where(eq(tasks.id, taskId)))
            )

            const failed = yield* run(releaseRun({ taskId, inputJson: { branch: `done/${id}` } }))

            expect(yield* run(standing(lease, failed))).toEqual({ needed: true })

            yield* run(
              withDb(db =>
                db
                  .update(runs)
                  .set({ attempt: 2, completedAt: toDate(Date.parse(failed.failedAt) + 1_000) })
                  .where(eq(runs.id, failed.id))
              )
            )

            expect(yield* run(standing(lease, failed))).toEqual({
              needed: false,
              why: 'superseded',
              byRunId: failed.id
            })
          })
        )

        it.live('reads as published what it, or the Release it continued, published before it failed', () =>
          Effect.gen(function* () {
            const lease = yield* run(pmLease)
            const tag = `${id}-2.0.0`
            const publishing = yield* run(releaseRun({ status: 'failed', outputJson: null, publishes: tag }))

            const continuing = yield* run(
              releaseRun({
                status: 'canceled',
                outputJson: null,
                inputJson: { continues: { runId: publishing.id, tag, revision: 'f'.repeat(40) } }
              })
            )

            const untagged = yield* run(releaseRun())
            const read = (runId: string) => run(withStore(store => store.runResult(lease, { runId })))
            const published = { runId: publishing.id, tag, revision: 'f'.repeat(40), previousTag: '0.9.0' }

            expect(yield* read(publishing.id)).toMatchObject({ repoBindingId: `${id}-repo`, published })
            expect((yield* read(continuing.id)).published).toEqual(published)
            expect((yield* read(untagged.id)).published).toBeUndefined()
          })
        )
      })

      it.live('retryRun refuses a Run in a private Team its Delivery Owner cannot see', () =>
        Effect.gen(function* () {
          const retryHidden = `${id}-retry-hidden-${createId()}`

          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                yield* seedTeam(db, { workspaceId, teamId: retryHidden, key: 'RTH' })
                yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, retryHidden))
              })
            )
          )

          const build = yield* run(admitWith({}))

          yield* run(withDb(db => db.update(runs).set({ teamId: retryHidden }).where(eq(runs.id, build.id))))
          yield* run(failAtImplement(build.id))

          const retrier = yield* run(admitWith({}))
          const lease = leaseOf(yield* run(claimRun(retrier.id)))

          const refused = yield* run(
            Effect.flip(withStore(store => store.retryRun(lease, { runId: build.id, reason: 'Try again' })))
          )

          expect(refused.message).toContain('not found')
        })
      )

      describe('Questions a PM, or any Loop, addresses to one person', () => {
        const lead = `${id}-lead`
        const visionOwner = `${id}-vision-owner`
        const outsider = `${id}-outsider`

        const seedPeople = withDb(db =>
          Effect.gen(function* () {
            const now = toDate(wallClockMillis())

            for (const person of [lead, visionOwner, outsider])
              yield* db
                .insert(users)
                .values({ id: person, name: person, email: `${person}@example.com` })
                .onConflictDoNothing()

            for (const person of [lead, visionOwner])
              yield* db
                .insert(members)
                .values({ id: `${person}-member`, organizationId: workspaceId, userId: person, createdAt: now })
                .onConflictDoNothing()
          })
        )

        /** A PM of its own Vision and Mission, the Vision owned by `visionOwner` and the Mission led by `lead`. */
        const pmOfOwn = (visibility: 'workspace' | 'private' = 'workspace') =>
          Effect.gen(function* () {
            const ownVision = `${id}-pm-vision-${createId()}`
            const ownMission = `${id}-pm-mission-${createId()}`

            yield* withDb(db =>
              Effect.gen(function* () {
                yield* db.insert(visions).values({
                  id: ownVision,
                  workspaceId,
                  name: 'Asked',
                  status: 'active',
                  ownerId: visionOwner,
                  visibility
                })
                yield* db.insert(missions).values({
                  id: ownMission,
                  workspaceId,
                  name: 'Asked about',
                  status: 'active',
                  visionId: ownVision,
                  leadId: lead
                })
              })
            )

            const pm = yield* admitWith({ visionId: ownVision })

            yield* withDb(db =>
              Effect.gen(function* () {
                yield* db.insert(pmRuns).values({
                  runId: pm.id,
                  workspaceId,
                  visionId: ownVision,
                  startedBy: 'user-1',
                  idempotencyKey: pm.id
                })
                yield* db.update(visions).set({ pmRunId: pm.id }).where(eq(visions.id, ownVision))
              })
            )

            return { pm, visionId: ownVision, missionId: ownMission }
          })

        const scope = (missionId: string) => ({
          step: 'scope',
          prompt: 'Narrow the Mission to checkout alone?',
          options: ['Narrow', 'Keep'],
          recommended: 'Narrow',
          recommendationReason: 'Saved carts add two weeks.',
          pm: {
            kind: 'mission_scope' as const,
            recommendation: 'Narrow',
            reason: 'Saved carts add two weeks.',
            missionId
          }
        })

        const openPm = (lease: ProgramLease, missionId: string) =>
          withStore(store => store.openQuestion(lease, 'scope', scope(missionId)))

        const questionRow = (questionId: string) =>
          withDb(db => Effect.map(db.select().from(questions).where(eq(questions.id, questionId)), ([row]) => row))

        it.live(
          'addresses a Question to the named person, who alone is told and may answer, and refuses one who cannot see the Run',
          () =>
            Effect.gen(function* () {
              yield* run(seedSubjects)
              yield* run(seedPeople)
              const asking = yield* run(admitWith({ missionId }))
              const lease = leaseOf(yield* run(claimRun(asking.id)))

              const question = yield* run(
                withStore(store =>
                  store.putQuestion(lease, {
                    step: 'deploy',
                    prompt: 'Deploy now?',
                    options: ['Yes', 'No'],
                    recommended: 'Yes',
                    recommendationReason: 'Checks passed.',
                    deferredName: 'ask/deploy',
                    to: lead
                  })
                )
              )

              // The requester, user-1, is not among who may answer it; the route refuses them, as it does anyone else.
              expect(question.responderPolicy).toEqual({ eligibleMemberIds: [lead], allowWorkspaceAdmins: true })
              expect(yield* noticesOf(asking.id)).toEqual([[lead, 'question_waiting', false]])

              expect(
                yield* run(
                  withStore(store =>
                    store.answerQuestion({
                      questionId: question.id,
                      value: 'Yes',
                      answeredByUserId: lead,
                      idempotencyKey: createId()
                    })
                  )
                )
              ).toMatchObject({ status: 'answered', answer: { value: 'Yes', answeredByUserId: lead } })

              const refused = yield* run(
                Effect.flip(
                  withStore(store =>
                    store.putQuestion(lease, {
                      step: 'outsider',
                      prompt: 'Deploy now?',
                      recommendationReason: 'Checks passed.',
                      recommended: 'Yes',
                      deferredName: 'ask/outsider',
                      to: outsider
                    })
                  )
                )
              )

              expect(refused).toMatchObject({ code: 'question_addressee_refused' })
              expect(refused.message).toContain('not a member of its Workspace')
              expect(
                yield* run(
                  withDb(db =>
                    db
                      .select({ id: questions.id })
                      .from(questions)
                      .where(and(eq(questions.runId, asking.id), eq(questions.stepKey, 'outsider')))
                  )
                )
              ).toEqual([])
            })
        )

        it.live(
          "addresses a PM's Question to the Mission's lead, stores its kind, recommendation, reason and asking Run, and settles it as question.settled",
          () =>
            Effect.gen(function* () {
              yield* run(seedPeople)
              const own = yield* run(pmOfOwn())
              const lease = leaseOf(yield* run(claimRun(own.pm.id)))
              const opened = yield* run(openPm(lease, own.missionId))

              expect(opened.runId).toBe(own.pm.id)

              const row = yield* run(questionRow(opened.questionId))
              const question = row === undefined ? undefined : questionFromRow(row)

              expect(question).toMatchObject({
                id: opened.questionId,
                responderPolicy: { eligibleMemberIds: [lead] },
                pm: {
                  kind: 'mission_scope',
                  recommendation: 'Narrow',
                  reason: 'Saved carts add two weeks.',
                  askedByRunId: own.pm.id
                }
              })

              yield* run(
                withStore(store =>
                  store.answerQuestion({
                    questionId: opened.questionId,
                    value: 'Narrow',
                    answeredByUserId: lead,
                    idempotencyKey: createId()
                  })
                )
              )

              const settled = yield* run(
                readAfter(lease, 0, { types: [questionSettledEvent], correlate: { runId: own.pm.id } })
              )

              expect(settled.events.map(event => event.data)).toEqual([
                {
                  questionId: opened.questionId,
                  runId: own.pm.id,
                  name: 'scope',
                  status: 'answered',
                  answer: 'Narrow',
                  by: 'person'
                }
              ])

              const ofMission = yield* run(
                readAfter(lease, 0, { types: [questionSettledEvent], correlate: { missionId: own.missionId } })
              )

              // The Mission's pm-mission Run reads it with its Mission's other Events.
              expect(ofMission.events.map(event => event.data.questionId)).toEqual([opened.questionId])
              // Its answer resolves no deferred: the PM reads it as an Event and goes on.
              expect((yield* run(withStore(store => store.journal(own.pm.id)))).deferreds).toEqual({})
            })
        )

        it.live("refuses a PM's Question about a Mission it does not drive, or its Delivery Owner cannot see", () =>
          Effect.gen(function* () {
            yield* run(seedPeople)
            const own = yield* run(pmOfOwn())
            const other = yield* run(pmOfOwn())
            const lease = leaseOf(yield* run(claimRun(own.pm.id)))
            const refusal = (missionId: string) => run(Effect.flip(openPm(lease, missionId)))

            expect(yield* failure(openPm(lease, other.missionId))).toBe('not_the_pm')
            expect((yield* refusal('mission-nowhere')).message).toBe('Mission mission-nowhere not found')

            yield* run(
              withDb(db => db.update(missions).set({ visibility: 'private' }).where(eq(missions.id, own.missionId)))
            )

            expect((yield* refusal(own.missionId)).message).toBe(`Mission ${own.missionId} not found`)
            expect(
              yield* run(
                withDb(db => db.select({ id: questions.id }).from(questions).where(eq(questions.runId, own.pm.id)))
              )
            ).toEqual([])
          })
        )

        it.live("skips a lead who cannot see the private PM Run for the Vision's owner, then the Delivery Owner", () =>
          Effect.gen(function* () {
            yield* run(seedPeople)
            const own = yield* run(pmOfOwn('private'))

            yield* run(
              withDb(db =>
                db
                  .insert(visionMembers)
                  .values([visionOwner, 'user-1'].map(userId => ({ visionId: own.visionId, userId })))
              )
            )

            const reads = (person: string) =>
              withDb(db =>
                Effect.map(
                  db
                    .select({ seen: sql<boolean>`${readableRun({ person })}` })
                    .from(runs)
                    .where(eq(runs.id, own.pm.id)),
                  ([row]) => row?.seen
                )
              )

            // Run reads agree with whom the Question may go to: the private Vision's members and its Delivery Owner.
            expect(yield* run(reads(lead))).toBe(false)
            expect(yield* run(reads(visionOwner))).toBe(true)
            expect(yield* run(reads('user-1'))).toBe(true)

            const lease = leaseOf(yield* run(claimRun(own.pm.id)))
            const toOwner = yield* run(openPm(lease, own.missionId))

            expect((yield* run(questionRow(toOwner.questionId)))?.responderPolicyJson.eligibleMemberIds).toEqual([
              visionOwner
            ])

            yield* run(withDb(db => db.update(visions).set({ ownerId: null }).where(eq(visions.id, own.visionId))))

            const toDeliveryOwner = yield* run(
              withStore(store => store.openQuestion(lease, 'scope-again', scope(own.missionId)))
            )

            expect(
              (yield* run(questionRow(toDeliveryOwner.questionId)))?.responderPolicyJson.eligibleMemberIds
            ).toEqual(['user-1'])
          })
        )

        it.live(
          "refuses a PM's Question from a work Run, and records question.settled canceled when the PM Run ends",
          () =>
            Effect.gen(function* () {
              yield* run(seedSubjects)
              yield* run(seedPeople)
              const work = yield* run(admitWith({ missionId }))
              const workLease = leaseOf(yield* run(claimRun(work.id)))

              expect(yield* failure(openPm(workLease, missionId))).toBe('pm_question_not_from_pm_run')

              const own = yield* run(pmOfOwn())
              const lease = leaseOf(yield* run(claimRun(own.pm.id)))
              const opened = yield* run(openPm(lease, own.missionId))

              expect(
                yield* failure(
                  withStore(store => store.openQuestion(lease, 'scope-to', { ...scope(own.missionId), to: lead }))
                )
              ).toBe('pm_question_addressed')

              yield* run(withStore(store => store.stop(own.pm.id, 'Its Vision was canceled', 'user-1')))

              const settled = yield* run(
                readAfter(workLease, 0, { types: [questionSettledEvent], correlate: { runId: own.pm.id } })
              )

              expect(settled.events.map(event => event.data)).toEqual([
                { questionId: opened.questionId, runId: own.pm.id, name: 'scope', status: 'canceled' }
              ])

              const ofMission = yield* run(
                readAfter(workLease, 0, { types: [questionSettledEvent], correlate: { missionId: own.missionId } })
              )

              expect(ofMission.events.map(event => event.data.status)).toEqual(['canceled'])
            })
        )

        it.live(
          "pushes the PM's Question and no settlement or no-Runner push for its Runs or a Build it started, while another Build's settlement push goes",
          () =>
            Effect.gen(function* () {
              yield* run(seedSubjects)
              yield* forgetDevices
              yield* run(
                pushDevices.register('user-1', {
                  endpoint: `https://push.example.com/${id}/pm-quiet`,
                  keys: { p256dh: 'p256dh', auth: 'auth' },
                  label: 'pm-quiet',
                  events: ['question_asked', 'run_failed', 'run_done']
                })
              )

              const { pm, child } = yield* run(earlierPm)
              const childLease = leaseOf(yield* run(claimRun(child.id)))

              const drivenBy = (pmChildRunId: string | null) =>
                run(withDb(db => db.update(missions).set({ pmChildRunId }).where(eq(missions.id, missionId))))

              yield* drivenBy(child.id)

              // Its Mission has no lead and its Vision no owner, so the PM's Delivery Owner, user-1, is asked.
              const asked = yield* run(withStore(store => store.openQuestion(childLease, 'scope', scope(missionId))))

              yield* drivenBy(null)
              yield* run(withStore(store => store.suspend(childLease)))

              const started = yield* run(admitWith({}))
              const other = yield* run(admitWith({}))

              yield* run(withDb(db => db.update(runs).set({ startedByRunId: child.id }).where(eq(runs.id, started.id))))

              for (const build of [started, other]) yield* run(failAtImplement(build.id))

              yield* run(
                Effect.flatMap(KitmanDb, db =>
                  db.transaction(tx =>
                    Effect.gen(function* () {
                      const [pmRow] = yield* tx.select().from(runs).where(eq(runs.id, pm.id))

                      if (pmRow !== undefined)
                        yield* notify(tx, { run: pmRow, kind: 'no_runner', cause: 'claimable:pm', shown: 'no Runner' })
                    })
                  )
                )
              )

              const queued = (runId: string) =>
                run(
                  withDb(db =>
                    db
                      .select({ kind: pushOutbox.kind })
                      .from(pushOutbox)
                      .where(and(eq(pushOutbox.subjectId, runId), eq(pushOutbox.recipientUserId, 'user-1')))
                  )
                )

              expect((yield* run(questionRow(asked.questionId)))?.responderPolicyJson.eligibleMemberIds).toEqual([
                'user-1'
              ])
              expect(yield* queued(child.id)).toEqual([{ kind: 'question_waiting' }])
              expect(yield* queued(started.id)).toEqual([])
              expect(yield* queued(pm.id)).toEqual([])
              expect(yield* queued(other.id)).toEqual([{ kind: 'run_failed' }])

              // The Inbox still has them; only the push is withheld.
              expect((yield* noticesOf(started.id)).map(([, kind]) => kind)).toContain('run_failed')
              expect((yield* noticesOf(pm.id)).map(([, kind]) => kind)).toContain('no_runner')

              yield* forgetDevices
            })
        )

        describe("the PM's first turn on a work Run's Question", () => {
          /** A Mission of a Vision whose PM Run drives it through a running pm-mission Child Run. */
          const drivenMission = (deliveryOwner?: string, { leasePm = false } = {}) =>
            Effect.gen(function* () {
              const own = yield* pmOfOwn()
              const pmRunLease = leasePm ? leaseOf(yield* claimRun(own.pm.id)) : undefined

              yield* withDb(db => db.update(visions).set({ pmRunId: own.pm.id }).where(eq(visions.id, own.visionId)))

              const child = yield* admitWith({ missionId: own.missionId })

              yield* withDb(db =>
                Effect.gen(function* () {
                  yield* db.update(runs).set({ parentRunId: own.pm.id }).where(eq(runs.id, child.id))
                  yield* db.update(missions).set({ pmChildRunId: child.id }).where(eq(missions.id, own.missionId))

                  if (deliveryOwner !== undefined)
                    yield* db
                      .update(runs)
                      .set({
                        triggerJson: sql`jsonb_set(${runs.triggerJson}, '{metadata,requestedByUserId}', to_jsonb(${deliveryOwner}::text))`
                      })
                      .where(inArray(runs.id, [own.pm.id, child.id]))
                })
              )

              // Claimed at once: a later claim of another Run would set it aside unclaimed.
              const childLease = leaseOf(yield* claimRun(child.id))

              return { ...own, child, childLease, pmRunLease }
            })

          const workQuestion = (
            missionOf: string,
            more: { readonly humanOnly?: boolean; readonly teamId?: string } = {}
          ) =>
            Effect.gen(function* () {
              const work = yield* admitWith({ missionId: missionOf })

              if (more.teamId !== undefined)
                yield* withDb(db => db.update(runs).set({ teamId: more.teamId }).where(eq(runs.id, work.id)))

              const lease = leaseOf(yield* claimRun(work.id))

              const question = yield* withStore(store =>
                store.putQuestion(lease, {
                  step: 'scope',
                  prompt: 'Which scope?',
                  options: ['Narrow', 'Keep'],
                  recommended: 'Narrow',
                  recommendationReason: 'Saved carts add two weeks.',
                  deferredName: 'ask/scope',
                  ...(more.humanOnly === true ? { humanOnly: true } : undefined)
                })
              )

              return { work, question }
            })

          const waiting = (runId: string) =>
            noticesOf(runId).pipe(Effect.map(rows => rows.filter(([, kind]) => kind === 'question_waiting')))

          const waitingReasons = (runId: string) =>
            run(
              withDb(db =>
                db
                  .select({ payload: notifications.payloadJson })
                  .from(notifications)
                  .where(
                    and(
                      eq(notifications.subjectKind, 'run'),
                      eq(notifications.subjectId, runId),
                      eq(notifications.kind, 'question_waiting')
                    )
                  )
              )
            ).pipe(Effect.map(rows => rows.map(row => row.payload.reason)))

          const pmLease = (runId: string) => run(claimRun(runId)).pipe(Effect.map(leaseOf))

          it.live(
            "records question.settled for a pm-mission Child Run's own Question correlated by the Mission it drives",
            () =>
              Effect.gen(function* () {
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const opened = yield* run(openPm(driven.childLease, driven.missionId))

                yield* run(
                  withStore(store =>
                    store.answerQuestion({
                      questionId: opened.questionId,
                      value: 'Narrow',
                      answeredByUserId: lead,
                      idempotencyKey: createId()
                    })
                  )
                )

                const settled = yield* run(
                  readAfter(driven.childLease, 0, {
                    types: [questionSettledEvent],
                    correlate: { missionId: driven.missionId }
                  })
                )

                expect(settled.events.map(event => event.data)).toEqual([
                  expect.objectContaining({ questionId: opened.questionId, runId: driven.child.id, answer: 'Narrow' })
                ])
              })
          )

          it.live(
            "lets the Mission's pm-mission Child Run answer with a reason, and refuses another Mission's PM, a work Run and a human-only Question",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const other = yield* run(drivenMission())
                const { work, question } = yield* run(workQuestion(driven.missionId))

                expect(question.pmTurn).toBe('open')
                expect((yield* run(questionRow(question.id)))?.pmTurnRunId).toBe(driven.child.id)
                expect(yield* waiting(work.id)).toEqual([])

                const answer = (lease: ProgramLease, questionId = question.id) =>
                  withStore(store => store.pmAnswer(lease, { questionId, value: 'Narrow', reason: 'Two weeks saved.' }))

                const otherLease = other.childLease
                const stranger = yield* run(admitWith({ missionId: driven.missionId }))
                const strangerLease = yield* pmLease(stranger.id)

                expect(yield* failure(answer(otherLease))).toBe('not_the_pm')
                expect(yield* failure(answer(strangerLease))).toBe('not_the_pm')

                const human = yield* run(workQuestion(driven.missionId, { humanOnly: true }))
                const lease = driven.childLease

                expect(human.question.pmTurn).toBeUndefined()
                expect(yield* waiting(human.work.id)).toEqual([['user-1', 'question_waiting', false]])
                expect(yield* failure(answer(lease, human.question.id))).toBe('HumanOnly')
                expect(
                  yield* failure(
                    withStore(store =>
                      store.answerQuestion({
                        questionId: question.id,
                        value: 'Narrow',
                        answeredByUserId: 'user-1',
                        byAgent: true,
                        idempotencyKey: 'delegated'
                      })
                    )
                  )
                ).toBe('pm_turn_open')

                const answered = yield* run(answer(lease))

                expect(answered).toMatchObject({
                  status: 'answered',
                  pmTurn: 'ended',
                  pmAnswer: { answeredByRunId: driven.child.id, reason: 'Two weeks saved.' },
                  answer: { value: 'Narrow', answeredByAgent: 'pm' }
                })
                expect(yield* waiting(work.id)).toEqual([])
              })
          )

          /** A PM whose pm-mission Child Run waits on its Mission's Questions, with no `steered`, as `released` is deployed. */
          const waitingThroughRelease = (versions: {
            readonly startedOn: JsonObject
            readonly released: JsonObject
            readonly pmGranted: readonly string[]
          }) =>
            Effect.gen(function* () {
              yield* run(seedSubjects)
              yield* run(seedPeople)
              const pmMissionSlug = `${id}-pm-mission-${createId()}`
              const startedOn = digestSha256(`${pmMissionSlug}:started-on`, 'hex')
              const released = digestSha256(`${pmMissionSlug}:released`, 'hex')

              yield* run(
                deployedLoop({
                  workspaceId,
                  digest: startedOn,
                  loopSlug: pmMissionSlug,
                  manifest: { id: pmMissionSlug, ...versions.startedOn },
                  bundle: 'v1'
                })
              )

              const own = yield* run(pmOfOwn())

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    yield* db.update(visions).set({ pmRunId: own.pm.id }).where(eq(visions.id, own.visionId))
                    yield* db
                      .update(runs)
                      .set({ grantedCapabilities: [...versions.pmGranted] })
                      .where(eq(runs.id, own.pm.id))
                  })
                )
              )

              const child = yield* run(
                withStore(store =>
                  store.admit({
                    workspaceId,
                    teamId,
                    loop: pmMissionSlug,
                    input: { missionId: own.missionId },
                    actor: { actorType: 'human', actorId: 'user-1' },
                    requestedByUserId: 'user-1',
                    missionId: own.missionId
                  })
                )
              )

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    yield* db.update(runs).set({ parentRunId: own.pm.id }).where(eq(runs.id, child.id))
                    yield* db.update(missions).set({ pmChildRunId: child.id }).where(eq(missions.id, own.missionId))
                  })
                )
              )

              const childLease = leaseOf(yield* run(claimRun(child.id)))
              const [before] = yield* run(withDb(db => db.select().from(runs).where(eq(runs.id, child.id))))

              // The Child Run waits on its Mission's next Questions, as pm-mission does between turns.
              const readAsked = (after: number, wait?: true) =>
                withStore(store =>
                  store.readEvents(childLease, {
                    step: 'events',
                    types: [runQuestionAskedEvent],
                    after,
                    ...(wait === undefined
                      ? undefined
                      : { wait: { deferredName: 'next_events/events', until: toDate(wallClockMillis() + 600_000) } })
                  })
                )

              let batch = yield* run(readAsked(0))

              while (batch.more === true) batch = yield* run(readAsked(batch.cursor))

              expect(yield* run(readAsked(batch.cursor, true))).toMatchObject({ waiting: true })
              yield* run(withStore(store => store.suspend(childLease)))

              // A Kit release that changes pm-mission, while the PM runs.
              yield* run(
                deployedLoop({
                  workspaceId,
                  digest: released,
                  loopSlug: pmMissionSlug,
                  manifest: { id: pmMissionSlug, ...versions.released },
                  bundle: 'v2'
                })
              )

              return {
                startedOn,
                released,
                childId: child.id,
                missionId: own.missionId,
                inputBefore: before?.inputJson
              }
            })

          const childRow = (childId: string) =>
            Effect.map(run(withDb(db => db.select().from(runs).where(eq(runs.id, childId)))), ([row]) => row)

          /** waitingThroughRelease, then a Build of the Mission asks a Question its PM must take. */
          const askedAfterRelease = (versions: Parameters<typeof waitingThroughRelease>[0]) =>
            Effect.gen(function* () {
              const waited = yield* waitingThroughRelease(versions)
              const { question } = yield* run(workQuestion(waited.missionId))

              expect(question.pmTurn).toBe('open')

              const turnHolder = (yield* run(questionRow(question.id)))?.pmTurnRunId ?? ''
              const turn = yield* run(claimRun(turnHolder))
              const after = yield* childRow(waited.childId)

              return { ...waited, turnHolder, turn, after }
            })

          it.live(
            'moves a pm-mission Child Run whose read asked for no steered to the version released while it waits, on a steer, with the steer queued for it',
            () =>
              Effect.gen(function* () {
                const waited = yield* waitingThroughRelease({
                  startedOn: { capabilities: ['ask', 'call'], checkout: 'write' },
                  released: { capabilities: ['ask', 'call'], checkout: 'write', version: '2.0.0' },
                  pmGranted: ['ask', 'call']
                })

                yield* run(steer(waited.childId, 'Answer both Questions now'))

                const turn = yield* run(claimRun(waited.childId))

                expect(turn.loopDigest).toBe(waited.released)
                expect((yield* childRow(waited.childId))?.loopVersion).toBe('2.0.0')
                expect((yield* run(withStore(store => store.journal(waited.childId)))).deferreds).toEqual({})
                expect(yield* run(steersOf(waited.childId))).toEqual([
                  { text: 'Answer both Questions now', delivery: 'queued' }
                ])
              })
          )

          it.live(
            'hands the next Question to the pm-mission version released while its PM runs, granted what it declares, with its Input kept',
            () =>
              Effect.gen(function* () {
                const asked = yield* askedAfterRelease({
                  startedOn: { capabilities: ['ask', 'call'], checkout: 'write' },
                  released: { capabilities: ['agent_work', 'ask', 'call'], checkout: 'write', version: '2.0.0' },
                  pmGranted: ['agent_work', 'ask', 'call']
                })

                expect(asked.turnHolder).toBe(asked.childId)
                expect(asked.turn.loopDigest).toBe(asked.released)
                expect(asked.after?.grantedCapabilities).toEqual(['agent_work', 'ask', 'call'])
                expect(asked.after?.loopVersion).toBe('2.0.0')
                expect(asked.after?.inputJson).toEqual(asked.inputBefore)
              })
          )

          it.live(
            'keeps a pm-mission Child Run on its version while its PM is not granted what the release needs',
            () =>
              Effect.gen(function* () {
                const asked = yield* askedAfterRelease({
                  startedOn: { capabilities: ['ask', 'call'], checkout: 'write' },
                  released: { capabilities: ['agent_work', 'ask', 'call'], checkout: 'write' },
                  pmGranted: ['ask', 'call']
                })

                expect(asked.turn.loopDigest).toBe(asked.startedOn)
                expect(asked.after?.grantedCapabilities).toEqual(['ask', 'call'])
              })
          )

          it.live('keeps a pm-mission Child Run on its version when this server cannot run the release', () =>
            Effect.gen(function* () {
              const asked = yield* askedAfterRelease({
                startedOn: { capabilities: ['ask', 'call'], checkout: 'write' },
                released: {
                  capabilities: ['ask', 'call'],
                  checkout: 'write',
                  requires: { hostSteps: ['kitman_serves_no_such_step'] }
                },
                pmGranted: ['ask', 'call']
              })

              expect(asked.turn.loopDigest).toBe(asked.startedOn)
            })
          )

          const failChild = (lease: ProgramLease) =>
            withStore(store => store.finish(lease, { status: 'failed', failureSummary: 'Its read was too large' }))

          const newChildOf = (driven: { readonly pm: { readonly id: string }; readonly missionId: string }) =>
            Effect.gen(function* () {
              const child = yield* admitWith({ missionId: driven.missionId })

              yield* withDb(db => db.update(runs).set({ parentRunId: driven.pm.id }).where(eq(runs.id, child.id)))

              return child
            })

          it.live(
            "gives a Mission's new pm-mission Child Run the turn on each open Question left without a PM, once, and lets it answer",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission(undefined, { leasePm: true }))

                if (driven.pmRunLease === undefined) throw new Error('The PM Run was not claimed')

                const pmRunLease = driven.pmRunLease
                const held = yield* run(workQuestion(driven.missionId))
                const lapsed = yield* run(workQuestion(driven.missionId))

                yield* run(
                  withDb(db =>
                    db
                      .update(questions)
                      .set({ pmTurn: 'ended', pmTurnLapsedAt: toDate(wallClockMillis()) })
                      .where(eq(questions.id, lapsed.question.id))
                  )
                )
                yield* run(failChild(driven.childLease))

                const asked = yield* run(workQuestion(driven.missionId))
                const humanOnly = yield* run(workQuestion(driven.missionId, { humanOnly: true }))
                const settled = yield* run(workQuestion(driven.missionId))

                yield* run(
                  withStore(store =>
                    store.answerQuestion({
                      questionId: settled.question.id,
                      value: 'Keep',
                      answeredByUserId: 'user-1',
                      idempotencyKey: createId()
                    })
                  )
                )

                expect((yield* run(questionRow(held.question.id)))?.pmTurn).toBe('ended')
                expect(asked.question.pmTurn).toBeUndefined()

                const child = yield* run(newChildOf(driven))
                const childLease = leaseOf(yield* run(claimRun(child.id)))

                const claim = run(
                  withStore(store =>
                    store.claimMissionPm(pmRunLease, { missionId: driven.missionId, childRunId: child.id })
                  )
                )

                expect((yield* claim)._tag).toBe('Claimed')
                expect((yield* claim)._tag).toBe('Claimed')

                for (const { question } of [held, asked])
                  expect(yield* run(questionRow(question.id))).toMatchObject({
                    pmTurn: 'open',
                    pmTurnRunId: child.id,
                    pmReason: null
                  })

                for (const { question } of [lapsed, humanOnly, settled])
                  expect((yield* run(questionRow(question.id)))?.pmTurnRunId).not.toBe(child.id)

                const again = yield* run(
                  readAfter(childLease, 0, {
                    types: [runQuestionAskedEvent],
                    correlate: { missionId: driven.missionId }
                  })
                )

                const reopened = again.events
                  .filter(event => event.data.reopened === true)
                  .map(event => event.data.questionId)

                expect(reopened).toHaveLength(2)
                expect(new Set(reopened)).toEqual(new Set([held.question.id, asked.question.id]))

                yield* run(
                  withStore(store =>
                    store.pmAnswer(childLease, {
                      questionId: asked.question.id,
                      value: 'Narrow',
                      reason: 'The Mission needs less'
                    })
                  )
                )

                expect((yield* run(questionRow(asked.question.id)))?.status).toBe('answered')
              })
          )

          it.live(
            'tells a PM what its settled Child Run dealt with and the version a new one would run, and no other reader',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission(undefined, { leasePm: true }))

                if (driven.pmRunLease === undefined) throw new Error('The PM Run was not claimed')

                const pmRunLease = driven.pmRunLease
                const loop = `${id}-pm-mission-${createId()}`
                const capabilities = ['ask', 'call']
                const ranOn = digestSha256(`${loop}:ran-on`, 'hex')

                const deploy = (digest: string, version: string) =>
                  deployedLoop({
                    workspaceId,
                    digest,
                    loopSlug: loop,
                    manifest: { id: loop, capabilities, checkout: 'write', version },
                    bundle: version
                  })

                yield* run(deploy(ranOn, '1.0.0'))
                yield* run(
                  withDb(db =>
                    Effect.gen(function* () {
                      yield* db.update(runs).set({ grantedCapabilities: capabilities }).where(eq(runs.id, driven.pm.id))
                      yield* db
                        .update(runs)
                        .set({ loopId: loop, kitBundleDigest: ranOn })
                        .where(eq(runs.id, driven.child.id))
                      yield* db.insert(runJournalActivities).values(
                        [41, 57].map((cursor, round) => ({
                          runId: driven.child.id,
                          name: `next_events/events:${round}`,
                          attempt: 1,
                          exitJson: journalSuccess({ cursor, events: [{}] }),
                          completedAt: toDate(wallClockMillis())
                        }))
                      )
                    })
                  )
                )

                const resultFor = (lease: ProgramLease) =>
                  run(withStore(store => store.runResult(lease, { runId: driven.child.id })))

                expect(yield* resultFor(pmRunLease)).not.toHaveProperty('handledThrough')

                yield* run(failChild(driven.childLease))

                const failed = yield* resultFor(pmRunLease)

                expect(failed).toMatchObject({ status: 'failed', handledThrough: 41 })
                expect(failed).not.toHaveProperty('newerVersion')

                yield* run(deploy(digestSha256(`${loop}:released`, 'hex'), '2.0.0'))

                expect((yield* resultFor(pmRunLease)).newerVersion).toBe('2.0.0')

                const other = yield* run(admitWith({}))
                const asOther = yield* resultFor(leaseOf(yield* run(claimRun(other.id))))

                expect(asOther).not.toHaveProperty('handledThrough')
                expect(asOther).not.toHaveProperty('newerVersion')
              })
          )

          it.live(
            'ends the turn and tells the addressee once as the pm-mission Child Run pauses or fails, or the PM is turned off',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)

                const paused = yield* run(drivenMission())
                const onPause = yield* run(workQuestion(paused.missionId))

                yield* run(
                  withOperations(operations =>
                    operations.pause(paused.child.id, { actorType: 'human', actorId: 'user-1' })
                  )
                )

                expect((yield* run(questionRow(onPause.question.id)))?.pmTurn).toBe('ended')
                expect((yield* run(questionRow(onPause.question.id)))?.pmReason).toBe('The PM was paused')
                expect(yield* run(RunService.use(service => service.getQuestion(onPause.question.id)))).toMatchObject({
                  pmTurn: 'ended',
                  pmPassed: { reason: 'The PM was paused' }
                })
                expect(yield* waiting(onPause.work.id)).toEqual([['user-1', 'question_waiting', false]])
                expect(yield* waitingReasons(onPause.work.id)).toEqual(['The PM was paused'])

                const failed = yield* run(drivenMission())
                const onFail = yield* run(workQuestion(failed.missionId))
                const childLease = failed.childLease

                yield* run(
                  withStore(store => store.finish(childLease, { status: 'failed', failureSummary: 'It broke' }))
                )

                expect((yield* run(questionRow(onFail.question.id)))?.pmTurn).toBe('ended')
                expect((yield* run(questionRow(onFail.question.id)))?.pmReason).toBe('The PM stopped (failed)')
                expect(yield* run(RunService.use(service => service.getQuestion(onFail.question.id)))).toMatchObject({
                  pmTurn: 'ended',
                  pmPassed: { reason: 'The PM stopped (failed)' }
                })
                expect(yield* waiting(onFail.work.id)).toEqual([['user-1', 'question_waiting', false]])
                expect(yield* waitingReasons(onFail.work.id)).toEqual(['The PM stopped (failed)'])

                const turnedOff = yield* run(drivenMission())
                const onOff = yield* run(workQuestion(turnedOff.missionId))

                yield* run(
                  withStore(store => store.stop(turnedOff.pm.id, 'Abandoned: the PM was turned off', 'user-1'))
                )

                expect((yield* run(questionRow(onOff.question.id)))?.pmTurn).toBe('ended')
                expect((yield* run(questionRow(onOff.question.id)))?.pmReason).toBe('The PM stopped (canceled)')
                expect(yield* run(RunService.use(service => service.getQuestion(onOff.question.id)))).toMatchObject({
                  pmTurn: 'ended',
                  pmPassed: { reason: 'The PM stopped (canceled)' }
                })
                expect(yield* waiting(onOff.work.id)).toEqual([['user-1', 'question_waiting', false]])
                expect(yield* waitingReasons(onOff.work.id)).toEqual(['The PM stopped (canceled)'])
              })
          )

          it.live(
            'opens no turn for a Question asked while its pm-mission Child Run is being paused, and tells its addressee',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const pauserPid = yield* Deferred.make<number>()
                const askWaits = yield* Deferred.make<void>()
                const ofChild = eq(runs.id, driven.child.id)

                // A pause holding the Child Run: the Question opens only after it commits, and sees it paused.
                const pausing = yield* Effect.forkChild(
                  run(
                    withDb(db =>
                      db.transaction(tx =>
                        Effect.gen(function* () {
                          const [backend] = yield* tx
                            .select({ pid: sql<number>`pg_backend_pid()` })
                            .from(runs)
                            .where(ofChild)
                            .for('no key update')

                          yield* tx
                            .update(runs)
                            .set({ pausedAt: sql`now()` })
                            .where(ofChild)
                          yield* Deferred.succeed(pauserPid, backend?.pid ?? 0)
                          yield* Deferred.await(askWaits)
                        })
                      )
                    )
                  )
                )

                const pid = yield* Deferred.await(pauserPid)
                const asking = yield* Effect.forkChild(run(workQuestion(driven.missionId)))

                yield* run(
                  withDb(db =>
                    db
                      .select({
                        blocked: sql<boolean>`exists (select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid)))`
                      })
                      .from(runs)
                      .where(ofChild)
                  )
                ).pipe(
                  Effect.repeat({ until: ([row]) => row?.blocked === true, schedule: Schedule.spaced('20 millis') })
                )
                yield* Deferred.succeed(askWaits, undefined)
                yield* Fiber.join(pausing)

                const { work, question } = yield* Fiber.join(asking)

                expect(question.pmTurn).toBeUndefined()
                expect(yield* waiting(work.id)).toEqual([['user-1', 'question_waiting', false]])
              })
          )

          /**
           * Holds `first` in a transaction until `act` waits on it, then takes `next` under a short lock_timeout. The
           * holding transaction ends before heldWhile does, however the test ends, so a failure here cannot leave the
           * Workspace's locks held for the tests after it.
           */
          const heldWhile = <A, E>(
            first: (tx: Transaction) => Effect.Effect<unknown, Error>,
            next: (tx: Transaction) => Effect.Effect<unknown, Error>,
            act: Effect.Effect<A, E>
          ) =>
            Effect.gen(function* () {
              const holderPid = yield* Deferred.make<number>()
              const takeNext = yield* Deferred.make<boolean>()

              // Detached, so interrupting the test cannot abandon the transaction before it ends.
              const holding = yield* Effect.forkDetach(
                run(
                  withDb(db =>
                    db.transaction(tx =>
                      Effect.gen(function* () {
                        const [backend] = yield* tx
                          .select({ pid: sql<number>`pg_backend_pid()` })
                          .from(runs)
                          .limit(1)

                        yield* first(tx)
                        yield* Deferred.succeed(holderPid, backend?.pid ?? 0)

                        if (yield* Deferred.await(takeNext)) {
                          yield* tx.execute(sql`set local lock_timeout = '500ms'`)
                          yield* next(tx)
                        }
                      })
                    )
                  )
                )
              )

              const endHolding = Deferred.succeed(takeNext, false).pipe(Effect.andThen(Fiber.await(holding)))

              return yield* Effect.gen(function* () {
                const pid = yield* Effect.raceFirst(
                  Deferred.await(holderPid),
                  Fiber.join(holding).pipe(
                    Effect.andThen(Effect.die(new Error('heldWhile ended its transaction before holding first')))
                  )
                )

                const acting = yield* Effect.forkChild(act)

                const blocksAct = run(
                  withDb(db =>
                    db
                      .select({
                        blocked: sql<boolean>`exists (select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid)))`
                      })
                      .from(runs)
                      .limit(1)
                  )
                ).pipe(
                  Effect.repeat({ until: ([row]) => row?.blocked === true, schedule: Schedule.spaced('20 millis') })
                )

                // While `act` waits on `first` it cannot finish, so finishing first means it never waited on it.
                const waited = yield* Effect.raceFirst(
                  Effect.as(blocksAct, true),
                  Effect.as(Fiber.await(acting), false)
                )

                if (!waited) {
                  yield* endHolding
                  yield* Fiber.join(acting)

                  return yield* Effect.die(new Error('act finished without waiting on the lock heldWhile holds'))
                }

                yield* Deferred.succeed(takeNext, true)
                yield* Fiber.join(holding)

                return yield* Fiber.join(acting)
              }).pipe(Effect.ensuring(endHolding))
            })

          it.live(
            "passes a Question while another opens in its Run, each taking the asking Run and then the PM's",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const { work, question } = yield* run(workQuestion(driven.missionId))
                const lease = driven.childLease

                // What opening a second Question does: lock the asking Run, then share the PM's Child Run.
                yield* heldWhile(
                  tx => tx.select({ id: runs.id }).from(runs).where(eq(runs.id, work.id)).for('no key update'),
                  tx => tx.select({ id: runs.id }).from(runs).where(eq(runs.id, driven.child.id)).for('share'),
                  run(withStore(store => store.passTurn(lease, { questionId: question.id, reason: 'Not mine yet.' })))
                )

                expect((yield* run(questionRow(question.id)))?.pmTurn).toBe('ended')
              })
          )

          it.live(
            "opens a Question while its PM's Child Run reads Events, each taking the Event waits lock and then the Child Run",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const work = yield* run(admitWith({ missionId: driven.missionId }))
                const lease = leaseOf(yield* run(claimRun(work.id)))

                // What registering a nextEvents read does: the Workspace's Event waits lock, then the reading Run.
                const asked = yield* heldWhile(
                  tx =>
                    tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`event_waits:${workspaceId}`}, 0))`),
                  tx => tx.select({ id: runs.id }).from(runs).where(eq(runs.id, driven.child.id)).for('no key update'),
                  run(
                    withStore(store =>
                      store.putQuestion(lease, {
                        step: 'scope',
                        prompt: 'Which scope?',
                        options: ['Narrow', 'Keep'],
                        recommended: 'Narrow',
                        recommendationReason: 'Saved carts add two weeks.',
                        deferredName: 'ask/scope'
                      })
                    )
                  )
                )

                expect(asked.pmTurn).toBe('open')
              })
          )

          const eventWaitsLock = (tx: Transaction) =>
            tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`event_waits:${workspaceId}`}, 0))`)

          const runLock = (runId: string) => (tx: Transaction) =>
            tx.select({ id: runs.id }).from(runs).where(eq(runs.id, runId)).for('no key update')

          it.live(
            'sets a Mission active while an Event wakes its PM Run, taking the Event waits lock before the PM Run',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission(undefined, { leasePm: true }))
                const lease = driven.pmRunLease

                if (lease === undefined) return yield* Effect.die(new Error('The PM Run holds no lease'))

                expect(
                  yield* heldWhile(
                    eventWaitsLock,
                    runLock(driven.pm.id),
                    run(withStore(store => store.activateMission(lease, { missionId: driven.missionId })))
                  )
                ).toEqual({ missionId: driven.missionId, activated: false })
              })
          )

          describe('about a Mission whose target date is at risk', () => {
            const asked = '2030-01-02'
            const offered = moveTargetDateOption('2030-01-20')

            const setMission = (
              missionOf: string,
              fields: { readonly targetDate?: string; readonly leadId?: string }
            ) => withDb(db => db.update(missions).set(fields).where(eq(missions.id, missionOf)))

            const targetDateOf = (missionOf: string) =>
              run(
                withDb(db =>
                  Effect.map(
                    db.select({ targetDate: missions.targetDate }).from(missions).where(eq(missions.id, missionOf)),
                    ([mission]) => mission?.targetDate
                  )
                )
              )

            /** A Mission's PM, which acts for the Mission's lead unless told, having asked about its target date. */
            const askedAbout = ({ deliveryOwner = lead, mayMove = true } = {}) =>
              run(
                Effect.gen(function* () {
                  yield* seedSubjects
                  yield* seedPeople

                  const driven = yield* drivenMission(deliveryOwner)

                  yield* setMission(driven.missionId, { targetDate: asked })
                  yield* withDb(db =>
                    db
                      .update(runs)
                      .set({ grantedCapabilities: ['ask', 'read_mission'] })
                      .where(eq(runs.id, driven.child.id))
                  )

                  const { questionId } = yield* withStore(store =>
                    store.openQuestion(driven.childLease, `ask_deadline:${asked}`, {
                      prompt: 'The target date is at risk. How should it go on?',
                      options: ['Cut scope', 'Keep going', ...(mayMove ? [offered] : [])],
                      recommended: 'Cut scope',
                      recommendationReason: 'Half of its Tasks fit.',
                      pm: {
                        kind: 'deadline',
                        recommendation: 'Cut scope',
                        reason: 'Half of its Tasks fit.',
                        missionId: driven.missionId,
                        deadline: { targetDate: asked, mayMove }
                      }
                    })
                  )

                  return { ...driven, questionId }
                })
              )

            type AskedAbout = Effect.Success<ReturnType<typeof askedAbout>>

            const answered = ({ questionId }: AskedAbout, value: string) =>
              withStore(store =>
                store.answerQuestion({ questionId, value, answeredByUserId: lead, idempotencyKey: createId() })
              )

            const standingOf = ({ childLease, missionId }: AskedAbout) =>
              run(withStore(store => store.missionStanding(childLease, missionId)))

            /** Moves it, with `update` as Kitman's Mission command: `refused`, or writing the date it is given. */
            const move = ({ childLease, missionId, questionId }: AskedAbout, refused?: string) =>
              Effect.gen(function* () {
                const changes: TargetDateChange[] = []

                const moved = yield* withStore(store =>
                  store.moveTargetDate(childLease, { missionId, questionId }, change =>
                    Effect.promise(() => {
                      changes.push(change)

                      return runtime.runPromise(
                        refused === undefined
                          ? setMission(change.missionId, { targetDate: change.targetDate }).pipe(Effect.as(undefined))
                          : Effect.succeed(refused)
                      )
                    })
                  )
                )

                return { moved, changes }
              })

            it.live('records the target date asked about, so a restarted PM knows it was, until the date changes', () =>
              Effect.gen(function* () {
                const driven = yield* askedAbout()

                expect(yield* run(questionRow(driven.questionId))).toMatchObject({
                  pmMissionId: driven.missionId,
                  pmTargetDate: asked,
                  pmKind: 'deadline',
                  responderPolicyJson: { eligibleMemberIds: [lead] }
                })
                expect(yield* standingOf(driven)).toMatchObject({ deadlineAsked: true })

                yield* run(answered(driven, 'Keep going'))
                expect(yield* standingOf(driven)).toMatchObject({ deadlineAsked: true })
                expect(yield* standingOf(driven)).not.toHaveProperty('unappliedMove')

                yield* run(setMission(driven.missionId, { targetDate: '2030-03-01' }))
                expect(yield* standingOf(driven)).not.toHaveProperty('deadlineAsked')
              })
            )

            it.live('counts a Question canceled before anyone answered as never asked', () =>
              Effect.gen(function* () {
                const driven = yield* askedAbout()

                yield* run(
                  withDb(db =>
                    db.update(questions).set({ status: 'cancelled' }).where(eq(questions.id, driven.questionId))
                  )
                )
                expect(yield* standingOf(driven)).not.toHaveProperty('deadlineAsked')
              })
            )

            it.live('takes an answer from no agent when it may move the target date', () =>
              Effect.gen(function* () {
                const { questionId } = yield* askedAbout()

                const byAgent = withStore(store =>
                  store.answerQuestion({
                    questionId,
                    value: offered,
                    answeredByUserId: lead,
                    byAgent: true,
                    idempotencyKey: createId()
                  })
                )

                expect(yield* failure(byAgent)).toBe('HumanOnly')
              })
            )

            it.live('takes an offered option or a later date, and no other words', () =>
              Effect.gen(function* () {
                const driven = yield* askedAbout()

                for (const words of ['next month', '2030-02-30', asked, '2029-12-31'])
                  expect(yield* failure(answered(driven, words))).toBe('answer_not_offered')

                expect(yield* run(answered(driven, '2030-02-01'))).toMatchObject({ status: 'answered' })

                const fixed = yield* askedAbout({ mayMove: false })

                expect(yield* failure(answered(fixed, '2030-02-01'))).toBe('answer_not_offered')
              })
            )

            it.live("sets the target date to the answered one once, as the PM's Delivery Owner", () =>
              Effect.gen(function* () {
                const driven = yield* askedAbout()

                expect(yield* failure(move(driven))).toBe('target_date_not_answered')
                yield* run(answered(driven, offered))
                expect(yield* standingOf(driven)).toMatchObject({ unappliedMove: driven.questionId })

                expect(yield* run(move(driven))).toEqual({
                  moved: TargetDateMove.Moved({ targetDate: '2030-01-20' }),
                  changes: [
                    {
                      runId: driven.child.id,
                      workspaceId,
                      missionId: driven.missionId,
                      targetDate: '2030-01-20',
                      targetDateAsked: asked,
                      actsFor: lead
                    }
                  ]
                })
                expect(yield* targetDateOf(driven.missionId)).toBe('2030-01-20')
                expect(yield* standingOf(driven)).not.toHaveProperty('unappliedMove')

                yield* run(setMission(driven.missionId, { targetDate: '2030-04-01' }))
                expect((yield* run(move(driven))).changes).toEqual([])
                expect(yield* targetDateOf(driven.missionId)).toBe('2030-04-01')
              })
            )

            it.live(
              'shows why it was not applied on the answered Question when the update is refused, and tries no more',
              () =>
                Effect.gen(function* () {
                  const driven = yield* askedAbout()

                  yield* run(answered(driven, offered))

                  const reason = 'The Mission is archived'
                  const notMoved = TargetDateMove.NotMoved({ reason })

                  expect((yield* run(move(driven, reason))).moved).toEqual(notMoved)
                  expect(yield* run(questionRow(driven.questionId))).toMatchObject({
                    status: 'answered',
                    resolutionOutcome: `Not applied: ${reason}`
                  })
                  expect(yield* run(move(driven))).toEqual({ moved: notMoved, changes: [] })
                  expect(yield* targetDateOf(driven.missionId)).toBe(asked)

                  const standing = yield* standingOf(driven)

                  expect(standing).toMatchObject({ deadlineAsked: true })
                  expect(standing).not.toHaveProperty('unappliedMove')
                })
            )

            it.live('does not apply it once the Delivery Owner no longer leads the Mission, or its date changed', () =>
              Effect.gen(function* () {
                const led = yield* askedAbout()

                yield* run(answered(led, offered))
                yield* run(setMission(led.missionId, { leadId: visionOwner }))
                expect(yield* run(move(led))).toMatchObject({
                  moved: { reason: expect.stringContaining('no longer leads the Mission') },
                  changes: []
                })
                expect((yield* run(questionRow(led.questionId)))?.resolutionOutcome).toBe(
                  'Not applied: the person this PM acts for no longer leads the Mission, nor administers the Workspace'
                )

                const changed = yield* askedAbout()

                yield* run(answered(changed, offered))
                yield* run(setMission(changed.missionId, { targetDate: '2030-06-01' }))
                expect(yield* run(move(changed))).toMatchObject({
                  moved: { reason: expect.stringContaining('the target date changed') },
                  changes: []
                })
                expect((yield* run(questionRow(changed.questionId)))?.resolutionOutcome).toBe(
                  `Not applied: the target date changed since the PM asked, from ${asked} to 2030-06-01`
                )
                expect(yield* targetDateOf(changed.missionId)).toBe('2030-06-01')
              })
            )

            it.live("refuses another Mission's PM", () =>
              Effect.gen(function* () {
                const driven = yield* askedAbout()
                const other = yield* askedAbout()

                yield* run(answered(driven, offered))
                expect(yield* failure(move({ ...driven, childLease: other.childLease }))).toBe('not_the_pm')
                expect(yield* targetDateOf(driven.missionId)).toBe(asked)
              })
            )
          })

          const scopeQuestion = {
            step: 'scope',
            prompt: 'Which scope?',
            options: ['Narrow', 'Keep'],
            recommended: 'Narrow',
            recommendationReason: 'Saved carts add two weeks.'
          }

          it.live(
            "opens a Question while an Event wakes its PM Run, taking the Event waits lock before the PM's Runs",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const work = yield* run(admitWith({ missionId: driven.missionId }))
                const lease = leaseOf(yield* run(claimRun(work.id)))

                // What an Event's delivery to the waiting PM Run does: the Event waits lock, then the PM Run.
                const asked = yield* heldWhile(
                  eventWaitsLock,
                  runLock(driven.pm.id),
                  run(withStore(store => store.putQuestion(lease, { ...scopeQuestion, deferredName: 'ask/scope' })))
                )

                expect(asked.pmTurn).toBe('open')
              })
          )

          it.live(
            'opens a Question that wakes the waiting pm-mission Child Run while that Child settles, locking the PM Run before the Child',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const work = yield* run(admitWith({ missionId: driven.missionId }))
                const lease = leaseOf(yield* run(claimRun(work.id)))

                const readAsked = (after: number, wait?: true) =>
                  withStore(store =>
                    store.readEvents(driven.childLease, {
                      step: 'events',
                      types: [runQuestionAskedEvent],
                      after,
                      ...(wait === undefined
                        ? undefined
                        : {
                            wait: {
                              deferredName: 'next_events/events',
                              until: toDate(wallClockMillis() + 600_000)
                            }
                          })
                    })
                  )

                let batch = yield* run(readAsked(0))

                while (batch.more === true) batch = yield* run(readAsked(batch.cursor))

                expect(yield* run(readAsked(batch.cursor, true))).toMatchObject({ waiting: true })

                // What the Child settling does: its parent PM Run, then the Child.
                const asked = yield* heldWhile(
                  runLock(driven.pm.id),
                  runLock(driven.child.id),
                  run(withStore(store => store.putQuestion(lease, { ...scopeQuestion, deferredName: 'ask/scope' })))
                )

                expect(asked.pmTurn).toBe('open')
                const { deferreds } = yield* run(withStore(store => store.journal(driven.child.id)))

                // Woken by the Question's run.question_asked.
                expect(deferreds['next_events/events']).toBeDefined()
              })
          )

          it.live(
            "wakes the PM's pm-mission Child Run waiting on events.next with a Build's PM-reserved Question, which it then hands on to a person",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const build = yield* run(admitWith({ missionId: driven.missionId }))
                const buildLease = leaseOf(yield* run(claimRun(build.id)))

                const readAsked = (lease: ProgramLease, step: string, after: number, wait?: true) =>
                  withStore(store =>
                    store.readEvents(lease, {
                      step,
                      types: [runQuestionAskedEvent],
                      correlate: { missionId: driven.missionId },
                      after,
                      steered: true,
                      ...(wait === undefined ? undefined : { wait: { deferredName: `next_events/${step}` } })
                    })
                  )

                let batch = yield* run(readAsked(driven.childLease, 'events:1', 0))

                while (batch.more === true) batch = yield* run(readAsked(driven.childLease, 'events:1', batch.cursor))

                // The Child Run waits on its Mission's Events, as pm-mission does between turns, with no Step leased.
                expect(yield* run(readAsked(driven.childLease, 'events:30', batch.cursor, true))).toMatchObject({
                  waiting: true
                })
                yield* run(withStore(store => store.suspend(driven.childLease)))

                const question = yield* run(
                  withStore(store =>
                    store.putQuestion(buildLease, {
                      step: 'standing',
                      prompt:
                        'The ChangeRequest is open, but these still stand: a review finding. Build will not land it.',
                      options: ['Taken over', 'Build again'],
                      recommended: 'Taken over',
                      recommendationReason: 'Build stopped with these unsettled, so the next step is a person’s.',
                      unattendedAuto: 'Build again',
                      deferredName: 'ask/unsettled'
                    })
                  )
                )

                expect(question.pmTurn).toBe('open')
                expect(
                  yield* failure(
                    withStore(store =>
                      store.answerQuestion({
                        questionId: question.id,
                        value: 'Build again',
                        answeredByUserId: 'user-1',
                        byAgent: true,
                        idempotencyKey: createId()
                      })
                    )
                  )
                ).toBe('pm_turn_open')
                expect(yield* waiting(build.id)).toEqual([])

                // Nothing but the Question woke the read.
                const { deferreds } = yield* run(withStore(store => store.journal(driven.child.id)))

                expect(deferreds['next_events/events:30']).toEqual(
                  journalSuccess({ type: nextEventsWait, payload: {} })
                )

                const turn = leaseOf(yield* run(claimRun(driven.child.id)))
                const read = yield* run(readAsked(turn, 'events:30-again', batch.cursor))

                expect(read.events.map(event => event.data.questionId)).toEqual([question.id])

                const handed = yield* run(
                  withStore(store =>
                    store.handOn(turn, {
                      questionId: question.id,
                      kind: 'person_approval',
                      recommendation: 'Taken over',
                      reason: 'What still stands needs a person to settle it.'
                    })
                  )
                )

                expect(handed).toMatchObject({ status: 'open', pmTurn: 'ended' })
                expect(yield* waiting(build.id)).toHaveLength(1)
              })
          )

          it.live(
            "answers an openQuestion's Question as the PM while an Event is delivered, taking the Event waits lock before the PM's Run",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const work = yield* run(admitWith({ missionId: driven.missionId }))
                const lease = leaseOf(yield* run(claimRun(work.id)))
                const opened = yield* run(withStore(store => store.openQuestion(lease, 'scope', scopeQuestion)))

                expect((yield* run(questionRow(opened.questionId)))?.pmTurn).toBe('open')

                // What an Event's delivery to the waiting pm-mission Child Run does: the Event waits lock, then the Child.
                const answered = yield* heldWhile(
                  eventWaitsLock,
                  runLock(driven.child.id),
                  run(
                    withStore(store =>
                      store.pmAnswer(driven.childLease, {
                        questionId: opened.questionId,
                        value: 'Narrow',
                        reason: 'Two weeks saved.'
                      })
                    )
                  )
                )

                expect(answered).toMatchObject({ status: 'answered', answer: { value: 'Narrow' } })

                const settled = yield* run(
                  readAfter(lease, 0, { types: [questionSettledEvent], correlate: { runId: work.id } })
                )

                expect(settled.events.map(event => event.data)).toEqual([
                  expect.objectContaining({ questionId: opened.questionId, status: 'answered', by: 'pm' })
                ])
              })
          )

          it.live("tells the addressee at once of the PM's own Question, and of one in a Mission no PM drives", () =>
            Effect.gen(function* () {
              yield* run(seedSubjects)
              yield* run(seedPeople)
              const driven = yield* run(drivenMission())
              const lease = driven.childLease
              const own = yield* run(openPm(lease, driven.missionId))

              expect((yield* run(questionRow(own.questionId)))?.pmTurn).toBeNull()
              expect(yield* waiting(driven.child.id)).toEqual([[lead, 'question_waiting', false]])

              const undriven = yield* run(workQuestion(missionId))

              expect(undriven.question.pmTurn).toBeUndefined()
              expect(yield* waiting(undriven.work.id)).toEqual([['user-1', 'question_waiting', false]])
            })
          )

          it.live(
            "settles on a person's answer while the turn is open, tells nobody, and refuses the PM's later answer",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const { work, question } = yield* run(workQuestion(driven.missionId))

                const answered = yield* run(
                  withStore(store =>
                    store.answerQuestion({
                      questionId: question.id,
                      value: 'Keep',
                      answeredByUserId: 'user-1',
                      idempotencyKey: `person:${question.id}`
                    })
                  )
                )

                expect(answered).toMatchObject({ status: 'answered', pmTurn: 'ended', answer: { value: 'Keep' } })
                expect(yield* waiting(work.id)).toEqual([])

                const lease = driven.childLease

                expect(
                  yield* failure(
                    withStore(store =>
                      store.pmAnswer(lease, { questionId: question.id, value: 'Narrow', reason: 'Late.' })
                    )
                  )
                ).toBe('question_not_open')
                expect(
                  yield* failure(
                    withStore(store => store.passTurn(lease, { questionId: question.id, reason: 'Late.' }))
                  )
                ).toBe('question_not_open')
                expect(yield* waiting(work.id)).toEqual([])
              })
          )

          it.live(
            "opens no turn on a Question in a private Team the PM's Delivery Owner cannot read, telling its addressee at once",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const hiddenTeam = `${id}-pm-turn-private-${createId()}`

                yield* run(
                  withDb(db =>
                    Effect.gen(function* () {
                      yield* seedTeam(db, { workspaceId, teamId: hiddenTeam, key: 'PTP' })
                      yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, hiddenTeam))
                    })
                  )
                )

                const driven = yield* run(drivenMission(lead))
                const hidden = yield* run(workQuestion(driven.missionId, { teamId: hiddenTeam }))

                expect(hidden.question.pmTurn).toBeUndefined()
                expect(yield* waiting(hidden.work.id)).toEqual([['user-1', 'question_waiting', false]])

                const shown = yield* run(workQuestion(driven.missionId))

                expect(shown.question.pmTurn).toBe('open')
              })
          )

          describe('the delivery settings the PM decides a release by', () => {
            let teamNumber = 0

            const deliveringTeam = (delivery: 'auto' | 'gated', releaseTrigger: 'merge' | 'manual' | null = null) =>
              Effect.gen(function* () {
                const team = `${id}-delivering-${createId()}`
                const key = `DLV${(teamNumber += 1)}`

                yield* withDb(db =>
                  Effect.gen(function* () {
                    yield* seedTeam(db, { workspaceId, teamId: team, key })
                    yield* db
                      .insert(teamDeliverySettings)
                      .values({ teamId: team, workspaceId, delivery, releaseTrigger })
                      .onConflictDoUpdate({
                        target: teamDeliverySettings.teamId,
                        set: { delivery, releaseTrigger }
                      })
                  })
                )

                return team
              })

            const settingsRead = (lease: ProgramLease, questionId: string) =>
              run(withStore(store => store.pmQuestionGrounds(lease, { questionId }))).pipe(
                Effect.map(grounds => grounds.deliverySettings)
              )

            let shippedNumber = 0

            const shippedTask = (team: string) =>
              Effect.gen(function* () {
                const taskId = `${id}-shipped-${createId()}`

                yield* withDb(db =>
                  seedTask(db, { id: taskId, workspaceId, teamId: team, key: 'SHP', number: (shippedNumber += 1) })
                )

                return taskId
              })

            const onMerge = { trigger: 'merge', layer: 'workspace' }

            it.live("are the asking Run's Team's and the Mission's, as set when the PM reads them", () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const team = yield* run(deliveringTeam('auto'))
                const { question } = yield* run(workQuestion(driven.missionId, { teamId: team }))
                const read = settingsRead(driven.childLease, question.id)

                expect(yield* read).toEqual([{ delivery: 'auto', releaseTrigger: onMerge }])

                yield* run(
                  withDb(db =>
                    db.update(missions).set({ releaseTrigger: 'manual' }).where(eq(missions.id, driven.missionId))
                  )
                )
                expect(yield* read).toEqual([
                  { delivery: 'auto', releaseTrigger: { trigger: 'manual', layer: 'mission' } }
                ])

                yield* run(
                  withDb(db =>
                    db
                      .update(teamDeliverySettings)
                      .set({ delivery: 'gated' })
                      .where(eq(teamDeliverySettings.teamId, team))
                  )
                )
                expect(yield* read).toEqual([
                  { delivery: 'gated', releaseTrigger: { trigger: 'manual', layer: 'mission' } }
                ])
              })
            )

            it.live('give no delivery mode for a Run in no Team', () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const { work, question } = yield* run(workQuestion(driven.missionId))

                yield* run(withDb(db => db.update(runs).set({ teamId: null }).where(eq(runs.id, work.id))))

                expect(yield* settingsRead(driven.childLease, question.id)).toEqual([{ releaseTrigger: onMerge }])
              })
            )

            it.live('are those of every Team a Release Set ships, for the Set and the Runs it calls', () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const automatic = yield* run(deliveringTeam('auto'))
                const gated = yield* run(deliveringTeam('gated'))
                const byHand = yield* run(deliveringTeam('auto', 'manual'))

                const repositories = [
                  {
                    repoBindingId: 'repo-api',
                    repository: 'acme/api',
                    releaseScope: {
                      tasks: [{ id: yield* run(shippedTask(automatic)) }, { id: yield* run(shippedTask(gated)) }]
                    }
                  },
                  {
                    repoBindingId: 'repo-web',
                    releaseScope: { tasks: [{ id: yield* run(shippedTask(byHand)) }, { id: 'no-such-task' }] }
                  },
                  { repoBindingId: `${id}-repo`, repository: 'acme/platform' },
                  { repoBindingId: 'no-such-repository' }
                ]

                const set = yield* run(workQuestion(driven.missionId, { teamId: automatic }))
                const deploy = yield* run(workQuestion(driven.missionId, { teamId: automatic }))

                yield* run(
                  withDb(db =>
                    Effect.gen(function* () {
                      yield* db.update(runs).set({ inputJson: { repositories } }).where(eq(runs.id, set.work.id))
                      yield* db.update(runs).set({ parentRunId: set.work.id }).where(eq(runs.id, deploy.work.id))
                    })
                  )
                )

                const expected = [
                  { delivery: 'auto', releaseTrigger: onMerge },
                  { delivery: 'auto', releaseTrigger: onMerge, repository: 'acme/api' },
                  { delivery: 'gated', releaseTrigger: onMerge, repository: 'acme/api' },
                  {
                    delivery: 'auto',
                    releaseTrigger: { trigger: 'manual', layer: 'team' },
                    repository: 'repo-web'
                  },
                  { releaseTrigger: onMerge, repository: 'repo-web' },
                  { delivery: 'gated', releaseTrigger: onMerge, repository: 'acme/platform' },
                  { releaseTrigger: onMerge, repository: 'no-such-repository' }
                ]

                for (const { question } of [set, deploy]) {
                  const read = yield* settingsRead(driven.childLease, question.id)

                  expect(read).toHaveLength(expected.length)
                  expect(read).toEqual(expect.arrayContaining(expected))
                }
              })
            )

            const giveInput = (runId: string, inputJson: JsonObject, more: Partial<typeof runs.$inferInsert> = {}) =>
              run(
                withDb(db =>
                  db
                    .update(runs)
                    .set({ inputJson, ...more })
                    .where(eq(runs.id, runId))
                )
              )

            it.live('are those of every Team a Release of one repository ships, for it and the Deploy it calls', () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const automatic = yield* run(deliveringTeam('auto'))
                const gated = yield* run(deliveringTeam('gated'))
                const release = yield* run(workQuestion(driven.missionId, { teamId: automatic }))
                const deploy = yield* run(workQuestion(driven.missionId, { teamId: automatic }))

                yield* giveInput(release.work.id, {
                  releaseScope: {
                    missionId: driven.missionId,
                    tasks: [{ id: yield* run(shippedTask(automatic)) }, { id: yield* run(shippedTask(gated)) }]
                  }
                })
                yield* giveInput(deploy.work.id, { tag: 'v1.4.0' }, { parentRunId: release.work.id })

                for (const { question } of [release, deploy])
                  expect(yield* settingsRead(driven.childLease, question.id)).toEqual([
                    { delivery: 'auto', releaseTrigger: onMerge },
                    { delivery: 'gated', releaseTrigger: onMerge }
                  ])
              })
            )

            it.live("count a private Team's Task a release leaves out, once its work may have shipped there", () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const automatic = yield* run(deliveringTeam('auto'))
                const hidden = yield* run(deliveringTeam('gated'))
                const repoBindingId = `${id}-repo`
                const listed = yield* run(shippedTask(automatic))
                const left = yield* run(shippedTask(hidden))
                const release = yield* run(workQuestion(driven.missionId, { teamId: automatic }))
                const set = yield* run(workQuestion(driven.missionId, { teamId: automatic }))
                const releaseScope = { missionId: driven.missionId, tasks: [{ id: listed }] }

                yield* run(
                  withDb(db =>
                    Effect.gen(function* () {
                      yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, hidden))
                      yield* db
                        .update(tasks)
                        .set({ missionId: driven.missionId, repoBindingId })
                        .where(inArray(tasks.id, [listed, left]))
                    })
                  )
                )
                yield* giveInput(release.work.id, { releaseScope }, { repoBindingId })
                yield* giveInput(set.work.id, {
                  repositories: [{ repoBindingId, repository: 'acme/platform', releaseScope }]
                })

                const own = { delivery: 'auto', releaseTrigger: onMerge }
                const inSet = { ...own, repository: 'acme/platform' }

                expect(yield* settingsRead(driven.childLease, release.question.id)).toEqual([own])
                expect(yield* settingsRead(driven.childLease, set.question.id)).toEqual([own, inSet])

                yield* run(withDb(db => db.update(tasks).set({ stateCategory: 'completed' }).where(eq(tasks.id, left))))

                expect(yield* settingsRead(driven.childLease, release.question.id)).toEqual([
                  own,
                  { ...own, delivery: 'gated' }
                ])
                expect(yield* settingsRead(driven.childLease, set.question.id)).toEqual([
                  own,
                  inSet,
                  { ...inSet, delivery: 'gated' }
                ])
              })
            )

            it.live("are the Set's Team's for a repository the Workspace owns that lists no Task", () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const automatic = yield* run(deliveringTeam('auto'))
                const set = yield* run(workQuestion(driven.missionId, { teamId: automatic }))
                const repoBindingId = `${id}-repo`

                yield* run(
                  withDb(db => db.update(repoBindings).set({ teamId: null }).where(eq(repoBindings.id, repoBindingId)))
                )
                yield* giveInput(set.work.id, { repositories: [{ repoBindingId, repository: 'acme/platform' }] })

                expect(yield* settingsRead(driven.childLease, set.question.id)).toEqual([
                  { delivery: 'auto', releaseTrigger: onMerge },
                  { delivery: 'auto', releaseTrigger: onMerge, repository: 'acme/platform' }
                ])
              })
            )

            it.live('come with whether the Run is a rollback', () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const { work, question } = yield* run(workQuestion(driven.missionId))

                const rollback = run(
                  withStore(store => store.pmQuestionGrounds(driven.childLease, { questionId: question.id }))
                ).pipe(Effect.map(grounds => grounds.run.rollback))

                expect(yield* rollback).toBeUndefined()
                yield* giveInput(work.id, { tag: 'v1.3.0', rollback: true })
                expect(yield* rollback).toBe(true)
              })
            )
          })

          it.live.each([
            ['guard/take-away', ['Deploy anyway', "Don't deploy"], "Don't deploy"],
            ['released/ship', ['Release', 'Not now'], 'Not now']
          ] as const)(
            'still takes the default of %s, once handed on, when nobody answers',
            ([step, options, declines]) =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const work = yield* run(admitWith({ missionId: driven.missionId }))
                const lease = leaseOf(yield* run(claimRun(work.id)))

                const question = yield* run(
                  withStore(store =>
                    store.putQuestion(lease, {
                      step,
                      prompt: 'Go on?',
                      options: [...options],
                      default: declines,
                      timeoutMillis: 3_600_000,
                      deferredName: `ask/${step}`
                    })
                  )
                )

                yield* run(
                  withStore(store =>
                    store.handOn(driven.childLease, {
                      questionId: question.id,
                      kind: 'irreversible',
                      recommendation: declines,
                      reason: "A person's to decide."
                    })
                  )
                )

                const dueAt = Date.parse(question.defaultAt ?? '')

                yield* run(withStore(store => store.answerDueDefaults(toDate(dueAt + 1_000))))

                expect((yield* run(withStore(store => store.journal(work.id)))).deferreds).toEqual({
                  [`ask/${step}`]: journalSuccess(declines)
                })
              })
          )

          it.live(
            'passes the turn to whom it would have gone, and hands one on, keeping handed_on_by_run_id after the PM restarts',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const lease = driven.childLease
                const passed = yield* run(workQuestion(driven.missionId))

                const refusal = 'Passed: Kitman refused its answer: answer_not_accepted: Expected a number'

                const passedQuestion = yield* run(
                  withStore(store => store.passTurn(lease, { questionId: passed.question.id, reason: refusal }))
                )

                expect(passedQuestion).toMatchObject({
                  pmTurn: 'ended',
                  pmPassed: { reason: refusal }
                })
                expect(yield* run(questionRow(passed.question.id))).toMatchObject({
                  pmTurn: 'ended',
                  pmKind: null,
                  pmReason: refusal
                })
                expect(yield* waiting(passed.work.id)).toEqual([['user-1', 'question_waiting', false]])
                expect(yield* waitingReasons(passed.work.id)).toEqual([refusal])

                const passAgainError = yield* run(
                  Effect.flip(
                    withStore(store => store.passTurn(lease, { questionId: passed.question.id, reason: 'Again.' }))
                  )
                )

                expect(passAgainError).toMatchObject({
                  code: 'pm_turn_not_open',
                  message: expect.stringContaining(refusal)
                })
                expect(
                  yield* failure(
                    withStore(store =>
                      store.answerQuestion({
                        questionId: passed.question.id,
                        value: 'Narrow',
                        answeredByUserId: 'user-1',
                        byAgent: true,
                        idempotencyKey: 'delegated'
                      })
                    )
                  )
                ).toBe('pm_turn_open')

                const handed = yield* run(workQuestion(driven.missionId))

                const handedOn = yield* run(
                  withStore(store =>
                    store.handOn(lease, {
                      questionId: handed.question.id,
                      kind: 'mission_scope',
                      recommendation: 'Narrow',
                      reason: 'Two weeks saved.'
                    })
                  )
                )

                expect(handedOn).toMatchObject({
                  status: 'open',
                  pmTurn: 'ended',
                  pm: {
                    kind: 'mission_scope',
                    recommendation: 'Narrow',
                    reason: 'Two weeks saved.',
                    handedOnByRunId: driven.child.id
                  },
                  responderPolicy: { eligibleMemberIds: [lead, 'user-1'] }
                })
                expect(yield* waiting(handed.work.id)).toEqual([[lead, 'question_waiting', false]])

                yield* run(withStore(store => store.stop(driven.pm.id, 'Abandoned: the PM was turned off', 'user-1')))

                const again = yield* run(admitWith({ visionId: driven.visionId }))

                yield* run(
                  withDb(db =>
                    Effect.gen(function* () {
                      yield* db.insert(pmRuns).values({
                        runId: again.id,
                        workspaceId,
                        visionId: driven.visionId,
                        startedBy: 'user-1',
                        idempotencyKey: again.id
                      })
                      yield* db.update(visions).set({ pmRunId: again.id }).where(eq(visions.id, driven.visionId))
                    })
                  )
                )

                expect(yield* run(questionRow(handed.question.id))).toMatchObject({
                  handedOnByRunId: driven.child.id,
                  pmKind: 'mission_scope'
                })
                expect(yield* waiting(handed.work.id)).toEqual([[lead, 'question_waiting', false]])
              })
          )

          it.live(
            'lets the addressee of an answered pmAsk or handed-on Question rate and re-rate it theirs to decide, and refuses anyone else and a work Question',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission(undefined, { leasePm: true }))
                const pmRunLease = driven.pmRunLease

                expect(pmRunLease).toBeDefined()

                if (pmRunLease === undefined) return

                const asked = yield* run(openPm(pmRunLease, driven.missionId))
                const handed = yield* run(workQuestion(driven.missionId))

                yield* run(
                  withStore(store =>
                    store.handOn(driven.childLease, {
                      questionId: handed.question.id,
                      kind: 'mission_scope',
                      recommendation: 'Narrow',
                      reason: 'Two weeks saved.'
                    })
                  )
                )

                const rate = (questionId: string, userId: string, mine: boolean) =>
                  withStore(store => store.rateQuestion({ questionId, userId, mine }))

                expect(yield* failure(rate(asked.questionId, lead, true))).toBe('question_not_answered')

                for (const questionId of [asked.questionId, handed.question.id])
                  yield* run(
                    withStore(store =>
                      store.answerQuestion({
                        questionId,
                        value: 'Narrow',
                        answeredByUserId: lead,
                        idempotencyKey: createId()
                      })
                    )
                  )

                const ratingsOf = (person: string) =>
                  run(
                    Effect.flatMap(InboxQueries, inbox =>
                      inbox.items({ workspaceId, userId: UserId.make(person), filter: 'inbox' })
                    )
                  ).pipe(
                    Effect.map(items =>
                      items.flatMap(item =>
                        item.notifications.some(notice => notice.kind === 'question_rating') &&
                        [asked.runId, handed.work.id].includes(item.subject.id)
                          ? [[item.subject.id, item.action]]
                          : []
                      )
                    )
                  )

                const toRate = [
                  [asked.runId, undefined],
                  [handed.work.id, undefined]
                ]

                expect(yield* ratingsOf(lead)).toEqual(expect.arrayContaining(toRate))
                expect(yield* ratingsOf('user-1')).toEqual([])
                expect(yield* waiting(handed.work.id)).toEqual([[lead, 'question_waiting', true]])

                for (const questionId of [asked.questionId, handed.question.id]) {
                  expect((yield* run(rate(questionId, lead, true))).pm).toMatchObject({ mine: true })
                  expect((yield* run(rate(questionId, lead, false))).pm).toMatchObject({ mine: false })
                  expect((yield* run(questionRow(questionId)))?.pmRatedMine).toBe(false)
                  expect(yield* failure(rate(questionId, visionOwner, true))).toBe('question_rating_not_addressee')
                  expect(yield* failure(rate(questionId, 'user-1', true))).toBe('question_rating_not_addressee')
                }

                expect(yield* ratingsOf(lead)).toHaveLength(toRate.length)

                const work = yield* run(admitWith({ missionId }))
                const workLease = leaseOf(yield* run(claimRun(work.id)))

                const plain = yield* run(
                  withStore(store =>
                    store.putQuestion(workLease, {
                      step: 'deploy',
                      prompt: 'Deploy now?',
                      options: ['Yes', 'No'],
                      recommended: 'Yes',
                      recommendationReason: 'Checks passed.',
                      deferredName: 'ask/deploy',
                      to: lead
                    })
                  )
                )

                yield* run(
                  withStore(store =>
                    store.answerQuestion({
                      questionId: plain.id,
                      value: 'Yes',
                      answeredByUserId: lead,
                      idempotencyKey: createId()
                    })
                  )
                )

                expect(yield* failure(rate(plain.id, lead, true))).toBe('question_not_pm_interruption')
                expect((yield* run(questionRow(plain.id)))?.pmRatedMine).toBeNull()
                expect((yield* noticesOf(work.id)).map(([, kind]) => kind)).not.toContain('question_rating')
              })
          )

          it.live(
            "hands on a Child Run's Question to its Mission's lead though the Child Run names no Mission of its own",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const work = yield* run(admitWith({ missionId: driven.missionId }))
                const nested = yield* run(admitWith({}))

                yield* run(withDb(db => db.update(runs).set({ parentRunId: work.id }).where(eq(runs.id, nested.id))))

                const nestedLease = yield* pmLease(nested.id)

                const asked = yield* run(
                  withStore(store => store.putQuestion(nestedLease, { ...scopeQuestion, deferredName: 'ask/scope' }))
                )

                expect(asked.pmTurn).toBe('open')

                const handedOn = yield* run(
                  withStore(store =>
                    store.handOn(driven.childLease, {
                      questionId: asked.id,
                      kind: 'mission_scope',
                      recommendation: 'Narrow',
                      reason: 'Two weeks saved.'
                    })
                  )
                )

                expect(handedOn.responderPolicy.eligibleMemberIds[0]).toBe(lead)
                expect(yield* waiting(nested.id)).toEqual([[lead, 'question_waiting', false]])
              })
          )

          it.live(
            "ends a PM's turn the PM leaves unanswered past its limit, telling the addressee, and a person then answers",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const { work, question } = yield* run(workQuestion(driven.missionId))

                expect(question.pmTurn).toBe('open')
                expect(yield* waiting(work.id)).toEqual([])

                yield* run(readAfter(driven.childLease, 0, { types: [runQuestionAskedEvent] }))
                const readAt = (yield* run(questionRow(question.id)))?.pmTurnReadAt

                expect(readAt).toBeInstanceOf(Date)

                // The shortest of the turns found open in production, with the PM still running.
                const tenHoursLater = toDate((readAt?.getTime() ?? 0) + 10 * 60 * 60_000)

                yield* run(withStore(store => store.answerDueDefaults(tenHoursLater)))

                const lapseReason = `The PM did not decide it within ${pmTurnLimitMillis / 60_000} minutes of reading it`

                expect(yield* run(questionRow(question.id))).toMatchObject({
                  pmTurn: 'ended',
                  pmReason: lapseReason
                })
                expect(yield* run(RunService.use(service => service.getQuestion(question.id)))).toMatchObject({
                  pmTurn: 'ended',
                  pmPassed: { reason: lapseReason, lapsedAt: tenHoursLater.toISOString() }
                })
                expect(yield* waiting(work.id)).toEqual([['user-1', 'question_waiting', false]])
                expect(yield* waitingReasons(work.id)).toEqual([lapseReason])

                const answered = yield* run(
                  withStore(store =>
                    store.answerQuestion({
                      questionId: question.id,
                      value: 'Keep',
                      answeredByUserId: 'user-1',
                      idempotencyKey: `person:${question.id}`
                    })
                  )
                )

                expect(answered).toMatchObject({ status: 'answered', answer: { value: 'Keep' } })
              })
          )

          it.live(
            'keeps the turn on a Question asked while the PM was busy past its limit, so the PM answers it once it reads run.question_asked',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const { work, question } = yield* run(workQuestion(driven.missionId))

                expect(question.pmTurn).toBe('open')

                // The PM is busy on another decision longer than a turn's limit, and has not read the Question's Event.
                const busyUntil = toDate(Date.parse(question.createdAt) + pmTurnLimitMillis + 5 * 60_000)

                yield* run(withStore(store => store.answerDueDefaults(busyUntil)))

                const asked = yield* run(readAfter(driven.childLease, 0, { types: [runQuestionAskedEvent] }))

                expect(asked.events.map(event => event.data.questionId)).toContain(question.id)

                const answered = yield* run(
                  withStore(store =>
                    store.pmAnswer(driven.childLease, {
                      questionId: question.id,
                      value: 'Narrow',
                      reason: 'Two weeks saved.'
                    })
                  )
                )

                expect(answered).toMatchObject({ status: 'answered', answer: { value: 'Narrow' } })
                expect(yield* waiting(work.id)).toEqual([])
              })
          )

          it.live(
            'ends the turns a pm-mission Child Run holds as the PM releases its Mission, telling each addressee',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission(undefined, { leasePm: true }))
                const { work, question } = yield* run(workQuestion(driven.missionId))
                const lease = driven.pmRunLease

                expect(yield* waiting(work.id)).toEqual([])
                expect(lease).toBeDefined()

                if (lease === undefined) return

                expect(
                  yield* run(
                    withStore(store =>
                      store.releaseMissionPm(lease, { missionId: driven.missionId, childRunId: driven.child.id })
                    )
                  )
                ).toEqual({ released: true })
                expect((yield* run(questionRow(question.id)))?.pmTurn).toBe('ended')
                expect((yield* run(questionRow(question.id)))?.pmReason).toBe('The PM released the Mission')
                expect(yield* run(RunService.use(service => service.getQuestion(question.id)))).toMatchObject({
                  pmTurn: 'ended',
                  pmPassed: { reason: 'The PM released the Mission' }
                })
                expect(yield* waiting(work.id)).toEqual([['user-1', 'question_waiting', false]])
                expect(yield* waitingReasons(work.id)).toEqual(['The PM released the Mission'])
              })
          )

          it.live(
            "opens a PM turn on an agent's mid-Step Question (askFromStep), keeps it unread while the PM is busy past its limit, and lets the PM answer once it reads run.question_asked",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const secret = `${id}-pm-step-secret`
                const work = yield* run(admitWith({ missionId: driven.missionId }))
                const workLease = leaseOf(yield* run(claimRun(work.id)))

                yield* run(launchStep(workLease, 'implement'))
                yield* run(withStore(store => store.suspend(workLease)))
                const claimed = yield* run(claimStepOf(work.id))

                const credential = mintStepCredential(secret, {
                  stepAttemptId: claimed.attempt.id,
                  leaseId: claimed.unit.leaseId ?? '',
                  fencingToken: claimed.unit.fencingToken ?? ''
                })

                const asked = yield* run(
                  RunService.use(service =>
                    service.askFromStep === undefined
                      ? Effect.die('askFromStep is not available')
                      : service.askFromStep({
                          attemptId: claimed.attempt.id,
                          credential,
                          secret,
                          prompt: 'Which retry rule should the handler use?',
                          options: ['Exponential backoff', 'Fixed delay'],
                          recommended: 'Exponential backoff',
                          recommendationReason: 'Avoids thundering herds.'
                        })
                  )
                )

                expect(asked.pmTurn).toBe('open')
                expect(yield* run(questionRow(asked.id))).toMatchObject({
                  pmTurn: 'open',
                  pmTurnRunId: driven.child.id,
                  pmTurnReadAt: null
                })
                expect(yield* waiting(work.id)).toEqual([])

                // The PM is busy longer than a turn's limit before reading run.question_asked.
                const busyUntil = toDate(Date.parse(asked.createdAt) + pmTurnLimitMillis + 5 * 60_000)

                yield* run(withStore(store => store.answerDueDefaults(busyUntil)))
                expect((yield* run(questionRow(asked.id)))?.pmTurn).toBe('open')

                const eventsBatch = yield* run(readAfter(driven.childLease, 0, { types: [runQuestionAskedEvent] }))

                expect(eventsBatch.events.map(event => event.data.questionId)).toContain(asked.id)
                expect((yield* run(questionRow(asked.id)))?.pmTurnReadAt).toBeInstanceOf(Date)

                const answered = yield* run(
                  withStore(store =>
                    store.pmAnswer(driven.childLease, {
                      questionId: asked.id,
                      value: 'Exponential backoff',
                      reason: 'Matches our retry policy.'
                    })
                  )
                )

                expect(answered).toMatchObject({
                  status: 'answered',
                  pmTurn: 'ended',
                  pmAnswer: { answeredByRunId: driven.child.id, reason: 'Matches our retry policy.' },
                  answer: { value: 'Exponential backoff', answeredByAgent: 'pm' }
                })
                expect(yield* waiting(work.id)).toEqual([])

                // A human-only agent Question opens no PM turn and notifies the addressee immediately.
                const humanOnly = yield* run(
                  RunService.use(service =>
                    service.askFromStep === undefined
                      ? Effect.die('askFromStep is not available')
                      : service.askFromStep({
                          attemptId: claimed.attempt.id,
                          credential,
                          secret,
                          prompt: 'Approve production cutover?',
                          options: ['Approve', 'Hold'],
                          recommended: 'Hold',
                          recommendationReason: 'Human sign-off required.',
                          humanOnly: true
                        })
                  )
                )

                expect(humanOnly.pmTurn).toBeUndefined()
                expect(yield* waiting(work.id)).toEqual([['user-1', 'question_waiting', false]])
              })
          )

          /** Has the Run's agent running a Step, from which it asks Questions and submits its Output. */
          const askingStep = (runId: string, lease: ProgramLease) =>
            Effect.gen(function* () {
              const secret = `${id}-pm-own-step-secret`

              yield* run(launchStep(lease, 'shape'))
              yield* run(withStore(store => store.suspend(lease)))
              const claimed = yield* run(claimStepOf(runId))

              const step = {
                attemptId: claimed.attempt.id,
                credential: mintStepCredential(secret, {
                  stepAttemptId: claimed.attempt.id,
                  leaseId: claimed.unit.leaseId ?? '',
                  fencingToken: claimed.unit.fencingToken ?? ''
                }),
                secret
              }

              const ask = (question: StepQuestion) =>
                run(
                  RunService.use(
                    service =>
                      service.askFromStep?.({ ...step, ...question }) ?? Effect.die('askFromStep is not available')
                  )
                )

              const submitInvalid = run(
                RunService.use(
                  service =>
                    service.submitStepOutput?.({ ...step, output: {} }) ??
                    Effect.die('submitStepOutput is not available')
                )
              )

              return {
                ask: ask({
                  prompt: 'Which failures matter most?',
                  options: ['The failing deploys', 'The flaky checks'],
                  freeText: true,
                  recommended: 'The failing deploys',
                  recommendationReason: 'They hold back every release.'
                }),
                askForInformation: ask({
                  prompt: 'What is the deploy secret called?',
                  informationOnly: true,
                  recommendationReason: 'Only a person knows its name.'
                }),
                /** Submits invalid Outputs until Kitman puts its own Question about them. */
                refuseOutputs: Effect.gen(function* () {
                  yield* run(
                    RunService.use(
                      service =>
                        service.recordStepBrief?.({
                          attemptId: step.attemptId,
                          brief: {
                            stepAttemptId: step.attemptId,
                            harness: 'pi',
                            prompt: 'Shape',
                            outputSchema: {
                              type: 'object',
                              required: ['summary'],
                              properties: { summary: { type: 'string' } }
                            }
                          }
                        }) ?? Effect.die('recordStepBrief is not available')
                    )
                  )
                  expect(yield* submitInvalid).toMatchObject({ status: 'rejected' })
                  expect(yield* submitInvalid).toMatchObject({ status: 'parked' })
                }),
                read: (questionId: string) =>
                  run(
                    RunService.use(
                      service =>
                        service.stepQuestion?.({ ...step, questionId }) ?? Effect.die('stepQuestion is not available')
                    )
                  )
              }
            })

          /** Has a Schedule, not a person, start the Run. */
          const unattend = (runId: string) =>
            withDb(db =>
              db
                .update(runs)
                .set({ triggerJson: sql`jsonb_set(${runs.triggerJson}, '{event}', '"schedule.due"')` })
                .where(eq(runs.id, runId))
            )

          const interruptionsOf = (visionId: string) =>
            run(
              withStore(store => store.showPm({ workspaceId, subject: { kind: 'vision', id: visionId } })).pipe(
                Effect.map(shown => shown.interruptions)
              )
            )

          it.live(
            'counts a Question a PM Run or its Child Run asks from its own Step as a PM interruption the person who answered it rates, but not one the PM answered for a work Run',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission(undefined, { leasePm: true }))
                const pmRunLease = driven.pmRunLease

                if (pmRunLease === undefined) return yield* Effect.die('the PM Run was not leased')

                const words = 'Fix the failing deploys first, then the flaky checks.'
                const interruptions = interruptionsOf(driven.visionId)

                const answeredFromStep = (runId: string, lease: ProgramLease) =>
                  Effect.gen(function* () {
                    const step = yield* askingStep(runId, lease)
                    const asked = yield* step.ask

                    yield* run(
                      withStore(store =>
                        store.answerQuestion({
                          questionId: asked.id,
                          value: words,
                          answeredByUserId: lead,
                          idempotencyKey: createId()
                        })
                      )
                    )

                    expect((yield* step.read(asked.id)).answer).toMatchObject({ value: words, answeredByUserId: lead })
                    expect((yield* noticesOf(runId)).filter(([, kind]) => kind === 'question_rating')).toEqual([
                      [lead, 'question_rating', false]
                    ])

                    return asked.id
                  })

                const work = yield* run(workQuestion(driven.missionId))

                yield* run(
                  withStore(store =>
                    store.pmAnswer(driven.childLease, {
                      questionId: work.question.id,
                      value: 'Narrow',
                      reason: 'Saved carts can wait.'
                    })
                  )
                )
                expect(yield* interruptions).toEqual({ asked: 0, rated: 0, mine: 0 })

                const fromPmRun = yield* answeredFromStep(driven.pm.id, pmRunLease)
                const fromChildRun = yield* answeredFromStep(driven.child.id, driven.childLease)

                expect(yield* interruptions).toEqual({ asked: 2, rated: 0, mine: 0 })

                expect(
                  yield* failure(
                    withStore(store => store.rateQuestion({ questionId: fromPmRun, userId: 'user-1', mine: true }))
                  )
                ).toBe('question_rating_not_addressee')

                yield* run(withStore(store => store.rateQuestion({ questionId: fromPmRun, userId: lead, mine: true })))
                yield* run(
                  withStore(store => store.rateQuestion({ questionId: fromChildRun, userId: lead, mine: false }))
                )
                expect(yield* interruptions).toEqual({ asked: 2, rated: 2, mine: 1 })
              })
          )

          it.live(
            'counts a Question a PM asks again from its Step once, and none whose default is taken with nobody asked',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission(undefined, { leasePm: true }))
                const pmRunLease = driven.pmRunLease

                if (pmRunLease === undefined) return yield* Effect.die('the PM Run was not leased')

                const attended = yield* askingStep(driven.child.id, driven.childLease)
                const replaced = yield* attended.ask

                yield* attended.ask
                expect((yield* attended.read(replaced.id)).status).toBe('cancelled')
                expect(yield* interruptionsOf(driven.visionId)).toEqual({ asked: 1, rated: 0, mine: 0 })

                yield* run(unattend(driven.pm.id))
                const unattended = yield* askingStep(driven.pm.id, pmRunLease)

                expect((yield* unattended.ask).answer).toMatchObject({ value: 'The failing deploys', byDefault: true })
                expect(yield* interruptionsOf(driven.visionId)).toEqual({ asked: 1, rated: 0, mine: 0 })
              })
          )

          it.live('keeps a Question that reached a person counted when one that counts for nothing replaces it', () =>
            Effect.gen(function* () {
              yield* run(seedSubjects)
              yield* run(seedPeople)
              const driven = yield* run(drivenMission(undefined, { leasePm: true }))
              const pmRunLease = driven.pmRunLease

              if (pmRunLease === undefined) return yield* Effect.die('the PM Run was not leased')

              const refused = yield* askingStep(driven.child.id, driven.childLease)
              const askedBeforeRefusal = yield* refused.ask

              yield* refused.refuseOutputs
              expect((yield* refused.read(askedBeforeRefusal.id)).status).toBe('cancelled')
              expect(yield* interruptionsOf(driven.visionId)).toEqual({ asked: 1, rated: 0, mine: 0 })

              yield* run(unattend(driven.pm.id))
              const unattended = yield* askingStep(driven.pm.id, pmRunLease)
              const waited = yield* unattended.askForInformation

              expect(waited.status).toBe('open')
              expect((yield* unattended.ask).answer).toMatchObject({ byDefault: true })
              expect((yield* unattended.read(waited.id)).status).toBe('cancelled')
              expect(yield* interruptionsOf(driven.visionId)).toEqual({ asked: 2, rated: 0, mine: 0 })
            })
          )

          it.live(
            "counts neither Kitman's own Question about a PM Step's refused Outputs nor a work Run's agent's",
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())

                yield* (yield* askingStep(driven.child.id, driven.childLease)).refuseOutputs
                expect(yield* interruptionsOf(driven.visionId)).toEqual({ asked: 0, rated: 0, mine: 0 })

                const work = yield* run(admitWith({ missionId: driven.missionId }))
                const asked = yield* (yield* askingStep(work.id, leaseOf(yield* run(claimRun(work.id))))).ask

                yield* run(
                  withStore(store =>
                    store.answerQuestion({
                      questionId: asked.id,
                      value: 'The flaky checks',
                      answeredByUserId: lead,
                      idempotencyKey: createId()
                    })
                  )
                )
                expect(asked.askedByPm).toBeUndefined()
                expect(
                  yield* failure(
                    withStore(store => store.rateQuestion({ questionId: asked.id, userId: lead, mine: true }))
                  )
                ).toBe('question_not_pm_interruption')
                expect(yield* interruptionsOf(driven.visionId)).toEqual({ asked: 0, rated: 0, mine: 0 })
              })
          )

          it.live(
            'opens a PM turn on a Step Question parked by submitStepOutput after two refused Outputs in a driven Mission',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const secret = `${id}-pm-output-secret`
                const work = yield* run(admitWith({ missionId: driven.missionId }))
                const workLease = leaseOf(yield* run(claimRun(work.id)))

                yield* run(launchStep(workLease, 'implement'))
                yield* run(withStore(store => store.suspend(workLease)))
                const claimed = yield* run(claimStepOf(work.id))

                const credential = mintStepCredential(secret, {
                  stepAttemptId: claimed.attempt.id,
                  leaseId: claimed.unit.leaseId ?? '',
                  fencingToken: claimed.unit.fencingToken ?? ''
                })

                yield* run(
                  RunService.use(
                    service =>
                      service.recordStepBrief?.({
                        attemptId: claimed.attempt.id,
                        brief: {
                          stepAttemptId: claimed.attempt.id,
                          harness: 'pi',
                          prompt: 'Implement',
                          outputSchema: {
                            type: 'object',
                            required: ['summary'],
                            properties: { summary: { type: 'string' } }
                          }
                        }
                      }) ?? Effect.die('recordStepBrief is not available')
                  )
                )

                const submitInvalid = () =>
                  run(
                    RunService.use(service =>
                      service.submitStepOutput === undefined
                        ? Effect.die('submitStepOutput is not available')
                        : service.submitStepOutput({
                            attemptId: claimed.attempt.id,
                            credential,
                            secret,
                            output: {}
                          })
                    )
                  )

                expect(yield* submitInvalid()).toMatchObject({ status: 'rejected' })
                const parked = yield* submitInvalid()

                expect(parked).toMatchObject({ status: 'parked', question: { pmTurn: 'open' } })

                if (parked.status !== 'parked') return

                expect(yield* run(questionRow(parked.question.id))).toMatchObject({
                  pmTurn: 'open',
                  pmTurnRunId: driven.child.id,
                  pmTurnReadAt: null
                })
                expect(yield* waiting(work.id)).toEqual([])

                yield* run(readAfter(driven.childLease, 0, { types: [runQuestionAskedEvent] }))
                expect((yield* run(questionRow(parked.question.id)))?.pmTurnReadAt).toBeInstanceOf(Date)

                const answered = yield* run(
                  withStore(store =>
                    store.pmAnswer(driven.childLease, {
                      questionId: parked.question.id,
                      value: 'Include the required summary field and resubmit.',
                      reason: 'Standard schema repair.'
                    })
                  )
                )

                expect(answered).toMatchObject({ status: 'answered', pmTurn: 'ended' })
              })
          )

          it.live(
            'marks read PM turns in its own transaction ordered by Question id without holding Event waits, and orders askFromStep and answerQuestion locks',
            () =>
              Effect.gen(function* () {
                yield* run(seedSubjects)
                yield* run(seedPeople)
                const driven = yield* run(drivenMission())
                const first = yield* run(workQuestion(driven.missionId))
                const second = yield* run(workQuestion(driven.missionId))

                const [lowId, highId] =
                  first.question.id < second.question.id
                    ? [first.question.id, second.question.id]
                    : [second.question.id, first.question.id]

                const questionLock = (questionId: string) => (tx: Transaction) =>
                  tx.select({ id: questions.id }).from(questions).where(eq(questions.id, questionId)).for('update')

                const readWithWait = withStore(store =>
                  store.readEvents(driven.childLease, {
                    step: 'events',
                    types: [runQuestionAskedEvent],
                    after: 0,
                    wait: {
                      deferredName: 'next_events/events',
                      until: toDate(wallClockMillis() + 600_000)
                    }
                  })
                )

                // startReadPmTurnsIn locks questions in ascending id order, matching endPmTurnsHeldByIn / endLapsedPmTurnsIn.
                yield* heldWhile(questionLock(lowId), questionLock(highId), run(readWithWait))

                expect((yield* run(questionRow(lowId)))?.pmTurnReadAt).toBeInstanceOf(Date)
                expect((yield* run(questionRow(highId)))?.pmTurnReadAt).toBeInstanceOf(Date)

                // readEvents marks read PM turns after releasing Event waits, so holding a Question then taking Event waits never deadlocks.
                const third = yield* run(workQuestion(driven.missionId))

                yield* heldWhile(questionLock(third.question.id), eventWaitsLock, run(readWithWait))
                expect((yield* run(questionRow(third.question.id)))?.pmTurnReadAt).toBeInstanceOf(Date)

                // answerQuestion on an openQuestion takes Event waits before the asking Run and Question.
                const openWork = yield* run(admitWith({ missionId: driven.missionId }))
                const openLease = leaseOf(yield* run(claimRun(openWork.id)))
                const opened = yield* run(withStore(store => store.openQuestion(openLease, 'scope', scopeQuestion)))

                yield* heldWhile(
                  eventWaitsLock,
                  runLock(openWork.id),
                  run(
                    withStore(store =>
                      store.answerQuestion({
                        questionId: opened.questionId,
                        value: 'Narrow',
                        answeredByUserId: 'user-1',
                        idempotencyKey: `lock-order:${opened.questionId}`
                      })
                    )
                  )
                )

                // askFromStep in a driven Mission takes Event waits before locking the pm-mission Child Run.
                const secret = `${id}-pm-lock-secret`
                const stepWork = yield* run(admitWith({ missionId: driven.missionId }))
                const stepWorkLease = leaseOf(yield* run(claimRun(stepWork.id)))

                yield* run(launchStep(stepWorkLease, 'implement'))
                yield* run(withStore(store => store.suspend(stepWorkLease)))
                const claimed = yield* run(claimStepOf(stepWork.id))

                const credential = mintStepCredential(secret, {
                  stepAttemptId: claimed.attempt.id,
                  leaseId: claimed.unit.leaseId ?? '',
                  fencingToken: claimed.unit.fencingToken ?? ''
                })

                const stepAsked = yield* heldWhile(
                  eventWaitsLock,
                  runLock(driven.child.id),
                  run(
                    RunService.use(service =>
                      service.askFromStep === undefined
                        ? Effect.die('askFromStep is not available')
                        : service.askFromStep({
                            attemptId: claimed.attempt.id,
                            credential,
                            secret,
                            prompt: 'Which scope for step?',
                            options: ['Narrow', 'Keep'],
                            recommended: 'Narrow',
                            recommendationReason: 'Faster.'
                          })
                    )
                  )
                )

                expect(stepAsked.pmTurn).toBe('open')
              })
          )
        })
      })

      describe('recoverRun', () => {
        const reason = 'The PM recovered this Run: nothing was moving it'
        const person = { actorType: 'human' as const, actorId: 'user-1' }

        /** A Run of the Mission whose program suspended with nothing open, so Kitman reported it idle. */
        const idleOf = (runId: string) =>
          Effect.flatMap(claimRun(runId), claimed => withStore(store => store.suspend(leaseOf(claimed))))

        /** The Mission's driving Child Run of a PM of its Vision, leased. */
        const drivingPm = Effect.gen(function* () {
          const { child } = yield* earlierPm

          yield* withDb(db => db.update(missions).set({ pmChildRunId: child.id }).where(eq(missions.id, missionId)))

          return { child, lease: leaseOf(yield* claimRun(child.id)) }
        })

        const recoverWith = (lease: ProgramLease, runId: string, of = missionId) =>
          withStore(store => store.recoverRun(lease, { missionId: of, runId, reason }))

        it.live('lets the PM stop a Run that is idle now, and leaves one that settled or moves again', () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const idle = yield* run(admitWith({ missionId }))

            yield* run(idleOf(idle.id))

            const { lease } = yield* run(drivingPm)

            const stop = (runId: string, of = missionId) =>
              withStore(store => store.stopIdleRun(lease, { missionId: of, runId, reason: 'Nothing moves it' }))

            expect(yield* run(stop(idle.id))).toEqual({ outcome: 'stopped' })
            expect(yield* run(stop(idle.id))).toEqual({ outcome: 'settled' })
            expect(
              yield* run(
                withDb(db =>
                  db.select({ status: runs.status, reason: runs.failureSummary }).from(runs).where(eq(runs.id, idle.id))
                )
              )
            ).toEqual([{ status: 'canceled', reason: 'Nothing moves it' }])

            const moving = yield* run(admitWith({ missionId }))

            expect(yield* run(stop(moving.id))).toEqual({ outcome: 'moving' })
            expect(yield* failure(stop(moving.id, `${missionId}-other`))).toBe('not_found')
          })
        )

        it.live(
          'recovers an idle Run of the Mission once as its driving Child Run, and a later PM reads that from the Run record',
          () =>
            Effect.gen(function* () {
              yield* run(seedSubjects)
              const target = yield* run(admitWith({ missionId }))

              yield* run(idleOf(target.id))

              const first = yield* run(drivingPm)

              expect(yield* run(recoverWith(first.lease, target.id))).toEqual({ outcome: 'recovered' })
              // A run.idle read late, after the recovery left the Run moving, is not handed on.
              expect(yield* run(recoverWith(first.lease, target.id))).toEqual({ outcome: 'not_idle' })
              expect(
                yield* run(
                  withDb(db =>
                    db
                      .select({ actor: runEvents.actorJson, data: runEvents.dataJson })
                      .from(runEvents)
                      .where(and(eq(runEvents.streamId, target.id), eq(runEvents.type, 'run.recovered')))
                  )
                )
              ).toEqual([
                {
                  actor: { actorType: 'agent', actorId: `run:${first.child.id}` },
                  data: { type: 'run.recovered', value: { reason } }
                }
              ])

              yield* run(idleOf(target.id))

              // A restarted PM drives the Mission with a new Child Run.
              const restarted = yield* run(drivingPm)

              expect(yield* run(recoverWith(restarted.lease, target.id))).toEqual({ outcome: 'already_recovered' })
              expect(yield* failure(recoverWith(first.lease, target.id))).toBe('not_the_pm')
            })
        )

        it.live(
          'says not_idle for a Run occupied since, paused or closed, and counts neither a person nor another Run recovering it',
          () =>
            Effect.gen(function* () {
              yield* run(seedSubjects)
              const occupied = yield* run(admitWith({ missionId }))
              const closed = yield* run(admitWith({ missionId }))
              const paused = yield* run(admitWith({ missionId }))
              const byPerson = yield* run(admitWith({ missionId }))
              const byStranger = yield* run(admitWith({ missionId }))
              const stranger = yield* run(admitWith({ missionId }))

              for (const target of [occupied, closed, paused, byPerson, byStranger]) yield* run(idleOf(target.id))

              const pm = yield* run(drivingPm)

              yield* run(
                withDb(db =>
                  db
                    .update(runs)
                    .set({
                      latestClosureJson: {
                        kind: 'abandoned',
                        closedByUserId: 'user-1',
                        closedAt: '2026-12-10T10:00:00.000Z'
                      }
                    })
                    .where(eq(runs.id, closed.id))
                )
              )
              yield* run(withOperations(operations => operations.pause(paused.id, person)))
              yield* run(
                withOperations(operations =>
                  operations.recover({ runId: byPerson.id, reason, actor: person, authorize: () => Effect.void })
                )
              )
              yield* run(idleOf(byPerson.id))
              yield* run(
                withOperations(operations =>
                  operations.recover({
                    runId: byStranger.id,
                    reason,
                    actor: { actorType: 'agent', actorId: `run:${stranger.id}` },
                    authorize: () => Effect.void
                  })
                )
              )
              yield* run(idleOf(byStranger.id))
              // Offered last: claiming a Work Unit in this suite suspends the ones it passes over.
              yield* run(
                withDb(db =>
                  db.transaction(tx => Effect.flatMap(currentDate, now => offerResume(tx, occupied.id, now)))
                )
              )

              expect(yield* run(recoverWith(pm.lease, occupied.id))).toEqual({ outcome: 'not_idle' })
              expect(yield* run(recoverWith(pm.lease, closed.id))).toEqual({ outcome: 'not_idle' })
              expect(yield* run(recoverWith(pm.lease, paused.id))).toEqual({ outcome: 'not_idle' })
              expect(yield* run(recoverWith(pm.lease, byPerson.id))).toEqual({ outcome: 'recovered' })
              expect(yield* run(recoverWith(pm.lease, byStranger.id))).toEqual({ outcome: 'recovered' })
            })
        )

        it.live(
          'refuses a Run of another Mission, and one in a private Team its Delivery Owner cannot see, as not found',
          () =>
            Effect.gen(function* () {
              yield* run(seedSubjects)
              const recoverHidden = `${id}-recover-hidden-${createId()}`

              yield* run(
                withDb(db =>
                  Effect.gen(function* () {
                    yield* seedTeam(db, { workspaceId, teamId: recoverHidden, key: 'RCH' })
                    yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, recoverHidden))
                  })
                )
              )

              const hidden = yield* run(admitWith({ missionId }))
              const elsewhere = yield* run(admitWith({ missionId: otherMissionId }))

              yield* run(withDb(db => db.update(runs).set({ teamId: recoverHidden }).where(eq(runs.id, hidden.id))))

              for (const target of [hidden, elsewhere]) yield* run(idleOf(target.id))

              const pm = yield* run(drivingPm)

              expect(yield* failure(recoverWith(pm.lease, hidden.id))).toBe('not_found')
              expect(yield* failure(recoverWith(pm.lease, elsewhere.id))).toBe('not_found')
            })
        )
      })

      it.live('records run.question_asked as a Question opens in a Run started for a Mission', () =>
        Effect.gen(function* () {
          yield* run(seedSubjects)
          const reader = yield* run(readerAt)
          const asking = yield* run(admitWith({ missionId }))
          const lease = leaseOf(yield* run(claimRun(asking.id)))

          const question = yield* run(
            withStore(store =>
              store.putQuestion(lease, { step: 'scope', prompt: 'Which scope?', deferredName: 'ask/scope' })
            )
          )

          yield* run(
            withStore(store =>
              store.putQuestion(lease, { step: 'scope', prompt: 'Which scope?', deferredName: 'ask/scope' })
            )
          )

          const batch = yield* run(
            readAfter(reader.lease, reader.cursor, { types: [runQuestionAskedEvent], correlate: { missionId } })
          )

          expect(batch.events.map(event => event.data)).toEqual([
            {
              runId: asking.id,
              loop: asking.loopId,
              questionId: question.id,
              name: 'scope',
              humanOnly: false,
              missionId,
              visionId
            }
          ])
        })
      )

      it.live('records run.question_asked with humanOnly true for an approval', () =>
        Effect.gen(function* () {
          yield* run(seedSubjects)
          const reader = yield* run(readerAt)
          const asking = yield* run(admitWith({ missionId }))
          const lease = leaseOf(yield* run(claimRun(asking.id)))

          const approval = yield* run(
            withStore(store =>
              store.putQuestion(lease, {
                step: 'approve-check',
                prompt: 'Approve the verification "lint"?',
                options: ['Approve', 'Reject'],
                recommended: 'Approve',
                recommendationReason: 'It proves the work.',
                humanOnly: true,
                deferredName: 'ask/approve-check'
              })
            )
          )

          const batch = yield* run(
            readAfter(reader.lease, reader.cursor, { types: [runQuestionAskedEvent], correlate: { missionId } })
          )

          expect(batch.events.map(event => event.data)).toEqual([
            {
              runId: asking.id,
              loop: asking.loopId,
              questionId: approval.id,
              name: 'approve-check',
              humanOnly: true,
              missionId,
              visionId
            }
          ])
        })
      )

      it.live("records a Vision-only Run's Events with its Vision alone, and none for a Run in neither", () =>
        Effect.gen(function* () {
          yield* run(seedSubjects)
          const reader = yield* run(readerAt)
          const forVision = yield* run(admitWith({ visionId }))
          const forNothing = yield* run(admitWith({}))

          yield* run(failAtImplement(forVision.id))
          yield* run(failAtImplement(forNothing.id))

          const batch = yield* run(readAfter(reader.lease, reader.cursor, { types: [runFailedEvent] }))

          const ours = batch.events.filter(
            event => event.data.runId === forVision.id || event.data.runId === forNothing.id
          )

          expect(
            ours.map(event => ({
              correlation: event.correlation,
              runId: event.data.runId,
              missionId: event.data.missionId
            }))
          ).toEqual([{ correlation: { visionId }, runId: forVision.id, missionId: undefined }])
        })
      )

      it.live(
        "skips run.failed of a Run in a Team its reader's Delivery Owner cannot read, though its Mission is public",
        () =>
          Effect.gen(function* () {
            yield* run(seedSubjects)
            const privateTeamId = `${id}-run-events-private`

            yield* run(
              withDb(db =>
                Effect.gen(function* () {
                  yield* seedTeam(db, { workspaceId, teamId: privateTeamId, key: 'REP' })
                  yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
                })
              )
            )

            const reader = yield* run(readerAt)
            const hidden = yield* run(admitWith({ missionId }))
            const shown = yield* run(admitWith({ missionId }))

            yield* run(withDb(db => db.update(runs).set({ teamId: privateTeamId }).where(eq(runs.id, hidden.id))))
            yield* run(failAtImplement(hidden.id))
            yield* run(failAtImplement(shown.id))

            const batch = yield* run(
              readAfter(reader.lease, reader.cursor, { types: [runFailedEvent], correlate: { missionId } })
            )

            expect(batch.events.map(event => event.data.runId)).toEqual([shown.id])
          })
      )
    })
  })
})

const activeWorkUnits = (runId: string) =>
  withDb(db =>
    db
      .select({ id: workUnits.id })
      .from(workUnits)
      .where(and(eq(workUnits.runId, runId), eq(workUnits.kind, 'orchestration'), eq(workUnits.status, 'active')))
  ).pipe(Effect.map(rows => rows.length))

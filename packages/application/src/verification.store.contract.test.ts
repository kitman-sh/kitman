import * as BunServices from '@effect/platform-bun/BunServices'
import type { ApprovedCheck, BuildArchitecture, ResourcePool } from '@kitman/core'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import {
  checkTests,
  CommandResult,
  type CommandSpec,
  commandTextLimit,
  createId,
  JournalStepFailed,
  decodeJournalExit,
  journalSuccess,
  redactSecretValues,
  gateProofHours,
  testFilesCheck,
  type ProfileChecks,
  missingDirectoryOutput,
  storableTestId,
  testDigest,
  type TreeEvidence,
  type VerificationEvidence
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  changeRequests,
  members,
  notifications,
  organizations,
  releases,
  teamMembers,
  teams,
  repoBindings,
  users,
  runFiles,
  runJournalDeferreds,
  runnerLosses,
  runnerReplicas,
  runners,
  runBoundaries,
  runs,
  questions,
  runVerifications,
  stepAttempts,
  verificationEvidence,
  workUnits
} from '@kitman/db'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { asc, and, eq, sql } from 'drizzle-orm'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Cause from 'effect/Cause'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Path from 'effect/Path'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import { KitmanDb, KitmanDbLive } from './db'
import { approveUnchangedDeployFiles, UnchangedDeployFiles } from './deploy-approvals.test-support'
import { storeEventIn } from './event.service'
import { stepFailedChecks } from './step-checks'
import { InboxQueries } from '@kitman/tasks/application'
import { UserId } from '@kitman/tasks/domain'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { ApplicationError } from './errors'
import { makeLocalObjectStorage, ObjectStorage } from './object-storage'
import {
  ProgramRunStore,
  ProgramRunStoreLive,
  type ClaimedOrchestration,
  type ProgramLease,
  type VerificationClaim
} from './program-run.store'
import { runBaseRevisionIn } from './program-run/agent-steps'
import { offeredVerification } from './program-run/verifications'
import {
  repositoryProfileChecks,
  repositoryProfileChecksAt,
  repositoryProfileChecksOn
} from './repository-profile-checks'
import { RunFileStore, runFileStoreLayer, type RunFileScope } from './run-file.store'
import { RunOperations, RunOperationsLive } from './run-operations'
import { servedRepository } from './step-checkpoints'
import { deployedLoop } from './deployed-loop.test-support'
import { SecretStore } from './secret.store'
import { makeWorkspaceStorage, WorkspaceStorage } from './workspace-storage'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `verification-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const runnerId = `${id}-runner`

const replica = `${id}-replica`

const repoBindingId = `${id}-repo`

/** A repository with no checks. */
const bareRepoBindingId = `${id}-bare-repo`

const loopSlug = `${id}-verifier`

const digest = digestSha256(`${id}:verifier`, 'hex')

const commanderSlug = `${id}-commander`

const commanderDigest = digestSha256(`${id}:commander`, 'hex')

const writerSlug = `${id}-command-writer`

const writerDigest = digestSha256(`${id}:command-writer`, 'hex')

/** A Secret value the Run's redactor knows, shorter than its marker. */
const apiToken = 'tk-9q7z'

/** A repository whose approved set holds a command beside a check. */
const commandRepoBindingId = `${id}-command-repo`

const unverifiedSlug = `${id}-unverified`

const unverifiedDigest = digestSha256(`${id}:unverified`, 'hex')

const human = { actorType: 'human' as const, actorId: 'user-1' }

/** The checks of the base branch's `kitman.config.ts` a Runner reads for this repository. */
const repositoryProfile: ProfileChecks = {
  file: 'kitman.config.ts',
  checks: ['lint', 'test', 'typecheck'].map(name => ({ name, command: `bun run ${name}` }))
}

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
    name: 'Verifying runner',
    status: 'active',
    capabilitiesJson: {
      harnesses: [],
      configWriters: [],
      sandboxBackends: [],
      deliveryTools: [],
      bun: { available: true },
      secretProviderTypes: [],
      resourceLimits: {}
    },
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runnerReplicas).values({
    id: replica,
    workspaceId,
    runnerId,
    name: replica,
    status: 'active',
    healthStatus: 'healthy',
    drainState: 'accepting',
    capacityJson: {},
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(repoBindings).values({
    id: repoBindingId,
    workspaceId,
    teamId,
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: `acme-${id}`,
    name: 'platform',
    defaultTargetBranch: 'main',
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(repoBindings).values({
    id: bareRepoBindingId,
    workspaceId,
    teamId,
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: `acme-${id}`,
    name: 'bare',
    defaultTargetBranch: 'main',
    createdAt: now,
    updatedAt: now
  })

  yield* deployedLoop({
    workspaceId,
    digest,
    loopSlug,
    manifest: {
      id: loopSlug,
      capabilities: ['verify', 'measure', 'ask', 'publish_release', 'merge_change_request', 'read_change_request'],
      checkout: 'write'
    },
    bundle: 'verifier'
  })
  yield* db.insert(repoBindings).values({
    id: commandRepoBindingId,
    workspaceId,
    teamId,
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: `acme-${id}`,
    name: 'commands',
    defaultTargetBranch: 'main',
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(releases).values({
    id: `${id}-release`,
    workspaceId,
    teamId,
    repoBindingId: commandRepoBindingId,
    tag: 'v1.2.0',
    version: '1.2.0',
    prerelease: false,
    revision: 'c'.repeat(40),
    source: 'forge',
    publishedAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* deployedLoop({
    workspaceId,
    digest: commanderDigest,
    loopSlug: commanderSlug,
    manifest: { id: commanderSlug, capabilities: ['run_command', 'verify'], checkout: 'read' },
    bundle: 'commander'
  })
  yield* deployedLoop({
    workspaceId,
    digest: writerDigest,
    loopSlug: writerSlug,
    manifest: { id: writerSlug, capabilities: ['run_command'], checkout: 'write' },
    bundle: 'command-writer'
  })
  yield* deployedLoop({
    workspaceId,
    digest: unverifiedDigest,
    loopSlug: unverifiedSlug,
    manifest: { id: unverifiedSlug, capabilities: ['ask'], checkout: 'none' },
    bundle: 'unverified'
  })
})

const tree = (name: string) => digestSha256(`${id}:${name}`, 'hex').slice(0, 40)

const localStorage = Layer.effect(ObjectStorage)(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-check-files-' })

    return makeLocalObjectStorage(fs, yield* Path.Path, { baseUrl: 'http://localhost:3000', rootDir, maxBytes: 1024 })
  })
).pipe(Layer.provide(BunServices.layer))

contract('Evidence against Postgres', () => {
  const client = scratchDatabase('verification-store')
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))

  // SAFETY: test double; the stores here read only the Run's redactor.
  const secretStore = Layer.succeed(SecretStore, {
    redactor: () => Effect.succeed(redactSecretValues([['API_TOKEN', apiToken]])),
    redactorIn: () => Effect.succeed(redactSecretValues([['API_TOKEN', apiToken]]))
  } as never)

  const files = runFileStoreLayer({ maxFileBytes: 1024, maxFilesPerRun: 200 }).pipe(
    Layer.provide(Layer.merge(localStorage, Layer.succeed(WorkspaceStorage)(makeWorkspaceStorage(1024 ** 2))))
  )

  const runtime = ManagedRuntime.make(
    Layer.provideMerge(
      Layer.merge(RunOperationsLive, files),
      Layer.provideMerge(ProgramRunStoreLive, Layer.mergeAll(database, secretStore, UnchangedDeployFiles))
    )
  )

  type Services = ProgramRunStore | RunOperations | RunFileStore | KitmanDb | InboxQueries

  const run = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

  const failure = <A>(effect: Effect.Effect<A, Error, Services>) =>
    run(Effect.flip(effect)).pipe(Effect.map(error => (error instanceof ApplicationError ? error.code : error.message)))

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => runtime.dispose())

  const leaseOf = (claimed: ClaimedOrchestration): ProgramLease => ({
    workUnitId: claimed.id,
    leaseOwnerId: claimed.lease.leaseOwnerId,
    runnerReplicaId: claimed.lease.runnerReplicaId,
    leaseId: claimed.lease.leaseId,
    attempt: claimed.lease.attempt,
    fencingToken: claimed.lease.fencingToken,
    capacitySlot: claimed.lease.capacitySlot
  })

  const verificationLease = (claimed: VerificationClaim): ProgramLease => ({
    workUnitId: claimed.verification.id,
    leaseOwnerId: runnerId,
    runnerReplicaId: replica,
    leaseId: claimed.unit.leaseId ?? '',
    attempt: claimed.verification.attempt,
    fencingToken: claimed.unit.fencingToken ?? '',
    capacitySlot: 'slot-1'
  })

  /** Admits a Run of `loop` and claims its orchestration lease. */
  const orchestrate = (
    loop = loopSlug,
    input: { readonly repoBindingId: string; readonly branch?: string } = { repoBindingId }
  ) =>
    Effect.gen(function* () {
      const store = yield* ProgramRunStore

      const admitted = yield* store.admit({
        workspaceId,
        teamId,
        loop,
        input,
        actor: human,
        requestedByUserId: 'user-1'
      })

      for (let tries = 0; tries < 20; tries++) {
        const claimed = yield* store.claimOrchestration({
          workspaceId,
          teamIds: [teamId],
          runnerId,
          runnerReplicaId: replica,
          capacitySlot: 'slot-1',
          idempotencyKey: createId(),
          leaseDurationSeconds: 60
        })

        if (claimed === undefined) break

        if (claimed.runId === admitted.id) return { run: admitted, lease: leaseOf(claimed) }
        yield* store.suspend(leaseOf(claimed))
      }

      return yield* Effect.die(`no orchestration for ${admitted.id}`)
    })

  const claimVerificationAs = (
    measures: boolean,
    resolves = true,
    deploys = true,
    personalOwnerUserId?: string,
    readsVersions = true,
    compares = true,
    readsProfiles = true,
    isolates = true
  ) =>
    Effect.gen(function* () {
      const store = yield* ProgramRunStore

      const claimFrom = (pool: ResourcePool) =>
        store.claimVerification({
          workspaceId,
          pool,
          teamIds: [teamId],
          runnerId,
          runnerReplicaId: replica,
          capacitySlot: 'slot-1',
          idempotencyKey: createId(),
          leaseDurationSeconds: 60,
          measures,
          resolves,
          deploys,
          readsVersions,
          compares,
          readsProfiles,
          isolates,
          ...(personalOwnerUserId === undefined ? undefined : { personalOwnerUserId })
        })

      // Whatever pool it waits in: checks are compute work, and a Step that only reads the repository is io work.
      return (yield* claimFrom('compute')) ?? (yield* claimFrom('io'))
    })

  const claimVerification = claimVerificationAs(true)

  const resolvedFromProfile = (lease: ProgramLease) =>
    run(Effect.flatMap(ProgramRunStore, store => store.resolveChecks(lease, repositoryProfile)))

  /** Claims the Run's verification and asks Kitman for its checks, as its Runner does once it has read the base's Profile. */
  const resolvedChecksOf = (runId: string, profile?: ProfileChecks) =>
    Effect.gen(function* () {
      let claimed = yield* claimVerification

      while (claimed !== undefined && claimed.verification.runId !== runId) {
        const leftover = claimed
        yield* Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover)))
        claimed = yield* claimVerification
      }

      if (claimed === undefined) return yield* Effect.die('no verification claimed')
      const found = claimed

      return yield* Effect.flatMap(ProgramRunStore, store => store.resolveChecks(verificationLease(found), profile))
    })

  const evidence = (revision: string, treeId: string, checks: TreeEvidence['checks']): TreeEvidence => ({
    revision,
    tree: treeId,
    checks
  })

  // The head skips a test the baseline ran, adds one it skips, and shares the baseline's skip of a third.
  const baselineTests = checkTests([
    '<testcase classname="s.test.ts" name="decodes the path"/><testcase classname="s.test.ts" name="needs root"><skipped/></testcase>'
  ])

  const headTests = checkTests([
    [
      '<testcase classname="s.test.ts" name="decodes the path"><skipped/></testcase>',
      '<testcase classname="s.test.ts" name="needs root"><skipped/></testcase>',
      '<testcase classname="d.test.ts" name="starts a container"><skipped/></testcase>'
    ].join('')
  ])

  const passed = (name: string, command = `bun run ${name}`) => ({
    name,
    command,
    status: 'passed' as const,
    exitCode: 0,
    durationMs: 12,
    outputTail: 'ok'
  })

  const failed = (name: string, command = `bun run ${name}`) => ({
    name,
    command,
    status: 'failed' as const,
    exitCode: 1,
    durationMs: 12,
    outputTail: 'FAIL'
  })

  it.live(
    "a verify Step is a Work Unit any Runner may claim, with the checks it names of the base branch's Profile",
    () =>
      Effect.gen(function* () {
        const { run: admitted, lease } = yield* run(orchestrate())

        const started = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.startVerification(lease, {
              step: 'verify-head',
              deferredName: 'verify/verify-head',
              revision: 'abc123',
              checks: ['test', 'lint']
            })
          )
        )

        const again = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.startVerification(lease, {
              step: 'verify-head',
              deferredName: 'verify/verify-head',
              revision: 'abc123'
            })
          )
        )

        expect(again).toEqual(started)

        const claimed = yield* run(claimVerification)

        expect(claimed?.verification).toMatchObject({
          id: started.verificationId,
          runId: admitted.id,
          revision: 'abc123',
          checksJson: []
        })
        expect(claimed?.repoBinding.id).toBe(repoBindingId)
        expect(claimed?.baselineBranch).toBeNull()
        expect(yield* run(Effect.flatMap(ProgramRunStore, store => store.waiting(admitted.id)))).toContainEqual({
          kind: 'verification',
          name: 'verify-head',
          verificationId: started.verificationId
        })

        if (claimed === undefined) return

        expect(yield* resolvedFromProfile(verificationLease(claimed))).toEqual({
          checks: [
            { name: 'lint', command: 'bun run lint' },
            { name: 'test', command: 'bun run test' }
          ]
        })

        const heartbeat = (held: ProgramLease) =>
          Effect.flatMap(ProgramRunStore, store => store.heartbeatVerification(held))

        expect(yield* run(heartbeat(verificationLease(claimed)))).toEqual({ settled: false })
        // A fenced-out lease renews nothing.
        expect(yield* failure(heartbeat({ ...verificationLease(claimed), fencingToken: '0' }))).toBe('stale_lease')
      })
  )

  it.live('resumes a failed Run while its verification is locked, taking the verification and then the Run', () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate())

      const { verificationId } = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, {
            step: 'gone',
            deferredName: 'compare/gone',
            compare: { base: 'origin/main', head: 'origin/gone' }
          })
        )
      )

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.all([
            db.update(runVerifications).set({ status: 'failed' }).where(eq(runVerifications.id, verificationId)),
            db.update(workUnits).set({ status: 'failed' }).where(eq(workUnits.id, verificationId))
          ])
        )
      )
      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.finish(lease, { status: 'failed', failureSummary: 'Step gone failed' })
        )
      )

      const holderPid = yield* Deferred.make<number>()
      const resumeWaits = yield* Deferred.make<void>()
      const ofRun = eq(runs.id, admitted.id)

      const holding = yield* Effect.forkChild(
        run(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const [backend] = yield* tx
                  .select({ pid: sql<number>`pg_backend_pid()` })
                  .from(runVerifications)
                  .where(eq(runVerifications.id, verificationId))
                  .for('update')

                yield* Deferred.succeed(holderPid, backend?.pid ?? 0)
                yield* Deferred.await(resumeWaits)
                yield* tx.execute(sql`set local lock_timeout = '500ms'`)
                yield* tx.select({ id: runs.id }).from(runs).where(ofRun).for('no key update')
              })
            )
          )
        )
      )

      const pid = yield* Deferred.await(holderPid)

      const resuming = yield* Effect.forkChild(
        run(Effect.flatMap(RunOperations, operations => operations.resume(admitted.id)))
      )

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({
              blocked: sql<boolean>`exists (select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid)))`
            })
            .from(runs)
            .where(ofRun)
        )
      ).pipe(Effect.repeat({ until: ([row]) => row?.blocked === true, schedule: Schedule.spaced('20 millis') }))
      yield* Deferred.succeed(resumeWaits, undefined)

      yield* Fiber.join(holding)
      yield* Fiber.join(resuming)
    })
  )

  it.live('stops a Run while its verification settles, each taking the verification and then the Run', () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate())

      const { verificationId } = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, {
            step: 'verify',
            deferredName: 'verify/verify',
            revision: 'head-1',
            checks: ['test']
          })
        )
      )

      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))
      const settlerPid = yield* Deferred.make<number>()
      const stopWaits = yield* Deferred.make<void>()
      const ofRun = eq(runs.id, admitted.id)

      // What a settling verification does: lock it, then its Run.
      const settling = yield* Effect.forkChild(
        run(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const [backend] = yield* tx
                  .select({ pid: sql<number>`pg_backend_pid()` })
                  .from(runVerifications)
                  .where(eq(runVerifications.id, verificationId))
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
      const stopping = yield* Effect.forkChild(run(Effect.flatMap(ProgramRunStore, store => store.stop(admitted.id))))

      yield* run(
        Effect.flatMap(KitmanDb, db =>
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
    })
  )

  it.live('offers a verification again however often its Runners stop, outside its attempts', () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate())

      const { verificationId } = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, {
            step: 'verify',
            deferredName: 'verify/verify',
            revision: 'abc123',
            checks: ['test']
          })
        )
      )

      // Each claim's 60 s lease ran out before the next, as one whose Runner stopped responding.
      const claimLost = (minutesAgo: number) =>
        Effect.flatMap(ProgramRunStore, store =>
          store.claimVerification({
            workspaceId,
            pool: 'compute',
            teamIds: [teamId],
            runnerId,
            runnerReplicaId: replica,
            capacitySlot: 'slot-1',
            idempotencyKey: createId(),
            leaseDurationSeconds: 60,
            readsProfiles: true,
            now: toDate(wallClockMillis() - minutesAgo * 60_000)
          })
        )

      const attempts = []

      for (const minutesAgo of [30, 20, 10]) attempts.push((yield* run(claimLost(minutesAgo)))?.verification.attempt)

      expect(attempts).toEqual([1, 2, 3])
      expect((yield* run(claimVerification))?.verification.attempt).toBe(4)
      expect(yield* run(lossesOf(verificationId))).toEqual([runnerId, runnerId, runnerId])
      yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(admitted.id)))
    })
  )

  it.live('fails a verification that three different Runners stopped responding in, as it may be what stops them', () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate())

      const { verificationId } = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, {
            step: 'verify',
            deferredName: 'verify/verify',
            revision: 'abc123',
            checks: ['test']
          })
        )
      )

      const claimOn = (runner: string, minutesAgo: number) =>
        Effect.flatMap(ProgramRunStore, store =>
          store.claimVerification({
            workspaceId,
            pool: 'compute',
            teamIds: [teamId],
            runnerId: runner,
            runnerReplicaId: replica,
            capacitySlot: 'slot-1',
            idempotencyKey: createId(),
            leaseDurationSeconds: 60,
            readsProfiles: true,
            now: toDate(wallClockMillis() - minutesAgo * 60_000)
          })
        )

      // Each claim's 60 s lease ran out before the next; the last finds the third Runner lost too.
      expect((yield* run(claimOn(runnerId, 30)))?.verification.attempt).toBe(1)
      expect((yield* run(claimOn(`${runnerId}-second`, 20)))?.verification.attempt).toBe(2)
      expect((yield* run(claimOn(`${runnerId}-third`, 10)))?.verification.attempt).toBe(3)
      expect(yield* run(claimOn(runnerId, 0))).toBeUndefined()

      expect(yield* run(verificationOf(verificationId))).toMatchObject({
        status: 'failed',
        failureSummary:
          'The Runner running this attempt stopped responding, on 3 different Runners, so the Step may be what stops them'
      })
      expect((yield* run(workUnitOf(verificationId)))?.status).toBe('failed')
      yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(admitted.id)))
    })
  )

  it.live('measures with no checks against the base branch head, and resolves the Step with the samples', () =>
    Effect.gen(function* () {
      const plan = {
        command: 'bun bench.ts',
        metrics: [{ name: 'wall_ms', direction: 'lower', role: 'primary' }]
      } as const

      const unverified = yield* run(orchestrate(unverifiedSlug))

      expect(
        yield* failure(
          Effect.flatMap(ProgramRunStore, store =>
            store.startVerification(unverified.lease, {
              step: 'measure',
              deferredName: 'measure/measure',
              measure: { plan, samples: 3, calibrate: true }
            })
          )
        )
      ).toBe('capability_denied')

      const { run: admitted, lease } = yield* run(orchestrate())

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, {
            step: 'measure',
            deferredName: 'measure/measure',
            revision: 'head-m',
            measure: { plan, samples: 3, calibrate: true }
          })
        )
      )
      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

      // A Runner from before measures is never offered one: it would read it as a verification with no checks.
      const offeredToOld: string[] = []

      for (let old = yield* run(claimVerificationAs(false)); old !== undefined && offeredToOld.length < 20;) {
        offeredToOld.push(old.verification.runId)
        const leftover = old
        yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
        old = yield* run(claimVerificationAs(false))
      }

      expect(offeredToOld).not.toContain(admitted.id)

      let claimed = yield* run(claimVerification)

      while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
        const leftover = claimed
        yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
        claimed = yield* run(claimVerification)
      }

      if (claimed === undefined) return yield* Effect.die('no verification claimed')
      const verifying = verificationLease(claimed)

      expect(claimed.verification.measureJson).toEqual({ plan, samples: 3, calibrate: true, base: 'origin/main' })

      const head = { revision: 'head-m', tree: tree('head-m'), checks: [] }

      expect(
        yield* failure(
          Effect.flatMap(ProgramRunStore, store =>
            store.completeVerification(verifying, { status: 'completed', evidence: { head } })
          )
        )
      ).toBe('evidence_missing')

      const measurement = { base: [{ wall_ms: 100 }], head: [{ wall_ms: 80 }], baseAgain: [{ wall_ms: 101 }] }

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.completeVerification(verifying, { status: 'completed', evidence: { head, measurement } })
        )
      )

      const [resolved] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select()
            .from(runJournalDeferreds)
            .where(and(eq(runJournalDeferreds.runId, admitted.id), eq(runJournalDeferreds.name, 'measure/measure')))
        )
      )

      expect(yield* Effect.orDie(decodeJournalExit(resolved?.exitJson ?? null))).toEqual(Exit.succeed(measurement))
    })
  )

  it.live('resolves revisions to commits on a Runner that resolves, and settles the Step with them', () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate())
      const revisions = ['origin/main', 'head-r']

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, { step: 'pin', deferredName: 'resolve/pin', resolve: { revisions } })
        )
      )
      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.recordActivity(lease, { name: 'resolve/pin', attempt: 1, exit: journalSuccess(null) })
        )
      )
      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

      const drawn = run(
        Effect.flatMap(RunOperations, operations =>
          Effect.map(operations.show(admitted.id), ({ graph }) =>
            graph.columns.flat().map(node => [node.name, node.status, node.endedAt !== undefined])
          )
        )
      )

      expect(yield* drawn).toEqual([['resolve/pin', 'queued', false]])

      // A Runner from before resolves is never offered one: it would run it as a verification with no checks.
      const offeredToOld: string[] = []

      for (let old = yield* run(claimVerificationAs(true, false)); old !== undefined && offeredToOld.length < 20;) {
        offeredToOld.push(old.verification.runId)
        const leftover = old
        yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
        old = yield* run(claimVerificationAs(true, false))
      }

      expect(offeredToOld).not.toContain(admitted.id)

      let claimed = yield* run(claimVerification)

      while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
        const leftover = claimed
        yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
        claimed = yield* run(claimVerification)
      }

      if (claimed === undefined) return yield* Effect.die('no verification claimed')
      const resolving = verificationLease(claimed)

      expect(yield* drawn).toEqual([['resolve/pin', 'running', false]])
      expect(claimed.verification.resolveJson).toEqual({ revisions })
      expect(claimed.verification.checksJson).toEqual([])

      const head = { revision: 'a'.repeat(40), tree: tree('main'), checks: [] }

      expect(
        yield* failure(
          Effect.flatMap(ProgramRunStore, store =>
            store.completeVerification(resolving, {
              status: 'completed',
              evidence: { head, resolved: { commits: ['a'.repeat(40)] } }
            })
          )
        )
      ).toBe('evidence_missing')

      const resolved = { commits: ['a'.repeat(40), 'b'.repeat(40)] }

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.completeVerification(resolving, { status: 'completed', evidence: { head, resolved } })
        )
      )

      const [settled] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select()
            .from(runJournalDeferreds)
            .where(and(eq(runJournalDeferreds.runId, admitted.id), eq(runJournalDeferreds.name, 'resolve/pin')))
        )
      )

      expect(yield* Effect.orDie(decodeJournalExit(settled?.exitJson ?? null))).toEqual(Exit.succeed(resolved))
      expect(yield* drawn).toEqual([['resolve/pin', 'succeeded', true]])
    })
  )

  it.live('compares revisions on a Runner that compares, and settles the Step with the ChangeRequests found', () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate())
      const compare = { base: 'v1.2.0', head: 'origin/main' }
      const merged = 'c'.repeat(40)
      const pushed = 'd'.repeat(40)
      const changeRequestId = `${id}-compared-cr`
      const now = toDate(wallClockMillis())

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.insert(changeRequests).values({
            id: changeRequestId,
            workspaceId,
            teamId,
            repoBindingId,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: `acme-${id}`,
            repositoryName: 'platform',
            providerRepositoryId: `acme-${id}/platform`,
            url: `https://gitlab.com/acme-${id}/platform/-/merge_requests/7`,
            externalId: '7',
            title: 'Compared change',
            sourceBranch: 'compared',
            targetBranch: 'main',
            status: 'merged',
            mergeRevision: merged,
            lastObservedAt: now,
            createdByActorType: 'agent',
            createdByActorId: 'run:conductor',
            createdAt: now,
            updatedAt: now
          })
        )
      )

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, { step: 'contents', deferredName: 'compare/contents', compare })
        )
      )
      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

      // A Runner from before compare is never offered one: it would run it as a verification with no checks.
      const offeredToOld: string[] = []
      const claimOld = claimVerificationAs(true, true, true, undefined, true, false)

      for (let old = yield* run(claimOld); old !== undefined && offeredToOld.length < 20;) {
        offeredToOld.push(old.verification.runId)
        const leftover = old
        yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
        old = yield* run(claimOld)
      }

      expect(offeredToOld).not.toContain(admitted.id)

      let claimed = yield* run(claimVerification)

      while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
        const leftover = claimed
        yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
        claimed = yield* run(claimVerification)
      }

      if (claimed === undefined) return yield* Effect.die('no verification claimed')
      const comparing = verificationLease(claimed)

      expect(claimed.verification.compareJson).toEqual(compare)
      expect(claimed.verification.checksJson).toEqual([])

      const head = { revision: 'a'.repeat(40), tree: tree('main'), checks: [] }

      expect(
        yield* failure(
          Effect.flatMap(ProgramRunStore, store =>
            store.completeVerification(comparing, { status: 'completed', evidence: { head } })
          )
        )
      ).toBe('evidence_missing')

      const history = {
        base: 'b'.repeat(40),
        head: pushed,
        mergeBase: 'b'.repeat(40),
        ahead: { commits: [pushed, merged, 'f'.repeat(40)], firstParent: [pushed, merged] },
        behind: { commits: [], firstParent: [] }
      }

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.completeVerification(comparing, { status: 'completed', evidence: { head, history } })
        )
      )

      const [settled] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select()
            .from(runJournalDeferreds)
            .where(and(eq(runJournalDeferreds.runId, admitted.id), eq(runJournalDeferreds.name, 'compare/contents')))
        )
      )

      expect(yield* Effect.orDie(decodeJournalExit(settled?.exitJson ?? null))).toEqual(
        Exit.succeed({
          base: 'b'.repeat(40),
          head: pushed,
          mergeBase: 'b'.repeat(40),
          ahead: {
            commits: 3,
            changeRequests: [
              {
                id: changeRequestId,
                number: '7',
                title: 'Compared change',
                url: `https://gitlab.com/acme-${id}/platform/-/merge_requests/7`,
                mergedAt: now.toISOString(),
                tasks: []
              }
            ],
            unlinked: 1
          },
          behind: { commits: 0, changeRequests: [], unlinked: 0 }
        })
      )
    })
  )

  it.live('settles a buildTrain Step with what its Runner built, for a Loop that may merge', () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate())
      const heads = ['a'.repeat(40), 'b'.repeat(40)]
      const train = { branch: 'kitman/train/main', target: 'main', heads }
      const launch = { step: 'built', deferredName: 'train/built', train }

      yield* run(Effect.flatMap(ProgramRunStore, store => store.startVerification(lease, launch)))
      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

      let claimed = yield* run(claimVerification)

      while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
        const leftover = claimed
        yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
        claimed = yield* run(claimVerification)
      }

      if (claimed === undefined) return yield* Effect.die('no verification claimed')
      const building = verificationLease(claimed)

      expect(claimed.verification.trainJson).toEqual(train)
      expect(claimed.unit.resourceClass).toBe('io')

      const head = { revision: 'd'.repeat(40), tree: tree('train'), checks: [] }

      const complete = (evidence: Parameters<ProgramRunStore['Service']['completeVerification']>[1]) =>
        Effect.flatMap(ProgramRunStore, store => store.completeVerification(building, evidence))

      expect(yield* failure(complete({ status: 'completed', evidence: { head } }))).toBe('evidence_missing')

      const built = {
        target: 'c'.repeat(40),
        revision: head.revision,
        cars: [{ head: 'a'.repeat(40), revision: head.revision }],
        left: [{ head: 'b'.repeat(40), reason: 'conflicts' as const, files: ['shared.txt'] }]
      }

      yield* run(complete({ status: 'completed', evidence: { head, train: built } }))

      const [settled] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select()
            .from(runJournalDeferreds)
            .where(and(eq(runJournalDeferreds.runId, admitted.id), eq(runJournalDeferreds.name, 'train/built')))
        )
      )

      expect(yield* Effect.orDie(decodeJournalExit(settled?.exitJson ?? null))).toEqual(Exit.succeed(built))

      const other = yield* run(orchestrate(commanderSlug))

      expect(
        yield* failure(Effect.flatMap(ProgramRunStore, store => store.startVerification(other.lease, launch)))
      ).toBe('capability_denied')
    })
  )

  it.live(
    'settles a profileChange Step with what a Runner that reads those found, and refuses evidence without it',
    () =>
      Effect.gen(function* () {
        const { run: admitted, lease } = yield* run(orchestrate())
        const profileChange = { base: 'origin/main', head: 'origin/feature' }

        const { verificationId } = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.startVerification(lease, { step: 'checked', deferredName: 'profile_change/checked', profileChange })
          )
        )

        yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

        const claimedBy = (readsProfileChanges: boolean) =>
          run(
            Effect.gen(function* () {
              const store = yield* ProgramRunStore

              const claim = Effect.suspend(() =>
                store.claimVerification({
                  workspaceId,
                  teamIds: [teamId],
                  runnerId,
                  runnerReplicaId: replica,
                  capacitySlot: 'slot-1',
                  idempotencyKey: createId(),
                  pool: 'io',
                  resolves: true,
                  resolveOnly: true,
                  readsProfileChanges
                })
              )

              let claimed = yield* claim

              while (claimed !== undefined && claimed.verification.id !== verificationId) {
                yield* store.releaseVerification(verificationLease(claimed))
                claimed = yield* claim
              }

              return claimed
            })
          )

        expect(yield* claimedBy(false)).toBeUndefined()

        const claimed = yield* claimedBy(true)

        if (claimed === undefined) return yield* Effect.die('no verification claimed')
        expect(claimed.verification.profileChangeJson).toEqual(profileChange)

        const head = { revision: 'b'.repeat(40), tree: tree('main'), checks: [] }

        const found = {
          base: 'a'.repeat(40),
          head: 'b'.repeat(40),
          changed: [{ path: 'network["api.example.com"]', change: 'added' as const }],
          files: ['kitman.config.ts']
        }

        const complete = (evidence: VerificationEvidence) =>
          Effect.flatMap(ProgramRunStore, store =>
            store.completeVerification(verificationLease(claimed), { status: 'completed', evidence })
          )

        expect(yield* failure(complete({ head }))).toBe('evidence_missing')
        yield* run(complete({ head, profileChange: found }))

        const [settled] = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select()
              .from(runJournalDeferreds)
              .where(
                and(eq(runJournalDeferreds.runId, admitted.id), eq(runJournalDeferreds.name, 'profile_change/checked'))
              )
          )
        )

        expect(yield* Effect.orDie(decodeJournalExit(settled?.exitJson ?? null))).toEqual(Exit.succeed(found))
      })
  )

  it.live('fails a compare Step naming the revision that names no commit', () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate())

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, {
            step: 'gone',
            deferredName: 'compare/gone',
            compare: { base: 'origin/main', head: 'origin/gone' }
          })
        )
      )
      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

      let claimed = yield* run(claimVerification)

      while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
        const leftover = claimed
        yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
        claimed = yield* run(claimVerification)
      }

      if (claimed === undefined) return yield* Effect.die('no verification claimed')

      const failureSummary =
        "Cannot compare `origin/main` with `origin/gone` in repo's clone: `origin/gone` names no commit"

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.completeVerification(verificationLease(claimed), { status: 'failed', failureSummary })
        )
      )

      const [settled] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select()
            .from(runJournalDeferreds)
            .where(and(eq(runJournalDeferreds.runId, admitted.id), eq(runJournalDeferreds.name, 'compare/gone')))
        )
      )

      expect(yield* Effect.orDie(decodeJournalExit(settled?.exitJson ?? null))).toEqual(
        Exit.fail(JournalStepFailed.make({ step: 'gone', reason: failureSummary }))
      )
    })
  )

  it.live('offers a verification that failed to a Runner again when its failed Run is resumed', () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate())

      const started = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, {
            step: 'gone',
            deferredName: 'compare/gone',
            compare: { base: 'origin/main', head: 'origin/gone' }
          })
        )
      )

      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

      const claimOwn = Effect.gen(function* () {
        let claimed = yield* run(claimVerification)

        while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
          const leftover = claimed
          yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
          claimed = yield* run(claimVerification)
        }

        return claimed ?? (yield* Effect.die('no verification claimed'))
      })

      const claimed = yield* claimOwn

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.completeVerification(verificationLease(claimed), {
            status: 'failed',
            failureSummary: 'Runner verification failed: git failed (fetch): No space left on device'
          })
        )
      )

      const finishing = yield* run(
        Effect.gen(function* () {
          const store = yield* ProgramRunStore

          for (let tries = 0; tries < 20; tries++) {
            const next = yield* store.claimOrchestration({
              workspaceId,
              teamIds: [teamId],
              runnerId,
              runnerReplicaId: replica,
              capacitySlot: 'slot-1',
              idempotencyKey: createId(),
              leaseDurationSeconds: 60
            })

            if (next === undefined) break

            if (next.runId === admitted.id) return leaseOf(next)
            yield* store.suspend(leaseOf(next))
          }

          return yield* Effect.die(`no orchestration for ${admitted.id}`)
        })
      )

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.finish(finishing, { status: 'failed', failureSummary: 'Step gone failed' })
        )
      )
      yield* run(Effect.flatMap(RunOperations, operations => operations.resume(admitted.id)))

      const deferreds = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({ name: runJournalDeferreds.name })
            .from(runJournalDeferreds)
            .where(and(eq(runJournalDeferreds.runId, admitted.id), eq(runJournalDeferreds.name, 'compare/gone')))
        )
      )

      expect(deferreds).toEqual([])

      const again = yield* claimOwn

      expect(again.verification.id).toBe(started.verificationId)
      expect(again.verification.status).toBe('waiting')
      expect(again.verification.failureSummary).toBeNull()
    })
  )

  it.live('offers no failed deploy to a Runner again when its failed Run is resumed: it runs once for its name', () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate())

      const started = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, { step: 'deploy', deferredName: 'deploy/deploy', deploy: { tag: 'v3.0.1' } })
        )
      )

      // As a deploy that failed after changing what it deploys to, or that a person stopped, leaves it.
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.all([
            db
              .update(runVerifications)
              .set({ status: 'failed', failureSummary: 'The deploy failed' })
              .where(eq(runVerifications.id, started.verificationId)),
            db
              .update(workUnits)
              .set({ status: 'failed', hostCause: 'disk_full', hostRunnerId: runnerId })
              .where(eq(workUnits.id, started.verificationId))
          ])
        )
      )
      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.finish(lease, { status: 'failed', failureSummary: 'Step deploy failed' })
        )
      )
      yield* run(Effect.flatMap(RunOperations, operations => operations.resume(admitted.id)))

      const [deploy] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({ status: runVerifications.status, unit: workUnits.status, hostCause: workUnits.hostCause })
            .from(runVerifications)
            .innerJoin(workUnits, eq(workUnits.id, runVerifications.id))
            .where(eq(runVerifications.id, started.verificationId))
        )
      )

      // Its failure is replayed, no longer as its host's: that may be fixed by now.
      expect(deploy).toEqual({ status: 'failed', unit: 'failed', hostCause: null })
    })
  )

  it.live('reads tags for versions on a Runner that reads them, and settles the Step with what they say', () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate())
      const versions = { revision: 'origin/main', prerelease: 'rc' }

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, { step: 'version', deferredName: 'versions/version', versions })
        )
      )
      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

      // A Runner from before versions is never offered one: it would run it as a verification with no checks.
      const offeredToOld: string[] = []
      const claimOld = claimVerificationAs(true, true, true, undefined, false)

      for (let old = yield* run(claimOld); old !== undefined && offeredToOld.length < 20;) {
        offeredToOld.push(old.verification.runId)
        const leftover = old
        yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
        old = yield* run(claimOld)
      }

      expect(offeredToOld).not.toContain(admitted.id)

      let claimed = yield* run(claimVerification)

      while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
        const leftover = claimed
        yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
        claimed = yield* run(claimVerification)
      }

      if (claimed === undefined) return yield* Effect.die('no verification claimed')
      const reading = verificationLease(claimed)

      expect(claimed.verification.versionsJson).toEqual(versions)
      expect(claimed.verification.checksJson).toEqual([])

      const head = { revision: 'a'.repeat(40), tree: tree('main'), checks: [] }

      expect(
        yield* failure(
          Effect.flatMap(ProgramRunStore, store =>
            store.completeVerification(reading, { status: 'completed', evidence: { head } })
          )
        )
      ).toBe('evidence_missing')

      const read = {
        revision: 'a'.repeat(40),
        previous: { tag: 'v1.2.0', version: '1.2.0', revision: 'b'.repeat(40) },
        next: { major: 'v2.0.0-rc.1', minor: 'v1.3.0-rc.1' },
        taken: { patch: 'v1.2.1' }
      }

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.completeVerification(reading, { status: 'completed', evidence: { head, versions: read } })
        )
      )

      const [settled] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select()
            .from(runJournalDeferreds)
            .where(and(eq(runJournalDeferreds.runId, admitted.id), eq(runJournalDeferreds.name, 'versions/version')))
        )
      )

      expect(yield* Effect.orDie(decodeJournalExit(settled?.exitJson ?? null))).toEqual(Exit.succeed(read))
    })
  )

  it.live(
    "lets any deploying Runner find no script, and has only the Run owner's personal Runner run one it found",
    () =>
      Effect.gen(function* () {
        const { run: admitted, lease } = yield* run(orchestrate())
        const deploy = { tag: 'v2.0.0', previousTag: 'v1.9.0' }

        const startDeploy = (deferredName: string) =>
          run(
            Effect.flatMap(ProgramRunStore, store =>
              store.startVerification(lease, { step: 'run-deploy', deferredName, deploy })
            )
          )

        yield* startDeploy('deploy/run-deploy')
        yield* startDeploy('deploy/other-deploy')
        yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

        /** The Run's deploys a claimant is offered now. */
        const offeredTo = (claimant: {
          readonly deploys: boolean
          readonly personalOwnerUserId?: string
          readonly readsProfiles?: boolean
        }) =>
          Effect.map(
            run(
              Effect.flatMap(KitmanDb, db =>
                db
                  .select({ deferredName: runVerifications.deferredName })
                  .from(workUnits)
                  .innerJoin(runVerifications, eq(runVerifications.id, workUnits.id))
                  .where(
                    and(
                      eq(workUnits.runId, admitted.id),
                      offeredVerification(
                        db,
                        {
                          workspaceId,
                          teamIds: [teamId],
                          runnerId,
                          measures: true,
                          resolves: true,
                          readsProfiles: true,
                          ...claimant
                        },
                        toDate(wallClockMillis())
                      )
                    )
                  )
              )
            ),
            rows => rows.map(row => row.deferredName).sort()
          )

        /** Claims the Run's next deploy, letting go of other Runs' verifications on the way. */
        const claimDeploy = (claim: ReturnType<typeof claimVerificationAs>, deferredName: string) =>
          Effect.gen(function* () {
            let claimed = yield* run(claim)

            while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
              const leftover = claimed
              yield* run(
                Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover)))
              )
              claimed = yield* run(claim)
            }

            if (claimed === undefined) return yield* Effect.die(`${deferredName} was not offered`)
            expect(claimed.verification.deferredName).toBe(deferredName)

            return claimed
          })

        const complete = (claimed: VerificationClaim, evidence: VerificationEvidence) =>
          run(
            Effect.flatMap(ProgramRunStore, store =>
              store.completeVerification(verificationLease(claimed), { status: 'completed', evidence })
            )
          )

        const settled = (deferredName: string) =>
          Effect.gen(function* () {
            const [deferred] = yield* run(
              Effect.flatMap(KitmanDb, db =>
                db
                  .select()
                  .from(runJournalDeferreds)
                  .where(and(eq(runJournalDeferreds.runId, admitted.id), eq(runJournalDeferreds.name, deferredName)))
              )
            )

            return deferred === undefined ? undefined : yield* Effect.orDie(decodeJournalExit(deferred.exitJson))
          })

        const deployNotices = () =>
          run(
            Effect.flatMap(KitmanDb, db =>
              db
                .select({ recipient: notifications.recipientUserId, resolvedAt: notifications.resolvedAt })
                .from(notifications)
                .where(
                  and(
                    eq(notifications.subjectId, admitted.id),
                    eq(notifications.kind, 'no_runner'),
                    eq(notifications.subjectKind, 'run')
                  )
                )
            )
          ).pipe(Effect.map(rows => rows.map(row => [row.recipient, row.resolvedAt !== null])))

        const shared = claimVerificationAs(true, true, true)
        const owners = claimVerificationAs(true, true, true, 'user-1')
        const head = { revision: 'a'.repeat(40), tree: tree('main'), checks: [] }

        // A Runner that does not deploy is offered neither; any that does is offered both, a shared one too.
        expect(yield* offeredTo({ deploys: false, personalOwnerUserId: 'user-1' })).toEqual([])
        // One from before Repository Profiles would run a script the repository's kitman.config.ts does not declare.
        expect(yield* offeredTo({ deploys: true, personalOwnerUserId: 'user-1', readsProfiles: false })).toEqual([])
        expect(yield* offeredTo({ deploys: true })).toEqual(['deploy/other-deploy', 'deploy/run-deploy'])
        expect(yield* offeredTo({ deploys: true, personalOwnerUserId: 'user-2' })).toEqual([
          'deploy/other-deploy',
          'deploy/run-deploy'
        ])

        const nothingFound = yield* claimDeploy(shared, 'deploy/run-deploy')
        expect(nothingFound.runsDeployScript).toBe(false)
        const none = { status: 'none' as const, detail: 'Neither has an executable .kitman/deploy' }
        yield* complete(nothingFound, { head, deployed: none })
        expect(yield* settled('deploy/run-deploy')).toEqual(Exit.succeed(none))

        const found = yield* claimDeploy(shared, 'deploy/other-deploy')
        expect(found.runsDeployScript).toBe(false)
        expect(found.verification.deployJson).toEqual(deploy)
        expect(
          yield* failure(
            Effect.flatMap(ProgramRunStore, store =>
              store.completeVerification(verificationLease(found), { status: 'completed', evidence: { head } })
            )
          )
        ).toBe('evidence_missing')
        yield* complete(found, { head, deployScriptFound: true })
        expect(yield* settled('deploy/other-deploy')).toBeUndefined()
        // No personal Runner of the owner is online, so the owner hears the deploy waits for one.
        expect(yield* deployNotices()).toEqual([['user-1', false]])

        // Found, it waits for the owner's personal Runner: not a shared one or a teammate's.
        expect(yield* offeredTo({ deploys: true })).toEqual([])
        expect(yield* offeredTo({ deploys: true, personalOwnerUserId: 'user-2' })).toEqual([])
        expect(yield* offeredTo({ deploys: true, personalOwnerUserId: 'user-1' })).toEqual(['deploy/other-deploy'])

        const running = yield* claimDeploy(owners, 'deploy/other-deploy')
        expect(running.runsDeployScript).toBe(true)
        expect(yield* deployNotices()).toEqual([['user-1', true]])
        expect(running.verification.attempt).toBe(found.verification.attempt)

        const deployed = { status: 'rolled_back' as const, exitCode: 2, detail: 'verify failed; rolled back to v1.9.0' }
        yield* complete(running, { head, deployed })
        expect(yield* settled('deploy/other-deploy')).toEqual(Exit.succeed(deployed))
      })
  )

  it.live.each([
    { reads: 'reads', profile: true, told: 0 },
    { reads: 'does not read', profile: false, told: 1 }
  ])(
    'tells the Run owner a found deploy waits when their online deploying Runner $reads Repository Profiles: $told',
    ({ profile, told }) =>
      Effect.gen(function* () {
        const { run: admitted, lease } = yield* run(orchestrate())
        const personal = createId()
        const now = toDate(wallClockMillis())

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            Effect.gen(function* () {
              yield* db
                .insert(users)
                .values({ id: 'user-1', name: 'User', email: 'user-1@example.com' })
                .onConflictDoNothing()
              yield* db
                .insert(members)
                .values({ id: `${id}-user-1`, organizationId: workspaceId, userId: 'user-1', createdAt: now })
                .onConflictDoNothing()
              yield* db.insert(agents).values({
                id: `${personal}-agent`,
                name: 'personal',
                hostId: `${id}-host`,
                mode: 'autonomous',
                publicKey: '{}',
                metadata: encodeJsonStringSync({ workspaceId, runnerId: personal }),
                createdAt: now,
                updatedAt: now
              })
              yield* db.insert(runners).values({
                id: personal,
                workspaceId,
                agentIdentityId: `${personal}-agent`,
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
                  deploy: true,
                  profile
                },
                lastHeartbeatAt: now,
                createdAt: now,
                updatedAt: now
              })
              yield* db.insert(runnerReplicas).values({
                id: `${personal}-replica`,
                workspaceId,
                runnerId: personal,
                name: `${personal}-replica`,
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
        )

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.startVerification(lease, { step: 'deploy', deferredName: 'deploy/deploy', deploy: { tag: 'v3.0.0' } })
          )
        )
        yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

        let claimed = yield* run(claimVerificationAs(true, true, true))

        while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
          const leftover = claimed
          yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
          claimed = yield* run(claimVerificationAs(true, true, true))
        }

        if (claimed === undefined) return yield* Effect.die('the deploy was not offered')
        const found = claimed

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.completeVerification(verificationLease(found), {
              status: 'completed',
              evidence: { head: { revision: 'b'.repeat(40), tree: tree('main'), checks: [] }, deployScriptFound: true }
            })
          )
        )

        const notices = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ id: notifications.id })
              .from(notifications)
              .where(and(eq(notifications.subjectId, admitted.id), eq(notifications.kind, 'no_runner')))
          )
        )

        expect(notices).toHaveLength(told)
        yield* run(
          Effect.flatMap(KitmanDb, db => db.update(runners).set({ status: 'disabled' }).where(eq(runners.id, personal)))
        )
      })
  )

  it.live("tells the Workspace's admins, by name, that none of the Runners a deploy's target names is online", () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate(commanderSlug, { repoBindingId: commandRepoBindingId }))
      const machine = createId()
      const target = createId()
      const now = toDate(wallClockMillis())
      const people = ['owner', 'admin', 'member'].map(role => ({ role, id: `${machine}-${role}` }))

      const query = <A, E>(work: (db: Effect.Success<typeof KitmanDb>) => Effect.Effect<A, E>) =>
        run(Effect.flatMap(KitmanDb, work))

      yield* query(db =>
        Effect.gen(function* () {
          yield* db
            .insert(users)
            .values(people.map(person => ({ id: person.id, name: person.role, email: `${person.id}@example.com` })))
          yield* db.insert(members).values(
            people.map(person => ({
              id: person.id,
              organizationId: workspaceId,
              userId: person.id,
              role: person.role,
              createdAt: now
            }))
          )
          yield* db.insert(agents).values({
            id: `${machine}-agent`,
            name: 'machine',
            hostId: `${id}-host`,
            mode: 'autonomous',
            publicKey: '{}',
            metadata: encodeJsonStringSync({ workspaceId, runnerId: machine }),
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(runners).values({
            id: machine,
            workspaceId,
            agentIdentityId: `${machine}-agent`,
            scopeKind: 'workspace',
            teamAccessMode: 'all',
            name: 'fleet-eu',
            role: 'deploy',
            status: 'active',
            capabilitiesJson: {
              harnesses: [],
              configWriters: [],
              sandboxBackends: [],
              deliveryTools: [],
              bun: { available: true },
              secretProviderTypes: [],
              resourceLimits: {},
              deploy: true,
              command: true,
              profile: true,
              deployBesideSlots: true
            },
            lastHeartbeatAt: now,
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(runnerReplicas).values({
            id: `${machine}-replica`,
            workspaceId,
            runnerId: machine,
            name: `${machine}-replica`,
            status: 'active',
            healthStatus: 'healthy',
            drainState: 'accepting',
            capacityJson: {},
            lastHeartbeatAt: now,
            createdAt: now,
            updatedAt: now
          })
          yield* db
            .update(repoBindings)
            .set({ deployTargetRunnersJson: { [target]: [machine] } })
            .where(eq(repoBindings.id, commandRepoBindingId))
        })
      )
      yield* run(approveUnchangedDeployFiles({ workspaceId, repoBindingId: commandRepoBindingId, target }))

      const online = (status: 'active' | 'disabled') =>
        query(db => db.update(runners).set({ status }).where(eq(runners.id, machine)))

      const sweep = run(Effect.flatMap(ProgramRunStore, store => store.noticeWaitingDeploys()))

      const notices = query(db =>
        db
          .select({
            recipient: notifications.recipientUserId,
            payload: notifications.payloadJson,
            resolvedAt: notifications.resolvedAt
          })
          .from(notifications)
          .where(and(eq(notifications.subjectId, admitted.id), eq(notifications.kind, 'no_runner')))
      )

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, {
            step: 'deploy',
            deferredName: 'command/deploy',
            command: { run: 'deploy', args: ['v1.2.0'], env: { KITMAN_DEPLOY_TARGET: target } }
          })
        )
      )
      yield* sweep
      expect(yield* notices).toEqual([])

      yield* online('disabled')
      yield* sweep
      yield* sweep
      const told = (yield* notices).filter(notice => people.some(person => person.id === notice.recipient))

      expect(told.map(notice => notice.recipient).sort()).toEqual([`${machine}-admin`, `${machine}-owner`])

      for (const notice of told) expect(notice.payload).toMatchObject({ reason: expect.stringContaining('"fleet-eu"') })
      expect((yield* notices).map(notice => notice.recipient)).not.toContain(`${machine}-member`)

      yield* online('active')

      const claimed = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.claimVerification({
            workspaceId,
            teamIds: [teamId],
            runnerId: machine,
            runnerReplicaId: `${machine}-replica`,
            capacitySlot: 'deploy-1',
            pool: 'io',
            idempotencyKey: createId(),
            measures: true,
            deploys: true,
            runsCommands: true,
            readsProfiles: true,
            deployOnly: true
          })
        )
      )

      expect(claimed).toMatchObject({ runsDeployScript: true, verification: { runId: admitted.id } })
      expect((yield* notices).every(notice => notice.resolvedAt !== null)).toBe(true)

      yield* query(db =>
        db.update(repoBindings).set({ deployTargetRunnersJson: {} }).where(eq(repoBindings.id, commandRepoBindingId))
      )
    })
  )

  it.live('tells them when the deploy starts while none is online, and once each', () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate(commanderSlug, { repoBindingId: commandRepoBindingId }))
      const target = createId()
      const admin = `${target}-admin`

      yield* run(approveUnchangedDeployFiles({ workspaceId, repoBindingId: commandRepoBindingId, target }))

      const bound = (byTarget: Readonly<Record<string, readonly string[]>>) =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(repoBindings)
              .set({ deployTargetRunnersJson: byTarget })
              .where(eq(repoBindings.id, commandRepoBindingId))
          )
        )

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.gen(function* () {
            yield* db.insert(users).values({ id: admin, name: 'Admin', email: `${admin}@example.com` })
            yield* db.insert(members).values({
              id: admin,
              organizationId: workspaceId,
              userId: admin,
              role: 'admin',
              createdAt: toDate(wallClockMillis())
            })
          })
        )
      )
      yield* bound({ [target]: ['a-removed-runner'] })
      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, {
            step: 'deploy',
            deferredName: 'command/deploy',
            command: { run: 'deploy', args: ['v1.2.0'], env: { KITMAN_DEPLOY_TARGET: target } }
          })
        )
      )
      yield* run(Effect.flatMap(ProgramRunStore, store => store.noticeWaitingDeploys()))

      const told = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({ payload: notifications.payloadJson })
            .from(notifications)
            .where(and(eq(notifications.subjectId, admitted.id), eq(notifications.recipientUserId, admin)))
        )
      )

      expect(told).toMatchObject([{ payload: { reason: expect.stringContaining('"a-removed-runner"') } }])
      yield* bound({})
    })
  )

  it.live(
    'shows the notice in the Inbox of an admin who may not read the Run, naming only the target and its Runners',
    () =>
      Effect.gen(function* () {
        const target = createId()
        const outsider = `${target}-outsider`
        const insider = `${target}-insider`
        const now = toDate(wallClockMillis())

        const query = <A, E>(work: (db: Effect.Success<typeof KitmanDb>) => Effect.Effect<A, E>) =>
          run(Effect.flatMap(KitmanDb, work))

        const inboxOf = (person: string) =>
          run(
            Effect.flatMap(InboxQueries, inbox =>
              Effect.all({
                items: inbox.items({ workspaceId, userId: UserId.make(person), filter: 'inbox' }),
                counts: inbox.counts({ workspaceId, userId: UserId.make(person) })
              })
            )
          )

        const teamSeenBy = (visibility: 'workspace' | 'private') =>
          query(db => db.update(teams).set({ visibility }).where(eq(teams.id, teamId)))

        const online = (status: 'active' | 'disabled') =>
          query(db => db.update(runners).set({ status }).where(eq(runners.id, runnerId)))

        const waitingDeploy = Effect.gen(function* () {
          const admitted = yield* run(orchestrate(commanderSlug, { repoBindingId: commandRepoBindingId }))
          yield* online('disabled')
          yield* run(
            Effect.flatMap(ProgramRunStore, store =>
              store.startVerification(admitted.lease, {
                step: 'deploy',
                deferredName: 'command/deploy',
                command: { run: 'deploy', args: ['v1.2.0'], env: { KITMAN_DEPLOY_TARGET: target } }
              })
            )
          )
          yield* run(Effect.flatMap(ProgramRunStore, store => store.noticeWaitingDeploys()))
          yield* online('active')

          return admitted
        })

        yield* query(db =>
          Effect.gen(function* () {
            for (const person of [outsider, insider]) {
              yield* db.insert(users).values({ id: person, name: 'Admin', email: `${person}@example.com` })
              yield* db
                .insert(members)
                .values({ id: person, organizationId: workspaceId, userId: person, role: 'admin', createdAt: now })
            }

            yield* db.insert(teamMembers).values({ id: createId(), teamId, userId: insider, createdAt: now })
            yield* db
              .update(repoBindings)
              .set({ deployTargetRunnersJson: { [target]: [runnerId] } })
              .where(eq(repoBindings.id, commandRepoBindingId))
          })
        )
        yield* run(approveUnchangedDeployFiles({ workspaceId, repoBindingId: commandRepoBindingId, target }))

        yield* Effect.gen(function* () {
          yield* teamSeenBy('private')
          const claimed = yield* waitingDeploy
          const told = yield* inboxOf(outsider)

          expect(told.counts).toEqual({ items: 1, unread: 1 })
          expect(told.items).toMatchObject([
            {
              subject: { kind: 'runner', id: runnerId },
              action: 'runner_offline',
              notifications: [{ kind: 'no_runner' }]
            }
          ])
          expect(told.items[0]?.notifications[0]?.payload).toEqual({
            reason: `It waits to deploy: only the Runners Deploy Target "${target}" names deploy to it, and none is online: "Verifying runner".`
          })
          expect((yield* inboxOf(insider)).items).toMatchObject([{ subject: { kind: 'run', id: claimed.run.id } }])

          const deploying = yield* run(
            Effect.flatMap(ProgramRunStore, store =>
              store.claimVerification({
                workspaceId,
                teamIds: [teamId],
                runnerId,
                runnerReplicaId: replica,
                capacitySlot: 'slot-1',
                pool: 'io',
                idempotencyKey: createId(),
                deploys: true,
                runsCommands: true,
                readsProfiles: true,
                deployOnly: true
              })
            )
          )

          expect(deploying?.verification.runId).toBe(claimed.run.id)
          expect((yield* inboxOf(outsider)).items).toEqual([])

          const canceled = yield* waitingDeploy
          expect((yield* inboxOf(outsider)).counts.items).toBe(1)
          yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(canceled.run.id)))
          expect((yield* inboxOf(outsider)).items).toEqual([])
        }).pipe(
          Effect.ensuring(
            Effect.all([
              teamSeenBy('workspace'),
              online('active'),
              query(db =>
                db
                  .update(repoBindings)
                  .set({ deployTargetRunnersJson: {} })
                  .where(eq(repoBindings.id, commandRepoBindingId))
              )
            ])
          )
        )
      })
  )

  it.live('runs agent-suggested checks, labelled as such, only on a repository with no checks', () =>
    Effect.gen(function* () {
      const suggested = [{ name: 'test', command: 'bun test' }]
      const { run: admitted, lease } = yield* run(orchestrate(loopSlug, { repoBindingId: bareRepoBindingId }))

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, {
            step: 'verify',
            deferredName: 'verify/verify',
            revision: 'head-s',
            suggested
          })
        )
      )
      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

      let claimed = yield* run(claimVerification)

      while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
        const leftover = claimed
        yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
        claimed = yield* run(claimVerification)
      }

      if (claimed === undefined) return yield* Effect.die('no verification claimed')

      const found = claimed

      expect(
        yield* run(Effect.flatMap(ProgramRunStore, store => store.resolveChecks(verificationLease(found), undefined)))
      ).toEqual({ checks: [{ name: 'test', command: 'bun test', suggested: true }] })

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.completeVerification(verificationLease(claimed), {
            status: 'completed',
            evidence: { head: evidence('head-s', tree('head-s'), [passed('test', 'bun test')]) }
          })
        )
      )

      const [resolved] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select()
            .from(runJournalDeferreds)
            .where(and(eq(runJournalDeferreds.runId, admitted.id), eq(runJournalDeferreds.name, 'verify/verify')))
        )
      )

      const exit = yield* Effect.orDie(decodeJournalExit(resolved?.exitJson ?? null))

      expect(Exit.isSuccess(exit) && exit.value).toMatchObject({
        passed: true,
        checks: [{ name: 'test', command: 'bun test', status: 'passed', suggested: true }]
      })

      // Where the repository has checks, a suggestion runs nothing of its own.
      const checkedRun = yield* run(orchestrate())

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(checkedRun.lease, {
            step: 'verify',
            deferredName: 'verify/verify',
            revision: 'head-a',
            suggested: [{ name: 'smoke', command: 'bun smoke' }]
          })
        )
      )
      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(checkedRun.lease)))

      expect(
        yield* run(
          resolvedChecksOf(checkedRun.run.id, {
            file: 'kitman.config.ts',
            checks: [{ name: 'test', command: 'bun run test' }]
          })
        )
      ).toEqual({ checks: [{ name: 'test', command: 'bun run test' }] })
      yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(checkedRun.run.id)))
      yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(admitted.id)))
    })
  )

  it.live(
    "runs extra checks besides the repository's, labelled as suggested, and refuses one that renames its check",
    () =>
      Effect.gen(function* () {
        const repositoryTest = { name: 'test', command: 'bun run test' }
        const regression = { name: 'regression', command: 'bun run test:vitest src/regression.test.ts' }
        const profile: ProfileChecks = { file: 'kitman.config.ts', checks: [repositoryTest] }

        const launch = (
          step: string,
          extra: readonly { readonly name: string; readonly command: string }[],
          at: ProfileChecks | undefined
        ) =>
          Effect.gen(function* () {
            const admitted = yield* orchestrate(loopSlug, { repoBindingId: bareRepoBindingId })

            const started = yield* Effect.exit(
              Effect.flatMap(ProgramRunStore, store =>
                store.startVerification(admitted.lease, {
                  step,
                  deferredName: `verify/${step}`,
                  revision: 'head-x',
                  extra
                })
              )
            )

            const resolved = Exit.isSuccess(started) ? yield* resolvedChecksOf(admitted.run.id, at) : undefined

            yield* Effect.flatMap(ProgramRunStore, store => store.stop(admitted.run.id))

            return resolved === undefined
              ? Cause.pretty(Exit.isFailure(started) ? started.cause : Cause.empty)
              : 'checks' in resolved
                ? resolved.checks
                : resolved.refused
          })

        // With no checks, the extra check is the verification's only one.
        expect(yield* run(launch('alone', [regression], undefined))).toEqual([{ ...regression, suggested: true }])

        expect(yield* run(launch('besides', [regression, repositoryTest], profile))).toEqual([
          repositoryTest,
          { ...regression, suggested: true }
        ])
        expect(yield* run(launch('clash', [{ name: 'test', command: 'bun test' }], profile))).toContain(
          'Already a check of this repository with another command: test. Its checks are test: `bun run test`'
        )
        expect(
          yield* run(
            launch(
              'twice',
              [regression, { name: 'regression', command: 'bun run test:vitest src/other.test.ts' }],
              profile
            )
          )
        ).toContain('Two checks named with different commands: regression; give each check its own name')
        expect(yield* run(launch('repeated', [regression, regression], profile))).toEqual([
          repositoryTest,
          { ...regression, suggested: true }
        ])
      })
  )

  it.live(
    "keeps where its Runner read the Repository Profile, which only that branch's head at that commit reads back",
    () =>
      Effect.gen(function* () {
        const branch = `release/profile-${wallClockMillis()}`
        const revision = 'abcdef1234567890abcdef1234567890abcdef12'
        const checks = [{ name: 'test', command: 'bun run test' }]
        const admitted = yield* run(orchestrate(loopSlug, { repoBindingId: bareRepoBindingId }))

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.startVerification(admitted.lease, {
              step: 'profiled',
              deferredName: 'verify/profiled',
              revision: 'head-x'
            })
          )
        )
        yield* run(resolvedChecksOf(admitted.run.id, { file: 'kitman.config.ts', checks, branch, revision }))
        yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(admitted.run.id)))

        const at = (where: { readonly branch: string; readonly revision: string }) =>
          run(
            Effect.flatMap(KitmanDb, db =>
              repositoryProfileChecksAt(db, { repoBindingId: bareRepoBindingId, ...where })
            )
          )

        expect(yield* at({ branch, revision })).toEqual(checks)
        expect(yield* at({ branch, revision: 'ABCDEF1' })).toEqual(checks)
        expect(yield* at({ branch: 'main', revision })).toBeUndefined()
        expect(yield* at({ branch, revision: '1234567890abcdef1234567890abcdef12345678' })).toBeUndefined()
      })
  )

  it.live('refuses a Repository Profile read that also asks for work another capability covers', () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate(loopSlug, { repoBindingId: bareRepoBindingId }))
      const revisions = { base: 'main', head: 'release/1.x' }

      const asked = {
        checks: { checks: ['test'] },
        resolve: { resolve: { revisions: ['main'] } },
        versions: { versions: {} },
        compare: { compare: revisions },
        releaseBuild: { releaseBuild: { tag: 'v1.2.0' } }
      } as const

      for (const [work, request] of Object.entries(asked)) {
        const refused = yield* run(
          Effect.flip(
            Effect.flatMap(ProgramRunStore, store =>
              store.startVerification(lease, {
                step: work,
                deferredName: `profile/${work}`,
                profile: { branch: 'main' },
                ...request
              })
            )
          )
        )

        expect(refused).toMatchObject({ code: 'step_refused', message: expect.stringContaining(work) })
      }

      yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(admitted.id)))
    })
  )

  it.live(
    "reads another branch's Repository Profile on a Runner, running no check, and settles the Step with where",
    () =>
      Effect.gen(function* () {
        const branch = `release/read-${wallClockMillis()}`
        const revision = 'd'.repeat(40)
        const checks = [{ name: 'quality', command: 'scripts/check.sh', pipeline: true }]
        const { run: admitted, lease } = yield* run(orchestrate(loopSlug, { repoBindingId: bareRepoBindingId }))

        const launch = (step: string) =>
          run(
            Effect.flatMap(ProgramRunStore, store =>
              store.startVerification(lease, { step, deferredName: `profile/${step}`, profile: { branch } })
            )
          )

        const claimed = Effect.gen(function* () {
          for (;;) {
            const found = yield* run(claimVerification)

            if (found === undefined || found.verification.runId === admitted.id) return found
            yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(found))))
          }
        })

        const settled = (step: string) =>
          run(
            Effect.flatMap(KitmanDb, db =>
              db
                .select()
                .from(runJournalDeferreds)
                .where(and(eq(runJournalDeferreds.runId, admitted.id), eq(runJournalDeferreds.name, `profile/${step}`)))
            )
          ).pipe(Effect.flatMap(([row]) => Effect.orDie(decodeJournalExit(row?.exitJson ?? null))))

        yield* launch('read')
        const reading = yield* claimed

        if (reading === undefined) return yield* Effect.die('no verification claimed')

        expect(reading.baselineBranch).toBe(branch)
        expect(reading.unit.resourceClass).toBe('io')

        // Its Runner stops at the refusal, once Kitman holds what it read.
        const refused = yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.resolveChecks(verificationLease(reading), { file: 'kitman.config.ts', checks, branch, revision })
          )
        )

        expect(refused).toHaveProperty('refused')
        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.completeVerification(verificationLease(reading), { status: 'failed', failureSummary: 'refused' })
          )
        )
        expect(yield* settled('read')).toEqual(Exit.succeed({ branch, revision }))
        expect(
          yield* run(
            Effect.flatMap(KitmanDb, db =>
              repositoryProfileChecksAt(db, { repoBindingId: bareRepoBindingId, branch, revision })
            )
          )
        ).toEqual(checks)

        // A file that does not evaluate leaves nothing read, so the Step fails with why.
        yield* launch('broken')
        const broken = yield* claimed

        if (broken === undefined) return yield* Effect.die('no verification claimed')
        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.completeVerification(verificationLease(broken), {
              status: 'failed',
              failureSummary: 'kitman.config.ts does not evaluate'
            })
          )
        )
        expect(Exit.isFailure(yield* settled('broken'))).toBe(true)
        yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(admitted.id)))
      })
  )

  it.live("forgets a branch's checks once its head declares none, and never takes another branch's for them", () =>
    Effect.gen(function* () {
      const checks = [{ name: 'test', command: 'bun run test', pipeline: true }]
      const revisions = { declared: 'a'.repeat(40), removed: 'b'.repeat(40), elsewhere: 'c'.repeat(40) }

      const readBy = (step: string, profile: ProfileChecks) =>
        run(
          Effect.gen(function* () {
            const admitted = yield* orchestrate(loopSlug, { repoBindingId: bareRepoBindingId })

            yield* Effect.flatMap(ProgramRunStore, store =>
              store.startVerification(admitted.lease, { step, deferredName: `verify/${step}`, revision: 'head-x' })
            )
            yield* resolvedChecksOf(admitted.run.id, profile)
            yield* Effect.flatMap(ProgramRunStore, store => store.stop(admitted.run.id))
          })
        )

      const known = run(
        Effect.flatMap(KitmanDb, db =>
          Effect.all({
            repository: Effect.map(repositoryProfileChecks(db, [bareRepoBindingId]), read =>
              read.get(bareRepoBindingId)
            ),
            main: repositoryProfileChecksOn(db, { repoBindingId: bareRepoBindingId, branch: 'main' })
          })
        )
      )

      yield* readBy('declared', { file: 'kitman.config.ts', checks, branch: 'main', revision: revisions.declared })
      yield* readBy('elsewhere', { checks: [], branch: 'release/next', revision: revisions.elsewhere })
      expect(yield* known).toEqual({ repository: checks, main: checks })

      yield* readBy('removed', { checks: [], branch: 'main', revision: revisions.removed })
      expect(yield* known).toEqual({ repository: [], main: [] })
      expect(
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            repositoryProfileChecksAt(db, {
              repoBindingId: bareRepoBindingId,
              branch: 'main',
              revision: revisions.removed
            })
          )
        )
      ).toEqual([])
    })
  )

  it.live(
    'refuses every clash of the checks an agent named, and runs an exact match of a pipeline check as that check (KIT-444)',
    () =>
      Effect.gen(function* () {
        const pipeline = { name: 'platform-quality', command: 'scripts/check.sh', pipeline: true }
        const suggested = { name: 'unit', command: 'bun test' }
        const profile: ProfileChecks = { file: 'kitman.config.ts', checks: [pipeline] }

        const launch = (
          step: string,
          request: {
            readonly checks?: readonly string[]
            readonly suggested?: readonly { readonly name: string; readonly command: string }[]
            readonly extra: readonly { readonly name: string; readonly command: string }[]
          }
        ) =>
          Effect.gen(function* () {
            const admitted = yield* orchestrate(loopSlug, { repoBindingId: bareRepoBindingId })

            const started = yield* Effect.exit(
              Effect.flatMap(ProgramRunStore, store =>
                store.startVerification(admitted.lease, {
                  step,
                  deferredName: `verify/${step}`,
                  revision: 'head-c',
                  ...request
                })
              )
            )

            const resolved = Exit.isSuccess(started) ? yield* resolvedChecksOf(admitted.run.id, profile) : undefined

            yield* Effect.flatMap(ProgramRunStore, store => store.stop(admitted.run.id))

            return resolved === undefined
              ? Cause.pretty(Exit.isFailure(started) ? started.cause : Cause.empty)
              : 'checks' in resolved
                ? resolved.checks
                : resolved.refused
          })

        // The repository's pipeline runs in place of the agent's suggestions, and an exact pipeline proof is that check.
        expect(
          yield* run(
            launch('pipeline', { suggested: [suggested], extra: [{ name: pipeline.name, command: pipeline.command }] })
          )
        ).toEqual([pipeline])
        expect(
          yield* run(launch('proof', { checks: [], extra: [{ name: pipeline.name, command: pipeline.command }] }))
        ).toEqual([pipeline])

        expect(
          yield* run(
            launch('twice', {
              checks: [],
              suggested: [suggested],
              extra: [
                { name: 'unit', command: 'bun test src/unit' },
                { name: 'docs', command: 'bun run docs' },
                { name: 'docs', command: 'bun run docs:links' }
              ]
            })
          )
        ).toContain('Two checks named with different commands: unit, docs; give each check its own name')

        expect(
          yield* run(launch('clash', { checks: [], extra: [{ name: pipeline.name, command: 'bun run quality' }] }))
        ).toBe(
          'Already a check of this repository with another command: platform-quality. Its checks are platform-quality: `scripts/check.sh`'
        )
      })
  )

  it.live(
    "keeps a check's evidence apart for each working directory, and lists the repository's checks when one an agent named did not start (KIT-444)",
    () =>
      Effect.gen(function* () {
        const repositoryTest = { name: 'test', command: 'bun run test' }

        const extraAt = (
          step: string,
          extra: ApprovedCheck,
          result: TreeEvidence['checks'][number],
          baseline?: TreeEvidence['checks'][number],
          setup?: string
        ) =>
          Effect.gen(function* () {
            const { run: admitted, lease } = yield* run(orchestrate())

            yield* run(
              Effect.flatMap(ProgramRunStore, store =>
                store.startVerification(lease, {
                  step,
                  deferredName: `verify/${step}`,
                  revision: 'head-example',
                  checks: [],
                  extra: [extra]
                })
              )
            )
            yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

            let claimed = yield* run(claimVerification)

            while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
              const leftover = claimed
              yield* run(
                Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover)))
              )
              claimed = yield* run(claimVerification)
            }

            if (claimed === undefined) return yield* Effect.die('no verification claimed')
            const verifying = verificationLease(claimed)

            yield* run(
              Effect.flatMap(ProgramRunStore, store =>
                store.resolveChecks(verifying, { file: 'kitman.config.ts', checks: [repositoryTest] })
              )
            )

            const known = yield* run(
              Effect.flatMap(ProgramRunStore, store => store.knownEvidence(verifying, [tree('example-1')]))
            )

            yield* run(
              Effect.flatMap(ProgramRunStore, store =>
                store.completeVerification(verifying, {
                  status: 'completed',
                  evidence: {
                    head: {
                      ...evidence(
                        'head-example',
                        tree('example-1'),
                        known.some(
                          entry => entry.name === extra.name && (entry.setup === undefined || entry.setup === setup)
                        )
                          ? []
                          : [result]
                      ),
                      ...(setup === undefined ? undefined : { setup })
                    },
                    ...(baseline === undefined
                      ? undefined
                      : { baseline: evidence('main-example', tree('main-example'), [baseline]) })
                  }
                })
              )
            )

            const [settled] = yield* run(
              Effect.flatMap(KitmanDb, db =>
                db.select().from(runVerifications).where(eq(runVerifications.runId, admitted.id))
              )
            )

            return { known: known.filter(entry => entry.name === extra.name), result: settled?.resultJson }
          })

        const inA = { name: 'example', command: 'bun run test', workingDirectory: 'examples/a' }
        const inB = { ...inA, workingDirectory: 'examples/b' }

        const first = yield* extraAt('example-a', inA, passed(inA.name, inA.command))
        expect(first.known).toEqual([])
        expect(first.result).toMatchObject({ checks: [{ name: 'example', status: 'passed' }] })

        // The same name and command in another directory is another check: it runs, and its own failure stands.
        const other = yield* extraAt('example-b', inB, failed(inB.name, inB.command))
        expect(other.known).toEqual([])
        expect(other.result).toMatchObject({ passed: false, checks: [{ name: 'example', status: 'failed' }] })

        const again = yield* extraAt('example-a-again', inA, failed(inA.name, inA.command))
        expect(again.known).toEqual([{ tree: tree('example-1'), name: inA.name, command: inA.command }])
        expect(again.result).toMatchObject({ checks: [{ name: 'example', status: 'passed' }] })

        // A failure in a directory only the head has is the change's own, not one the baseline shares.
        const inNew = { name: 'new-example', command: 'bun run test', workingDirectory: 'examples/new' }

        const headOnly = yield* extraAt('example-new', inNew, failed(inNew.name, inNew.command), {
          ...failed(inNew.name, inNew.command),
          exitCode: 127
        })

        expect(headOnly.result).toMatchObject({
          passed: false,
          checks: [{ name: 'new-example', status: 'failed', preExisting: false }]
        })

        // A test run under a runner its package does not use errors before any test, which shows no bug (KIT-912).
        const wrongRunner = {
          name: 'wrong-runner',
          command: 'bunx vitest run src/pm-mission.test.ts',
          workingDirectory: 'kits/software-engineering'
        }

        const ranNone = yield* extraAt('wrong-runner', wrongRunner, {
          ...failed(wrongRunner.name, wrongRunner.command),
          outputTail: ' Test Files  1 failed (1)\n      Tests  no tests'
        })

        expect(ranNone.result).toMatchObject({
          passed: false,
          checks: [{ name: 'wrong-runner', status: 'failed', suggested: true, notStarted: true }]
        })

        // A filter that matches no test exits 0 under go, and still ran none.
        const noMatch = { name: 'no-match', command: 'go test -run TestMissing ./...', workingDirectory: 'examples/go' }

        const matchedNone = yield* extraAt('no-match', noMatch, {
          ...passed(noMatch.name, noMatch.command),
          outputTail: 'testing: warning: no tests to run\nPASS\nok  \texample.com/pm\t0.002s [no tests to run]'
        })

        expect(matchedNone.result).toMatchObject({
          checks: [{ name: 'no-match', status: 'passed', suggested: true, notStarted: true }]
        })

        // Its test skipped for want of a service, so it runs again once it names the check that gets that service (KIT-1613).
        const matchedSome = yield* extraAt(
          'no-match-part-of',
          { ...noMatch, partOf: repositoryTest.name },
          { ...passed(noMatch.name, noMatch.command), outputTail: 'ok  \texample.com/pm\t0.002s' }
        )

        expect(matchedSome.known).toEqual([])
        expect(matchedSome.result).toMatchObject({ checks: [{ name: 'no-match', status: 'passed' }] })
        expect(matchedSome.result).not.toMatchObject({ checks: [{ notStarted: true }] })

        const missing = { name: 'missing', command: 'kitman-missing' }

        const unstarted = yield* extraAt('missing', missing, {
          ...failed(missing.name, missing.command),
          exitCode: 127
        })

        expect(unstarted.result).toMatchObject({
          checks: [{ name: 'missing', status: 'failed', suggested: true, notStarted: true, couldNotStart: true }],
          runnable: [repositoryTest]
        })

        // A check that could not start shows nothing of its tree: it runs again, and what it shows then is recorded (KIT-1238).
        const setUp = yield* extraAt('missing-set-up', missing, passed(missing.name, missing.command))

        expect(setUp.known).toEqual([])
        expect(setUp.result).toMatchObject({ checks: [{ name: 'missing', status: 'passed' }] })
        expect(setUp.result).not.toMatchObject({ checks: [{ couldNotStart: true }] })

        const reused = yield* extraAt('missing-reused', missing, failed(missing.name, missing.command))

        expect(reused.known).toEqual([{ tree: tree('example-1'), name: missing.name, command: missing.command }])
        expect(reused.result).toMatchObject({ checks: [{ name: 'missing', status: 'passed' }] })

        // A package runner says a program is missing with an exit of its own.
        const uninstalled = { name: 'uninstalled', command: 'bun run vitest' }

        const notInstalled = yield* extraAt('uninstalled', uninstalled, {
          ...failed(uninstalled.name, uninstalled.command),
          outputTail: 'error: Script not found "vitest"\n'
        })

        expect(notInstalled.result).toMatchObject({ checks: [{ notStarted: true, couldNotStart: true }] })

        const installed = yield* extraAt('uninstalled-set-up', uninstalled, {
          ...failed(uninstalled.name, uninstalled.command),
          outputTail: '(fail) totals\n 0 pass\n 1 fail'
        })

        expect(installed.known).toEqual([])
        expect(installed.result).toMatchObject({
          checks: [{ status: 'failed', outputTail: '(fail) totals\n 0 pass\n 1 fail' }]
        })
        expect(installed.result).not.toMatchObject({ checks: [{ notStarted: true }] })

        const missingRunners = {
          npm: 'npm error npx canceled due to missing packages and no YES option: ["vitest@5.1.2"]',
          pnpm: ' ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL  Command "vitest" not found',
          bun: 'error: Module not found "node_modules/vitest/vitest.mjs"',
          node: "Error: Cannot find module '/repo/node_modules/vitest/vitest.mjs'\n  code: 'MODULE_NOT_FOUND',\n  requireStack: []",
          python: '/usr/bin/python3: No module named pytest',
          uv: 'error: Failed to spawn: `pytest`'
        }

        for (const [runner, outputTail] of Object.entries(missingRunners)) {
          const extra = { name: `without-${runner}`, command: `${runner} example` }
          const { result } = yield* extraAt(extra.name, extra, { ...failed(extra.name, extra.command), outputTail })

          expect(result).toMatchObject({ checks: [{ notStarted: true, couldNotStart: true }] })
        }

        // A runner that started and failed its test shows the bug, whatever else it printed.
        const spawning = { name: 'spawning', command: 'node --test src/spawn.test.mjs' }

        const spawned = yield* extraAt('spawning', spawning, {
          ...failed(spawning.name, spawning.command),
          outputTail: '✖ starts docker (7.1ms)\n  Error: spawn docker ENOENT\nℹ tests 1\nℹ fail 1'
        })

        expect(spawned.result).toMatchObject({ checks: [{ status: 'failed' }] })
        expect(spawned.result).not.toMatchObject({ checks: [{ notStarted: true }] })

        // A directory the checkout lacks may have moved, which no setup brings back.
        const inMoved = { name: 'in-moved', command: 'bun run test', workingDirectory: 'examples/moved' }

        const movedAway = yield* extraAt('in-moved', inMoved, {
          ...failed(inMoved.name, inMoved.command),
          exitCode: 127,
          outputTail: missingDirectoryOutput(inMoved.workingDirectory)
        })

        expect(movedAway.result).toMatchObject({ checks: [{ notStarted: true }] })
        expect(movedAway.result).not.toMatchObject({ checks: [{ couldNotStart: true }] })

        // Evidence from a checkout set up another way is replaced, a pass as well as a failure (KIT-1238).
        const prepared = { name: 'prepared', command: 'bun run prepared' }

        const withSetup = (step: string, setup: string, result: TreeEvidence['checks'][number]) =>
          extraAt(step, prepared, result, undefined, setup)

        yield* withSetup('prepared-a', 'setup-a', failed(prepared.name, prepared.command))

        const setUpAgain = yield* withSetup('prepared-b', 'setup-b', passed(prepared.name, prepared.command))

        expect(setUpAgain.known).toMatchObject([{ name: prepared.name, setup: 'setup-a' }])
        expect(setUpAgain.result).toMatchObject({ checks: [{ status: 'passed' }] })

        const setUpWorse = yield* withSetup('prepared-c', 'setup-c', failed(prepared.name, prepared.command))

        expect(setUpWorse.known).toMatchObject([{ name: prepared.name, setup: 'setup-b' }])
        expect(setUpWorse.result).toMatchObject({ checks: [{ status: 'failed' }] })
      })
  )

  it.live("lists a root check's failure when a later verify ran the same check in a directory (KIT-444)", () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate())
      const atRoot = { name: 'proof', command: 'bun run proof' }
      const inDirectory = { ...atRoot, workingDirectory: 'examples/a' }

      for (const [step, extra] of [
        ['proof-root', atRoot],
        ['proof-directory', inDirectory]
      ] as const)
        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.startVerification(lease, {
              step,
              deferredName: `verify/${step}`,
              revision: 'head-proof',
              checks: [],
              extra: [extra]
            })
          )
        )
      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

      const complete = (step: string, result: TreeEvidence['checks'][number]) =>
        Effect.gen(function* () {
          let claimed = yield* run(claimVerification)

          while (claimed !== undefined && claimed.verification.step !== step) {
            const leftover = claimed
            yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
            claimed = yield* run(claimVerification)
          }

          if (claimed === undefined) return yield* Effect.die(`no verification claimed for ${step}`)
          const verifying = verificationLease(claimed)
          yield* resolvedFromProfile(verifying)

          yield* run(
            Effect.flatMap(ProgramRunStore, store =>
              store.completeVerification(verifying, {
                status: 'completed',
                evidence: { head: evidence('head-proof', tree('proof-1'), [result]) }
              })
            )
          )
        })

      yield* complete('proof-root', failed(atRoot.name, atRoot.command))
      yield* complete('proof-directory', passed(inDirectory.name, inDirectory.command))

      const listed = yield* run(Effect.flatMap(KitmanDb, db => stepFailedChecks(db, admitted.id)))

      expect(listed).toMatchObject([{ step: 'proof-root', name: 'proof', command: 'bun run proof' }])
    })
  )

  it.live("runs the repository's pipeline in a verify Step that names no checks, and when named (KIT-942)", () =>
    Effect.gen(function* () {
      const pipeline = { name: 'platform-quality', command: 'scripts/check.sh', pipeline: true }

      const launch = (step: string, request: { readonly checks?: readonly string[] }) =>
        Effect.gen(function* () {
          const admitted = yield* orchestrate(loopSlug, { repoBindingId: bareRepoBindingId })

          yield* Effect.flatMap(ProgramRunStore, store =>
            store.startVerification(admitted.lease, {
              step,
              deferredName: `verify/${step}`,
              revision: 'head-p',
              suggested: [
                { name: 'test', command: 'bun test' },
                { name: 'test', command: 'bun test' }
              ],
              ...request
            })
          )

          const resolved = yield* resolvedChecksOf(admitted.run.id, { file: 'kitman.config.ts', checks: [pipeline] })

          yield* Effect.flatMap(ProgramRunStore, store => store.stop(admitted.run.id))

          return 'checks' in resolved ? resolved.checks : resolved.refused
        })

      // A Build's checks cover what the ChangeRequest's pipeline runs, so the agent's suggestions give way to it.
      expect(yield* run(launch('verify', {}))).toEqual([pipeline])
      expect(yield* run(launch('pipeline', { checks: ['platform-quality'] }))).toEqual([pipeline])
    })
  )

  it.live("runs a pipeline check's failure at a tree again, and keeps the new result", () =>
    Effect.gen(function* () {
      const pipeline = { name: 'platform-quality', command: 'scripts/check.sh', pipeline: true }

      const pipelineAt = (step: string, result: TreeEvidence['checks'][number]) =>
        Effect.gen(function* () {
          const { run: admitted, lease } = yield* run(orchestrate())

          yield* run(
            Effect.flatMap(ProgramRunStore, store =>
              store.startVerification(lease, {
                step,
                deferredName: `verify/${step}`,
                revision: 'head-pipeline',
                checks: [pipeline.name]
              })
            )
          )
          yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

          let claimed = yield* run(claimVerification)

          while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
            const leftover = claimed
            yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
            claimed = yield* run(claimVerification)
          }

          if (claimed === undefined) return yield* Effect.die('no verification claimed')
          const verifying = verificationLease(claimed)

          yield* run(
            Effect.flatMap(ProgramRunStore, store =>
              store.resolveChecks(verifying, { file: 'kitman.config.ts', checks: [pipeline] })
            )
          )

          const known = yield* run(
            Effect.flatMap(ProgramRunStore, store => store.knownEvidence(verifying, [tree('pipeline-1')]))
          )

          yield* run(
            Effect.flatMap(ProgramRunStore, store =>
              store.completeVerification(verifying, {
                status: 'completed',
                evidence: { head: evidence('head-pipeline', tree('pipeline-1'), [result]) }
              })
            )
          )

          return known
        })

      const rowAt = Effect.flatMap(KitmanDb, db =>
        db
          .select()
          .from(verificationEvidence)
          .where(
            and(
              eq(verificationEvidence.repoBindingId, repoBindingId),
              eq(verificationEvidence.treeFingerprint, tree('pipeline-1'))
            )
          )
      )

      expect(yield* pipelineAt('pipeline-1', failed(pipeline.name, pipeline.command))).toEqual([])
      expect((yield* run(rowAt)).map(row => row.status)).toEqual(['failed'])

      // The failure is not offered as known, so the Runner runs the job again, and its pass replaces it.
      expect(yield* pipelineAt('pipeline-2', passed(pipeline.name, pipeline.command))).toEqual([])
      expect((yield* run(rowAt)).map(row => row.status)).toEqual(['passed'])

      // A pass is kept like any check's.
      expect(yield* pipelineAt('pipeline-3', passed(pipeline.name, pipeline.command))).toEqual([
        { tree: tree('pipeline-1'), name: pipeline.name, command: pipeline.command }
      ])
    })
  )

  describe('the proof a gate reuses', () => {
    const lint = { name: 'lint', command: 'bun run lint' }
    const quality = { name: 'platform-quality', command: 'scripts/check.sh', pipeline: true }
    const history = { name: 'migration-history', command: 'bun run test:history', readsTarget: true }
    const profile = { file: 'kitman.config.ts', checks: [lint, quality, history] }
    const names = (checks: readonly { readonly name: string }[]) => checks.map(check => check.name).toSorted()

    /** The checks a verify's result lists, in the order the repository has them. */
    const shown = (...checks: readonly { readonly name: string }[]) => checks.map(({ name }) => ({ name }))

    type Gate = {
      readonly tree: string
      readonly targetHead?: string
      readonly green?: string
      readonly launch?: { readonly checks?: readonly string[]; readonly tier?: 'inner' | 'landing' }
      /** The checks that fail when they run; the rest pass. */
      readonly failing?: readonly string[]
      /** The repository's checks; `profile` when left out. */
      readonly checks?: ProfileChecks['checks']
    }

    /** A gate's verify, run as its Runner does: it runs what Kitman does not know, and gives back what ran. */
    const gateAt = ({ tree: at, targetHead, green, launch = {}, failing = [], checks = profile.checks }: Gate) =>
      Effect.gen(function* () {
        const { run: admitted, lease } = yield* run(orchestrate())

        const store = <A>(use: (store: ProgramRunStore['Service']) => Effect.Effect<A, Error>) =>
          run(Effect.flatMap(ProgramRunStore, use))

        yield* store(programs =>
          programs.startVerification(lease, {
            step: 'verify',
            deferredName: 'verify/verify',
            revision: 'landed',
            rerunFailed: true,
            reuseProof: true,
            ...launch
          })
        )
        yield* store(programs => programs.suspend(lease))

        let claimed = yield* run(claimVerification)

        while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
          const leftover = verificationLease(claimed)
          yield* store(programs => programs.releaseVerification(leftover))
          claimed = yield* run(claimVerification)
        }

        if (claimed === undefined) return yield* Effect.die('no verification claimed')
        const verifying = verificationLease(claimed)
        const resolved = yield* store(programs => programs.resolveChecks(verifying, { ...profile, checks }))

        if ('refused' in resolved) return yield* Effect.die(resolved.refused)
        const greenCommits = yield* store(programs => programs.greenCommits(verifying))
        const ask = store(programs => programs.knownEvidence(verifying, [tree(at)], { targetHead, green }))
        const known = yield* ask

        // Asked again under the same lease, as when the answer was lost, it says the same.
        expect(yield* ask).toEqual(known)

        const ran = resolved.checks.filter(
          check =>
            !known.some(
              entry => entry.name === check.name && [check.command, check.fullCommand].includes(entry.command)
            )
        )

        yield* store(programs =>
          programs.completeVerification(verifying, {
            status: 'completed',
            evidence: {
              head: evidence(
                'landed',
                tree(at),
                ran.map(check => (failing.includes(check.name) ? failed : passed)(check.name, check.command))
              )
            }
          })
        )

        const [settled] = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.select().from(runVerifications).where(eq(runVerifications.runId, admitted.id))
          )
        )

        return {
          ran: names(ran),
          commands: ran.map(check => check.command),
          result: settled?.resultJson,
          greenCommits
        }
      })

    /** Moves every pass at the tree `hours` into the past. */
    const age = (at: string, hours: number) =>
      run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(verificationEvidence)
            .set({ createdAt: sql`${verificationEvidence.createdAt} - make_interval(hours => ${hours})` })
            .where(eq(verificationEvidence.treeFingerprint, tree(at)))
        )
      )

    it.live('runs nothing again at a tree and target it proved, and only what reads the target once that moved', () =>
      Effect.gen(function* () {
        const first = yield* gateAt({ tree: 'gate-1', targetHead: 'main-1' })
        const again = yield* gateAt({ tree: 'gate-1', targetHead: 'main-1' })
        const moved = yield* gateAt({ tree: 'gate-1', targetHead: 'main-2', failing: [history.name] })
        const stillFailing = yield* gateAt({ tree: 'gate-1', targetHead: 'main-2' })
        const unread = yield* gateAt({ tree: 'gate-1' })

        expect(first.ran).toEqual(names(profile.checks))
        expect(again).toMatchObject({ ran: [], result: { passed: true, checks: shown(...profile.checks) } })
        expect(moved).toMatchObject({ ran: [history.name], result: { passed: false } })
        expect(stillFailing).toMatchObject({ ran: [history.name], result: { passed: true } })
        // A Runner that does not say which target it reads reuses none of it.
        expect(unread.ran).toEqual([history.name])
      })
    )

    it.live('runs a pass older than a day again, and the new result stands, a failure too', () =>
      Effect.gen(function* () {
        yield* gateAt({ tree: 'gate-2', targetHead: 'main-1' })
        yield* age('gate-2', 23)
        expect((yield* gateAt({ tree: 'gate-2', targetHead: 'main-1' })).ran).toEqual([])

        yield* age('gate-2', 2)
        const inner = yield* gateAt({ tree: 'gate-2', targetHead: 'main-1', launch: { tier: 'inner' } })
        const stale = yield* gateAt({ tree: 'gate-2', targetHead: 'main-1', failing: [lint.name] })
        const after = yield* gateAt({ tree: 'gate-2', targetHead: 'main-1' })

        expect(inner.ran).toEqual([])
        expect(stale).toMatchObject({ ran: names(profile.checks), result: { passed: false } })
        expect(after).toMatchObject({ ran: [lint.name], result: { passed: true } })
      })
    )

    it.live(
      "lands on what a Build's round ran at the tree and runs its gate checks once, unlike a Release's gate",
      () =>
        Effect.gen(function* () {
          const test = { name: 'test', command: 'bun run test', affected: 'bun run test:affected' }
          const e2e = { name: 'e2e', command: 'bun run e2e', tier: 'gate' as const }
          const at = { tree: 'gate-8', checks: [test, e2e, quality] }

          const build = yield* gateAt({ ...at, launch: { tier: 'inner' } })
          const landing = yield* gateAt({ ...at, launch: { tier: 'landing' } })
          const again = yield* gateAt({ ...at, launch: { tier: 'landing' } })

          yield* age('gate-8', gateProofHours + 1)
          const later = yield* gateAt({ ...at, launch: { tier: 'landing' } })
          const release = yield* gateAt(at)

          expect(build.commands).toEqual([test.affected])
          expect(landing).toMatchObject({
            commands: [e2e.command],
            result: { passed: true, checks: [{ command: test.affected }, { command: e2e.command }] }
          })
          expect(again.commands).toEqual([])
          // What the change affects at the tree is as it was; what a gate check reads may have drifted.
          expect(later.commands).toEqual([e2e.command])
          expect(release.commands).toEqual([test.command, quality.command])
        })
    )

    it.live(
      "takes the pipeline checks a Runner passed at landing as proof of the rest, but a check's own failure stands",
      () =>
        Effect.gen(function* () {
          yield* gateAt({ tree: 'gate-3', targetHead: 'main-1', launch: { checks: [quality.name] } })
          const proved = yield* gateAt({ tree: 'gate-3', targetHead: 'main-1' })

          expect(proved.ran).toEqual([history.name])
          expect(proved.result).toMatchObject({
            passed: true,
            checks: shown(quality, history),
            proof: { source: 'runner', revision: 'landed', checks: [lint.name] }
          })

          yield* gateAt({ tree: 'gate-4', launch: { checks: [quality.name, lint.name] }, failing: [lint.name] })
          const failing = yield* gateAt({ tree: 'gate-4', targetHead: 'main-1', failing: [lint.name] })

          expect(failing.ran).toEqual(names([lint, history]))
          expect(failing.result).toMatchObject({ passed: false })

          yield* gateAt({ tree: 'gate-5', launch: { checks: [quality.name] } })
          yield* age('gate-5', 25)
          expect((yield* gateAt({ tree: 'gate-5', targetHead: 'main-1' })).ran).toEqual(names(profile.checks))
        })
    )

    it.live("takes the forge's green pipeline as proof of every check but the one that reads the target", () =>
      Effect.gen(function* () {
        const proved = yield* gateAt({ tree: 'gate-6', targetHead: 'main-1', green: 'a'.repeat(40) })
        const named = yield* gateAt({ tree: 'gate-7', green: 'a'.repeat(40), launch: { checks: [lint.name] } })

        expect(proved.ran).toEqual([history.name])
        expect(proved.result).toMatchObject({
          passed: true,
          proof: { source: 'forge', revision: 'a'.repeat(40), checks: [lint.name, quality.name] }
        })
        expect(named).toMatchObject({ ran: [lint.name], greenCommits: [] })
      })
    )

    it.live('names the commits the forge passed the pipeline of the repository at in the last day, newest first', () =>
      Effect.gen(function* () {
        const pipeline = (commit: string, hoursAgo: number, data: Record<string, string | boolean>) =>
          Effect.flatMap(KitmanDb, db =>
            Effect.gen(function* () {
              const at = toDate(wallClockMillis() - hoursAgo * 60 * 60 * 1000)

              yield* db.transaction(tx =>
                storeEventIn(tx, {
                  contractVersion: 'run.v1',
                  id: `${id}:pipeline:${commit}:${hoursAgo}`,
                  workspaceId,
                  sourceKind: 'domain',
                  eventType: 'branch.pipeline',
                  source: {
                    kind: 'domain',
                    producer: { kind: 'repository', id: repoBindingId },
                    transactionId: commit,
                    eventId: commit,
                    aggregate: { kind: 'repository', id: repoBindingId }
                  },
                  auth: {
                    mode: 'transactional_outbox',
                    producer: { kind: 'repository', id: repoBindingId },
                    transactionId: commit
                  },
                  correlation: {},
                  occurredAt: at.toISOString(),
                  receivedAt: at.toISOString(),
                  ordering: { key: repoBindingId, guarantee: 'arrival', gapPolicy: 'process_arrival' },
                  payload: {
                    schema: { kind: 'typebox_ref', name: 'BranchPipeline', version: 'v1', sha256: tree('schema') },
                    data: { repository: repoBindingId, branch: 'main', head: commit, passed: true, ...data },
                    digest: digestSha256(commit, 'hex')
                  },
                  deduplication: {
                    scope: 'pipeline',
                    keyDigest: digestSha256(`${id}:${commit}:${hoursAgo}`, 'hex'),
                    basis: 'transaction_event'
                  },
                  createdAt: at.toISOString()
                })
              )
            })
          )

        const [older, newest, stale, red, elsewhere] = ['1', '2', '3', '4', '5'].map(digit => digit.repeat(40))

        yield* run(pipeline(older ?? '', 5, {}))
        yield* run(pipeline(newest ?? '', 1, {}))
        yield* run(pipeline(newest ?? '', 6, {}))
        yield* run(pipeline(stale ?? '', 25, {}))
        yield* run(pipeline(red ?? '', 1, { passed: false }))
        yield* run(pipeline(elsewhere ?? '', 1, { repository: bareRepoBindingId }))

        expect((yield* gateAt({ tree: 'gate-8' })).greenCommits).toEqual([newest, older])
      })
    )
  })

  it.live(
    'offers no evidence of a check that reads the target to a Runner that does not name its head, and keeps what each verification found at a tree',
    () =>
      Effect.gen(function* () {
        const history = { name: 'migration-history', command: 'bun run test:migration-history', readsTarget: true }

        const historyAt = (step: string, result: TreeEvidence['checks'][number]) =>
          Effect.gen(function* () {
            const { run: admitted, lease } = yield* run(orchestrate())

            yield* run(
              Effect.flatMap(ProgramRunStore, store =>
                store.startVerification(lease, {
                  step,
                  deferredName: `verify/${step}`,
                  revision: 'head-history',
                  checks: [history.name]
                })
              )
            )
            yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

            let claimed = yield* run(claimVerification)

            while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
              const leftover = claimed
              yield* run(
                Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover)))
              )
              claimed = yield* run(claimVerification)
            }

            if (claimed === undefined) return yield* Effect.die('no verification claimed')
            const verifying = verificationLease(claimed)

            yield* run(
              Effect.flatMap(ProgramRunStore, store =>
                store.resolveChecks(verifying, { file: 'kitman.config.ts', checks: [history] })
              )
            )

            const known = yield* run(
              Effect.flatMap(ProgramRunStore, store => store.knownEvidence(verifying, [tree('history-1')]))
            )

            yield* run(
              Effect.flatMap(ProgramRunStore, store =>
                store.completeVerification(verifying, {
                  status: 'completed',
                  evidence: { head: evidence('head-history', tree('history-1'), [result]) }
                })
              )
            )

            const [settled] = yield* run(
              Effect.flatMap(KitmanDb, db =>
                db.select().from(runVerifications).where(eq(runVerifications.runId, admitted.id))
              )
            )

            return { known, result: settled?.resultJson, verificationId: claimed.verification.id }
          })

        const first = yield* historyAt('history-1', passed(history.name, history.command))
        expect(first.known).toEqual([])
        expect(first.result).toMatchObject({ passed: true })

        // The target gained a migration the tree does not build on: the same tree runs again, and fails now.
        const moved = yield* historyAt('history-2', failed(history.name, history.command))
        expect(moved.known).toEqual([])
        expect(moved.result).toMatchObject({ passed: false, checks: [{ name: history.name, status: 'failed' }] })

        const again = yield* historyAt('history-3', passed(history.name, history.command))
        expect(again.known).toEqual([])
        expect(again.result).toMatchObject({ passed: true })

        // A later run neither replaces nor hides what an earlier one found.
        const kept = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ verificationId: verificationEvidence.verificationId, status: verificationEvidence.status })
              .from(verificationEvidence)
              .where(
                and(
                  eq(verificationEvidence.treeFingerprint, tree('history-1')),
                  eq(verificationEvidence.name, history.name)
                )
              )
          )
        )

        expect(kept).toHaveLength(3)
        expect(kept).toEqual(
          expect.arrayContaining([
            { verificationId: first.verificationId, status: 'passed' },
            { verificationId: moved.verificationId, status: 'failed' },
            { verificationId: again.verificationId, status: 'passed' }
          ])
        )
      })
  )

  it.live('takes a failure of a check that reads the target as pre-existing only where its target fails it', () =>
    Effect.gen(function* () {
      const history = { name: 'target-history', command: 'bun run test:target-history', readsTarget: true }
      const unit = { name: 'target-unit', command: 'bun run test:target-unit' }

      const verifyFrom = (name: string, baselineRevision: string, targetHead: string | undefined) =>
        Effect.gen(function* () {
          const { run: admitted, lease } = yield* run(orchestrate())

          const store = <A>(use: (store: ProgramRunStore['Service']) => Effect.Effect<A, Error>) =>
            run(Effect.flatMap(ProgramRunStore, use))

          yield* store(programs =>
            programs.startVerification(lease, { step: 'verify', deferredName: 'verify/verify', revision: name })
          )
          yield* store(programs => programs.suspend(lease))

          let claimed = yield* run(claimVerification)

          while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
            const leftover = verificationLease(claimed)
            yield* store(programs => programs.releaseVerification(leftover))
            claimed = yield* run(claimVerification)
          }

          if (claimed === undefined) return yield* Effect.die('no verification claimed')
          const verifying = verificationLease(claimed)
          const [headTree, baselineTree] = [tree(`${name}-head`), tree(`${name}-base`)]
          const failures = [failed(history.name, history.command), failed(unit.name, unit.command)]

          yield* store(programs =>
            programs.resolveChecks(verifying, { file: 'kitman.config.ts', checks: [history, unit] })
          )
          yield* store(programs =>
            programs.knownEvidence(
              verifying,
              [headTree, baselineTree],
              targetHead === undefined ? undefined : { targetHead }
            )
          )
          yield* store(programs =>
            programs.completeVerification(verifying, {
              status: 'completed',
              evidence: {
                head: evidence(name, headTree, failures),
                baseline: evidence(baselineRevision, baselineTree, failures)
              }
            })
          )

          const [settled] = yield* run(
            Effect.flatMap(KitmanDb, db =>
              db.select().from(runVerifications).where(eq(runVerifications.runId, admitted.id))
            )
          )

          return settled?.resultJson
        })

      expect(yield* verifyFrom('target-behind', 'branch-point', 'target-head')).toMatchObject({
        passed: false,
        checks: [
          { name: history.name, preExisting: false, baseline: 'failed' },
          { name: unit.name, preExisting: true }
        ]
      })
      expect(yield* verifyFrom('target-current', 'target-head', 'target-head')).toMatchObject({
        passed: true,
        checks: [{ preExisting: true }, { preExisting: true }]
      })
      // The base branch has gone, so the default branch's head is the baseline.
      expect(yield* verifyFrom('target-gone', 'default-head', undefined)).toMatchObject({ passed: true })
    })
  )

  it.live('keeps what a check reads and where it runs for evidence of the files of its skipped tests', () =>
    Effect.gen(function* () {
      const affected = {
        name: 'history-affected',
        command: 'bun run history',
        affected: 'bun run history:affected',
        workingDirectory: 'packages/db',
        readsTarget: true,
        tier: 'inner' as const
      }

      const ofFiles = testFilesCheck(
        { name: affected.name, command: affected.affected, fullCommand: affected.command },
        'digest'
      ).command

      const [headTree, baselineTree] = [tree('files-head'), tree('files-main')]

      const verifyAt = (targetHead: string, baseline: readonly TreeEvidence['checks'][number][]) =>
        Effect.gen(function* () {
          const { run: admitted, lease } = yield* run(orchestrate())

          const store = <A>(use: (store: ProgramRunStore['Service']) => Effect.Effect<A, Error>) =>
            run(Effect.flatMap(ProgramRunStore, use))

          yield* store(programs =>
            programs.startVerification(lease, {
              step: 'verify',
              deferredName: 'verify/verify',
              revision: 'files-head',
              tier: 'inner'
            })
          )
          yield* store(programs => programs.suspend(lease))

          let claimed = yield* run(claimVerification)

          while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
            const leftover = verificationLease(claimed)
            yield* store(programs => programs.releaseVerification(leftover))
            claimed = yield* run(claimVerification)
          }

          if (claimed === undefined) return yield* Effect.die('no verification claimed')
          const verifying = verificationLease(claimed)
          yield* store(programs => programs.resolveChecks(verifying, { file: 'kitman.config.ts', checks: [affected] }))

          const known = yield* store(programs =>
            programs.knownEvidence(verifying, [headTree, baselineTree], { targetHead })
          )

          yield* store(programs =>
            programs.completeVerification(verifying, {
              status: 'completed',
              evidence: {
                head: evidence('files-head', headTree, [passed(affected.name, affected.affected)]),
                baseline: evidence('files-main', baselineTree, baseline)
              }
            })
          )

          return known.filter(entry => entry.tree === baselineTree).map(entry => entry.command)
        })

      expect(yield* verifyAt('main-1', [passed(affected.name, ofFiles)])).toEqual([])

      const [stored] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.select().from(verificationEvidence).where(eq(verificationEvidence.treeFingerprint, baselineTree))
        )
      )

      expect(stored).toMatchObject({
        command: ofFiles,
        workingDirectory: 'packages/db',
        readsTarget: true,
        targetHead: 'main-1'
      })
      expect(yield* verifyAt('main-1', [])).toEqual([ofFiles])
      expect(yield* verifyAt('main-2', [failed(affected.name, ofFiles)])).toEqual([])
      // Its failure is never reused.
      expect(yield* verifyAt('main-2', [])).toEqual([])
    })
  )

  it.live(
    "reuses a check's failure at a tree, unless the verify asks to rerun failures, which keeps the new result",
    () =>
      Effect.gen(function* () {
        const testAt = (
          step: string,
          result: TreeEvidence['checks'][number],
          rerunFailed?: boolean,
          ranAnyway?: boolean,
          at = tree('rerun-1')
        ) =>
          Effect.gen(function* () {
            const { run: admitted, lease } = yield* run(orchestrate())

            yield* run(
              Effect.flatMap(ProgramRunStore, store =>
                store.startVerification(lease, {
                  step,
                  deferredName: `verify/${step}`,
                  revision: 'head-rerun',
                  checks: ['test'],
                  ...(rerunFailed === undefined ? undefined : { rerunFailed })
                })
              )
            )
            yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

            let claimed = yield* run(claimVerification)

            while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
              const leftover = claimed
              yield* run(
                Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover)))
              )
              claimed = yield* run(claimVerification)
            }

            if (claimed === undefined) return yield* Effect.die('no verification claimed')
            const verifying = verificationLease(claimed)
            yield* resolvedFromProfile(verifying)

            const known = yield* run(Effect.flatMap(ProgramRunStore, store => store.knownEvidence(verifying, [at])))

            yield* run(
              Effect.flatMap(ProgramRunStore, store =>
                store.completeVerification(verifying, {
                  status: 'completed',
                  evidence: {
                    head: evidence('head-rerun', at, known.length > 0 && ranAnyway !== true ? [] : [result])
                  }
                })
              )
            )

            const [settled] = yield* run(
              Effect.flatMap(KitmanDb, db =>
                db.select().from(runVerifications).where(eq(runVerifications.runId, admitted.id))
              )
            )

            return { known, result: settled?.resultJson }
          })

        const test = { tree: tree('rerun-1'), name: 'test', command: 'bun run test' }

        expect((yield* testAt('rerun-1', failed('test'))).known).toEqual([])

        // A Build's verify reuses the failure: the same tree fails the same way. No fresh service judged it yet.
        const reused = yield* testAt('rerun-2', passed('test'))
        expect(reused.known).toEqual([{ ...test, unjudgedFailure: true }])
        expect(reused.result).toMatchObject({ passed: false })

        // A Runner that judged it on a fresh service replaces it, and that failure is reused as judged.
        const judgedFailure = { ...failed('test'), tests: { ...checkTests([]), environmentJudged: true } }
        expect((yield* testAt('rerun-2-judged', judgedFailure, undefined, true)).known).toEqual([
          { ...test, unjudgedFailure: true }
        ])
        expect((yield* testAt('rerun-2-reused', passed('test'))).known).toEqual([test])

        // A Release gate's reruns it, and its pass replaces the failure.
        const rerun = yield* testAt('rerun-3', passed('test'), true)
        expect(rerun.known).toEqual([])
        expect(rerun.result).toMatchObject({ passed: true, checks: [{ name: 'test', status: 'passed' }] })

        // A pass is still reused, even by a verify that reruns failures.
        expect((yield* testAt('rerun-4', failed('test'), true)).known).toEqual([test])

        // A Runner that ran an unjudged failure again and saw it pass outright replaces it with that pass.
        const flaky = { ...test, tree: tree('rerun-5') }
        expect((yield* testAt('rerun-5', failed('test'), undefined, undefined, flaky.tree)).known).toEqual([])
        const recovered = yield* testAt('rerun-6', passed('test'), undefined, true, flaky.tree)
        expect(recovered.known).toEqual([{ ...flaky, unjudgedFailure: true }])
        expect(recovered.result).toMatchObject({ passed: true, checks: [{ name: 'test', status: 'passed' }] })
        expect((yield* testAt('rerun-7', failed('test'), undefined, undefined, flaky.tree)).known).toEqual([flaky])
      })
  )

  it.live(
    'refuses the checks of a verify Step that names one the repository does not have, or without the capability',
    () =>
      Effect.gen(function* () {
        const { run: admitted, lease } = yield* run(orchestrate())

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.startVerification(lease, {
              step: 'verify-e2e',
              deferredName: 'verify/verify-e2e',
              revision: 'abc123',
              checks: ['e2e']
            })
          )
        )
        yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

        // Without a kitman.config.ts or conventional checks on the base branch, a verify may name none.
        expect(yield* run(resolvedChecksOf(admitted.id))).toEqual({ refused: 'Not a check of this repository: e2e' })
        yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(admitted.id)))

        const unverified = yield* run(orchestrate(unverifiedSlug))

        expect(
          yield* failure(
            Effect.flatMap(ProgramRunStore, store =>
              store.startVerification(unverified.lease, {
                step: 'verify',
                deferredName: 'verify/verify',
                revision: 'abc123'
              })
            )
          )
        ).toBe('capability_denied')
      })
  )

  it.live("selects a verify Step's checks from the base branch's Repository Profile", () =>
    Effect.gen(function* () {
      const profile: ProfileChecks = {
        file: 'kitman.config.ts',
        checks: [
          { name: 'test', command: 'go test ./...', secrets: ['GO_PROXY_TOKEN'] },
          { name: 'lint', command: 'golangci-lint run', workingDirectory: 'service' },
          { name: 'pipeline', command: 'gitlab-ci-local', pipeline: true }
        ]
      }

      const resolving = (
        step: string,
        request: { readonly checks?: readonly string[]; readonly tier?: 'inner' | 'gate' },
        at?: ProfileChecks
      ) =>
        Effect.gen(function* () {
          const { run: admitted, lease } = yield* run(orchestrate())

          yield* run(
            Effect.flatMap(ProgramRunStore, store =>
              store.startVerification(lease, { step, deferredName: `verify/${step}`, revision: 'head-p', ...request })
            )
          )
          yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

          const resolved = yield* run(resolvedChecksOf(admitted.id, at))

          const [stored] = yield* run(
            Effect.flatMap(KitmanDb, db =>
              db.select().from(runVerifications).where(eq(runVerifications.runId, admitted.id))
            )
          )

          yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(admitted.id)))

          return { resolved, stored: stored?.checksJson }
        })

      const tiered: ProfileChecks = {
        ...profile,
        checks: [{ name: 'test', command: 'go test ./...', affected: 'affected.sh' }, ...profile.checks.slice(2)]
      }

      const inner = yield* resolving('inner', { tier: 'inner' }, tiered)
      const ranInner = [{ name: 'test', command: 'affected.sh', fullCommand: 'go test ./...' }]
      expect(inner).toEqual({ resolved: { checks: ranInner }, stored: ranInner })
      expect((yield* resolving('gate', { tier: 'gate' }, tiered)).resolved).toEqual({ checks: [profile.checks[2]] })

      // Every check, its pipeline too, when none is named.
      const all = yield* resolving('profile', {}, profile)
      expect(all.resolved).toEqual({ checks: profile.checks })
      expect(all.stored).toEqual(profile.checks)

      expect((yield* resolving('named', { checks: ['pipeline'] }, profile)).resolved).toEqual({
        checks: [profile.checks[2]]
      })
      expect((yield* resolving('missing', { checks: ['e2e'] }, profile)).resolved).toEqual({
        refused: 'Not a check of kitman.config.ts: e2e'
      })
      expect((yield* resolving('empty', {}, { file: 'kitman.config.ts', checks: [] })).resolved).toEqual({
        refused: 'kitman.config.ts declares no checks; add some to its checks',
        failureClass: 'NoChecks'
      })

      const many: ProfileChecks = {
        file: 'kitman.config.ts',
        checks: Array.from({ length: 51 }, (_, index) => ({ name: `check-${index}`, command: 'true' }))
      }

      expect((yield* resolving('many', {}, many)).resolved).toEqual({
        refused: 'A verify runs at most 50 checks, and this one would run 51; name the ones to run'
      })

      expect((yield* resolving('none', {}, undefined)).resolved).toEqual({
        refused:
          'The repository has no kitman.config.ts and no conventional checks; add them to its kitman.config.ts or as conventional tasks',
        failureClass: 'NoChecks'
      })

      // Conventional tasks are the checks of a repository without a kitman.config.ts.
      const conventional = yield* resolving(
        'conventional',
        {},
        {
          file: 'package.json, justfile',
          conventional: true,
          checks: [
            { name: 'test', command: 'npm run test' },
            { name: 'check', command: 'just check' }
          ]
        }
      )

      expect(conventional.resolved).toEqual({
        checks: [
          { name: 'test', command: 'npm run test' },
          { name: 'check', command: 'just check' }
        ]
      })
    })
  )

  it.live('offers a verify Kitman selects checks for only to a Runner that reads the Repository Profile', () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate())

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, {
            step: 'verify-typo',
            deferredName: 'verify/verify-typo',
            revision: 'abc123',
            checks: ['tset']
          })
        )
      )
      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

      const offeredTo = (readsProfiles: boolean) =>
        Effect.map(
          run(
            Effect.flatMap(KitmanDb, db =>
              db
                .select({ id: workUnits.id })
                .from(workUnits)
                .where(
                  and(
                    eq(workUnits.runId, admitted.id),
                    offeredVerification(
                      db,
                      { workspaceId, teamIds: [teamId], runnerId, measures: true, readsProfiles },
                      toDate(wallClockMillis())
                    )
                  )
                )
            )
          ),
          rows => rows.length
        )

      // An older Runner would run none of its checks and pass it.
      expect(yield* offeredTo(false)).toBe(0)
      expect(yield* offeredTo(true)).toBe(1)
      expect(yield* run(resolvedChecksOf(admitted.id))).toEqual({ refused: 'Not a check of this repository: tset' })
      yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(admitted.id)))
    })
  )

  it.live("redacts the Run's Secrets from the evidence a check that held them reports", () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate())

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, {
            step: 'verify-secret',
            deferredName: 'verify/verify-secret',
            revision: 'head-secret',
            checks: ['lint']
          })
        )
      )
      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

      let claimed = yield* run(claimVerification)

      while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
        const leftover = claimed
        yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
        claimed = yield* run(claimVerification)
      }

      if (claimed === undefined) return yield* Effect.die('no verification claimed')
      const verifying = verificationLease(claimed)

      yield* run(Effect.flatMap(ProgramRunStore, store => store.resolveChecks(verifying, undefined)))

      const printed = `${'x'.repeat(8000 - apiToken.length)}${apiToken}`

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.completeVerification(verifying, {
            status: 'completed',
            evidence: {
              head: evidence('head-secret', tree('head-secret'), [
                {
                  ...failed('lint'),
                  outputTail: printed,
                  tests: { ...checkTests([]), failedTests: [`a.test.ts > sends ${apiToken}`] }
                }
              ])
            }
          })
        )
      )

      const [row] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select()
            .from(verificationEvidence)
            .where(
              and(
                eq(verificationEvidence.repoBindingId, repoBindingId),
                eq(verificationEvidence.treeFingerprint, tree('head-secret'))
              )
            )
        )
      )

      expect(row?.outputTail).toHaveLength(8000)
      expect(row?.outputTail.endsWith('[Secret API_TOKEN]')).toBe(true)

      const [settled] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select()
            .from(runJournalDeferreds)
            .where(
              and(eq(runJournalDeferreds.runId, admitted.id), eq(runJournalDeferreds.name, 'verify/verify-secret'))
            )
        )
      )

      expect(settled?.exitJson).toBeDefined()
      expect(encodeUnknownJsonStringSync(settled?.exitJson)).not.toContain(apiToken)
    })
  )

  it.live(
    'records one EvidenceRef per command at the tree, marks baseline failures pre-existing, and resolves the Step',
    () =>
      Effect.gen(function* () {
        const { run: admitted, lease } = yield* run(orchestrate())

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.startVerification(lease, {
              step: 'verify',
              deferredName: 'verify/verify',
              revision: 'origin/feature'
            })
          )
        )
        yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

        let claimed = yield* run(claimVerification)

        while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
          const leftover = claimed
          yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
          claimed = yield* run(claimVerification)
        }

        if (claimed === undefined) return yield* Effect.die('no verification claimed')
        const verifying = verificationLease(claimed)
        yield* resolvedFromProfile(verifying)

        expect(
          yield* run(Effect.flatMap(ProgramRunStore, store => store.knownEvidence(verifying, [tree('head-1')])))
        ).toEqual([])

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.completeVerification(verifying, {
              status: 'completed',
              evidence: {
                head: evidence('head-1', tree('head-1'), [
                  { ...passed('test'), tests: headTests },
                  {
                    ...failed('lint'),
                    tests: { ...checkTests([]), failedTests: ['a.test.ts > adds'], timedOut: true }
                  },
                  failed('typecheck')
                ]),
                baseline: evidence('main-1', tree('main-1'), [
                  { ...passed('test'), tests: baselineTests },
                  passed('lint'),
                  failed('typecheck')
                ])
              }
            })
          )
        )

        const rows = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select()
              .from(verificationEvidence)
              .where(
                and(
                  eq(verificationEvidence.repoBindingId, repoBindingId),
                  eq(verificationEvidence.treeFingerprint, tree('head-1'))
                )
              )
              .orderBy(verificationEvidence.name)
          )
        )

        expect(rows.map(row => [row.name, row.status, row.revision])).toEqual([
          ['lint', 'failed', 'head-1'],
          ['test', 'passed', 'head-1'],
          ['typecheck', 'failed', 'head-1']
        ])

        const [resolved] = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select()
              .from(runJournalDeferreds)
              .where(and(eq(runJournalDeferreds.runId, admitted.id), eq(runJournalDeferreds.name, 'verify/verify')))
          )
        )

        const exit = yield* Effect.orDie(decodeJournalExit(resolved?.exitJson ?? null))

        // Asked for a branch, it gives the commit the Runner checked, which a release then tags.
        expect(Exit.isSuccess(exit) && exit.value).toMatchObject({
          revision: 'head-1',
          tree: tree('head-1'),
          passed: false,
          checks: [
            {
              name: 'lint',
              command: 'bun run lint',
              status: 'failed',
              preExisting: false,
              durationMs: 12,
              outputTail: 'FAIL',
              failedTests: ['a.test.ts > adds'],
              timedOut: true
            },
            {
              name: 'test',
              command: 'bun run test',
              status: 'passed',
              preExisting: false,
              durationMs: 12,
              newNotRun: ['d.test.ts > starts a container'],
              skippedSinceBaseline: ['s.test.ts > decodes the path']
            },
            { name: 'typecheck', command: 'bun run typecheck', status: 'failed', preExisting: true, durationMs: 12 }
          ]
        })

        const offered = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select()
              .from(workUnits)
              .where(and(eq(workUnits.runId, admitted.id), eq(workUnits.status, 'active')))
          )
        )

        expect(offered).toHaveLength(1)

        const shown = yield* run(Effect.flatMap(RunOperations, operations => operations.show(admitted.id)))

        expect(
          shown.evidence.map(entry => [entry.step, entry.name, entry.status, entry.preExisting, entry.tree])
        ).toEqual([
          ['verify', 'lint', 'failed', false, tree('head-1')],
          ['verify', 'test', 'passed', false, tree('head-1')],
          ['verify', 'typecheck', 'failed', true, tree('head-1')]
        ])
        expect(shown.evidence.find(entry => entry.name === 'lint')?.failedTests).toEqual(['a.test.ts > adds'])
        expect(shown.evidence.find(entry => entry.name === 'test')).toMatchObject({
          newNotRun: ['d.test.ts > starts a container'],
          skippedSinceBaseline: ['s.test.ts > decodes the path']
        })
      })
  )

  it.live('evidence for a tree counts for any revision with that tree, and the baseline runs once per tree', () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate())

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, { step: 'verify', deferredName: 'verify/verify', revision: 'head-2' })
        )
      )
      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

      let claimed = yield* run(claimVerification)

      while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
        const leftover = claimed
        yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
        claimed = yield* run(claimVerification)
      }

      if (claimed === undefined) return yield* Effect.die('no verification claimed')
      const verifying = verificationLease(claimed)
      yield* resolvedFromProfile(verifying)

      const known = yield* run(
        Effect.flatMap(ProgramRunStore, store => store.knownEvidence(verifying, [tree('head-1'), tree('main-1')]))
      )

      expect(
        known
          .filter(entry => entry.tree === tree('main-1'))
          .map(entry => entry.name)
          .sort()
      ).toEqual(['lint', 'test', 'typecheck'])

      // head-2 is another revision of head-1's tree, so the Runner ran nothing new.
      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.completeVerification(verifying, {
            status: 'completed',
            evidence: {
              head: evidence('head-2', tree('head-1'), []),
              baseline: evidence('main-1', tree('main-1'), [])
            }
          })
        )
      )

      const shown = yield* run(Effect.flatMap(RunOperations, operations => operations.show(admitted.id)))

      expect(shown.evidence.map(entry => [entry.name, entry.status, entry.revision, entry.preExisting])).toEqual([
        ['lint', 'failed', 'head-1', false],
        ['test', 'passed', 'head-1', false],
        ['typecheck', 'failed', 'head-1', true]
      ])
    })
  )

  it.live("verifies a revision in another repository of the Workspace, against that repository's default branch", () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate(loopSlug, { repoBindingId, branch: 'release/1.x' }))

      const start = (step: string, request: { readonly repoBindingId: string; readonly revision?: string }) =>
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, { step, deferredName: `verify/${step}`, ...request })
        )

      const headless = yield* run(Effect.flip(start('headless', { repoBindingId: bareRepoBindingId })))
      const unknown = yield* run(Effect.flip(start('unknown', { repoBindingId: 'no-such-repo', revision: 'head-9' })))

      expect(headless).toMatchObject({ code: 'step_refused' })
      expect(unknown).toMatchObject({ code: 'step_refused' })

      yield* run(start('elsewhere', { repoBindingId: bareRepoBindingId, revision: 'head-9' }))
      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

      let claimed = yield* run(claimVerification)

      while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
        const leftover = claimed
        yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
        claimed = yield* run(claimVerification)
      }

      if (claimed === undefined) return yield* Effect.die('no verification claimed')

      const held = claimed
      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.completeVerification(verificationLease(held), { status: 'failed', failureSummary: 'done with it' })
        )
      )

      expect(held.repoBinding.id).toBe(bareRepoBindingId)
      expect(held.verification.revision).toBe('head-9')
      expect(held.baselineBranch).toBeNull()
    })
  )

  it.live("compares a Run started on an earlier Run's work branch with that Run's base", () =>
    Effect.gen(function* () {
      const baselineOf = (branch: string) =>
        Effect.gen(function* () {
          const { run: admitted, lease } = yield* run(orchestrate(loopSlug, { repoBindingId, branch }))

          yield* run(
            Effect.flatMap(ProgramRunStore, store =>
              store.startVerification(lease, { step: 'verify', deferredName: 'verify/verify', revision: 'head-9' })
            )
          )
          yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

          let claimed = yield* run(claimVerification)

          while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
            const leftover = claimed
            yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
            claimed = yield* run(claimVerification)
          }

          if (claimed === undefined) return yield* Effect.die('no verification claimed')

          const held = claimed
          yield* run(
            Effect.flatMap(ProgramRunStore, store =>
              store.completeVerification(verificationLease(held), { status: 'failed', failureSummary: 'done with it' })
            )
          )

          const [row] = yield* run(
            Effect.flatMap(KitmanDb, db =>
              db.select({ branch: runs.branch }).from(runs).where(eq(runs.id, admitted.id))
            )
          )

          return { branch: row?.branch ?? '', baseline: held.baselineBranch }
        })

      const first = yield* baselineOf('release/1.x')
      const retried = yield* baselineOf(first.branch)
      const again = yield* baselineOf(retried.branch)

      expect(retried.baseline).toBe('release/1.x')
      expect(again.baseline).toBe('release/1.x')
    })
  )

  it.live('keeps a long-lived branch as the baseline once a Run has worked a ChangeRequest from it', () =>
    Effect.gen(function* () {
      const { run: earlier } = yield* run(orchestrate(loopSlug, { repoBindingId, branch: 'main' }))

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(runs)
            .set({
              branch: 'develop',
              contextJson: sql`${runs.contextJson} || ${JSON.stringify({
                continuing: {
                  changeRequestId: 'cr-develop',
                  number: '1',
                  url: '',
                  branch: 'develop',
                  targetBranch: 'main'
                }
              })}::jsonb`
            })
            .where(eq(runs.id, earlier.id))
        )
      )

      const { run: admitted, lease } = yield* run(orchestrate(loopSlug, { repoBindingId, branch: 'develop' }))

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, { step: 'verify', deferredName: 'verify/verify', revision: 'head-9' })
        )
      )
      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

      let claimed = yield* run(claimVerification)

      while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
        const leftover = claimed
        yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
        claimed = yield* run(claimVerification)
      }

      expect(claimed?.baselineBranch).toBe('develop')
    })
  )

  it.live('keeps that baseline for a Run admitted before its context held `continuing`, as its Input did', () =>
    Effect.gen(function* () {
      const { run: earlier } = yield* run(orchestrate(loopSlug, { repoBindingId, branch: 'main' }))

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(runs)
            .set({
              branch: 'develop',
              contextJson: null,
              inputJson: {
                continuing: {
                  changeRequestId: 'cr-develop',
                  number: '1',
                  url: '',
                  branch: 'develop',
                  targetBranch: 'main'
                }
              }
            })
            .where(eq(runs.id, earlier.id))
        )
      )

      const { run: admitted, lease } = yield* run(orchestrate(loopSlug, { repoBindingId, branch: 'develop' }))

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, { step: 'verify', deferredName: 'verify/verify', revision: 'head-9' })
        )
      )
      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

      let claimed = yield* run(claimVerification)

      while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
        const leftover = claimed
        yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
        claimed = yield* run(claimVerification)
      }

      expect(claimed?.baselineBranch).toBe('develop')
    })
  )

  it.live('compares with the Run base branch, and says when the head has its tree', () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate(loopSlug, { repoBindingId, branch: 'release/1.x' }))

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, { step: 'verify', deferredName: 'verify/verify', revision: 'head-9' })
        )
      )
      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

      let claimed = yield* run(claimVerification)

      while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
        const leftover = claimed
        yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
        claimed = yield* run(claimVerification)
      }

      if (claimed === undefined) return yield* Effect.die('no verification claimed')

      expect(claimed.baselineBranch).toBe('release/1.x')

      const verifying = verificationLease(claimed)
      yield* resolvedFromProfile(verifying)

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.completeVerification(verifying, {
            status: 'completed',
            evidence: {
              head: evidence('head-9', tree('head-9'), [
                { name: 'lint', command: 'bun run lint', status: 'failed', durationMs: 12, outputTail: 'FAIL' },
                { name: 'test', command: 'bun run test', status: 'passed', durationMs: 12, outputTail: 'ok' },
                { name: 'typecheck', command: 'bun run typecheck', status: 'passed', durationMs: 12, outputTail: 'ok' }
              ])
            }
          })
        )
      )

      const [resolved] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select()
            .from(runJournalDeferreds)
            .where(and(eq(runJournalDeferreds.runId, admitted.id), eq(runJournalDeferreds.name, 'verify/verify')))
        )
      )

      const exit = yield* Effect.orDie(decodeJournalExit(resolved?.exitJson ?? null))

      // A failure on the base branch's own tree still fails the Step, so a Release never ships a red branch.
      expect(Exit.isSuccess(exit) && exit.value).toMatchObject({ passed: false, unchanged: true })
    })
  )

  it.live(
    "hands an exclusive verify only to a Runner that runs it alone, and gives the program the Runner's environment",
    () =>
      Effect.gen(function* () {
        const { run: admitted, lease } = yield* run(orchestrate(loopSlug, { repoBindingId }))

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.startVerification(lease, {
              step: 'retry',
              deferredName: 'verify/retry',
              revision: 'head-isolated',
              checks: ['test'],
              resourceClass: 'exclusive'
            })
          )
        )
        yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

        // A Runner from before isolation would run it beside other work.
        const claimOld = claimVerificationAs(true, true, true, undefined, true, true, true, false)

        const offeredToOld: string[] = []

        for (let old = yield* run(claimOld); old !== undefined && offeredToOld.length < 20;) {
          offeredToOld.push(old.verification.runId)
          const leftover = old
          yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
          old = yield* run(claimOld)
        }

        expect(offeredToOld).not.toContain(admitted.id)

        let claimed = yield* run(claimVerification)

        while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
          const leftover = claimed
          yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
          claimed = yield* run(claimVerification)
        }

        if (claimed === undefined) return yield* Effect.die('no verification claimed')

        expect(claimed.verification.requestJson).toMatchObject({ checks: ['test'] })

        const load = {
          at: '2026-12-10T08:00:00.000Z',
          loadAverage: [1.5, 1, 0.5],
          freeMemoryMb: 6_000,
          otherWork: { verifications: 0, agentSteps: 2, programs: 1 }
        }

        const environment = { cores: 8, totalMemoryMb: 32_000, isolated: true, started: load, finished: load }

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.completeVerification(verificationLease(claimed), {
              status: 'completed',
              evidence: {
                head: evidence('head-isolated', tree('head-isolated'), [
                  { name: 'test', command: 'bun run test', status: 'passed', durationMs: 12, outputTail: 'ok' }
                ]),
                environment
              }
            })
          )
        )

        const [settled] = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.select().from(runVerifications).where(eq(runVerifications.runId, admitted.id))
          )
        )

        expect(settled?.resultJson).toMatchObject({ passed: true, environment })
      })
  )

  it.live('records a check whose output and test ids hold NUL bytes, which Postgres cannot store', () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate(loopSlug, { repoBindingId }))

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, {
            step: 'verify',
            deferredName: 'verify/verify',
            revision: 'head-nul',
            checks: ['test']
          })
        )
      )
      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

      let claimed = yield* run(claimVerification)

      while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
        const leftover = claimed
        yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
        claimed = yield* run(claimVerification)
      }

      if (claimed === undefined) return yield* Effect.die('no verification claimed')
      yield* resolvedFromProfile(verificationLease(claimed))

      // A failing assertion that prints a gzip body, as KIT-287's reproducing test did.
      const gzipped = 'Received: "\u001f�\b\u0000\u0000\u0000"'

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.completeVerification(verificationLease(claimed), {
            status: 'completed',
            evidence: {
              head: evidence('head-nul', tree('head-nul'), [
                {
                  name: 'test',
                  command: 'bun run test',
                  status: 'failed',
                  durationMs: 12,
                  outputTail: gzipped,
                  tests: checkTests([
                    '<testcase classname="s.test.ts" name="a&#0;b"><skipped/></testcase><testcase classname="s.test.ts" name="ab"><skipped/></testcase>'
                  ])
                }
              ]),
              baseline: evidence('main-nul', tree('main-nul'), [
                {
                  ...passed('test'),
                  tests: checkTests(['<testcase classname="s.test.ts" name="a&#0;b"/>'])
                }
              ])
            }
          })
        )
      )

      const [resolved] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select()
            .from(runJournalDeferreds)
            .where(and(eq(runJournalDeferreds.runId, admitted.id), eq(runJournalDeferreds.name, 'verify/verify')))
        )
      )

      const exit = yield* Effect.orDie(decodeJournalExit(resolved?.exitJson ?? null))

      expect(Exit.isSuccess(exit) && exit.value).toMatchObject({
        passed: false,
        checks: expect.arrayContaining([
          expect.objectContaining({
            name: 'test',
            outputTail: 'Received: "\u001f�\b"',
            // A test id holding NUL is stored escaped, still distinct from `ab` and matched to the baseline's run of it.
            skippedSinceBaseline: [storableTestId('s.test.ts > a\u0000b')],
            newNotRun: ['s.test.ts > ab']
          })
        ])
      })
    })
  )

  it.live('exposes skippedRerun on verify results and RunOperations.show, and records held skips run again', () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate(loopSlug, { repoBindingId }))

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, {
            step: 'verify',
            deferredName: 'verify/verify',
            revision: 'head-rerun-skip',
            checks: ['test']
          })
        )
      )
      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

      let claimed = yield* run(claimVerification)

      while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
        const leftover = claimed
        yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
        claimed = yield* run(claimVerification)
      }

      if (claimed === undefined) return yield* Effect.die('no verification claimed')
      const verifying = verificationLease(claimed)

      yield* resolvedFromProfile(verifying)

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.completeVerification(verifying, {
            status: 'completed',
            evidence: {
              head: evidence('head-rerun-skip', tree('head-rerun-skip'), [
                {
                  ...passed('test'),
                  tests: {
                    ...checkTests([
                      '<testcase classname="s.test.ts" name="from-base"><skipped/></testcase><testcase classname="s.test.ts" name="new-skip"><skipped/></testcase><testcase classname="s.test.ts" name="passes"/>'
                    ]),
                    skippedRerun: {
                      skippedTests: ['s.test.ts > from-base', 's.test.ts > new-skip'],
                      failedTests: ['s.test.ts > failed-on-rerun']
                    }
                  }
                }
              ]),
              baseline: evidence('main-rerun-skip', tree('main-rerun-skip'), [
                {
                  ...passed('test'),
                  tests: checkTests([
                    '<testcase classname="s.test.ts" name="from-base"/><testcase classname="s.test.ts" name="passes"/><testcase classname="s.test.ts" name="already-skipped"><skipped/></testcase>'
                  ])
                }
              ])
            }
          })
        )
      )

      const [resolved] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select()
            .from(runJournalDeferreds)
            .where(and(eq(runJournalDeferreds.runId, admitted.id), eq(runJournalDeferreds.name, 'verify/verify')))
        )
      )

      const exit = yield* Effect.orDie(decodeJournalExit(resolved?.exitJson ?? null))

      expect(Exit.isSuccess(exit) && exit.value).toMatchObject({
        checks: expect.arrayContaining([
          expect.objectContaining({
            name: 'test',
            skippedSinceBaseline: ['s.test.ts > from-base'],
            newNotRun: ['s.test.ts > new-skip'],
            skippedRerun: {
              skippedTests: ['s.test.ts > from-base'],
              failedTests: ['s.test.ts > failed-on-rerun']
            }
          })
        ])
      })

      const shown = yield* run(Effect.flatMap(RunOperations, operations => operations.show(admitted.id)))

      expect(shown.evidence.find(entry => entry.name === 'test')).toMatchObject({
        skippedSinceBaseline: ['s.test.ts > from-base'],
        skippedRerun: {
          skippedTests: ['s.test.ts > from-base'],
          failedTests: ['s.test.ts > failed-on-rerun']
        }
      })

      const { run: nextRun, lease: nextLease } = yield* run(orchestrate(loopSlug, { repoBindingId }))

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(nextLease, {
            step: 'verify',
            deferredName: 'verify/verify',
            revision: 'head-next',
            checks: ['test']
          })
        )
      )
      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(nextLease)))

      let nextClaimed = yield* run(claimVerification)

      while (nextClaimed !== undefined && nextClaimed.verification.runId !== nextRun.id) {
        const leftover = nextClaimed
        yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
        nextClaimed = yield* run(claimVerification)
      }

      if (nextClaimed === undefined) return yield* Effect.die('no verification claimed')
      yield* resolvedFromProfile(verificationLease(nextClaimed))

      const known = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.knownEvidence(verificationLease(nextClaimed), [tree('head-rerun-skip'), tree('main-rerun-skip')])
        )
      )

      const held = known.find(entry => entry.tree === tree('head-rerun-skip'))

      expect(known.filter(entry => entry !== held)).toEqual([
        {
          tree: tree('main-rerun-skip'),
          name: 'test',
          command: 'bun run test',
          skippedTests: ['s.test.ts > already-skipped'],
          ranDigests: [testDigest('s.test.ts > from-base'), testDigest('s.test.ts > passes')].sort()
        }
      ])

      // The head's comes whole, so its Runner can run the tests it skipped again and judge them with it.
      expect(held).toEqual({
        tree: tree('head-rerun-skip'),
        name: 'test',
        command: 'bun run test',
        passed: true,
        evidence: {
          ...passed('test'),
          tests: expect.objectContaining({
            skippedTests: ['s.test.ts > from-base', 's.test.ts > new-skip'],
            ranDigests: [testDigest('s.test.ts > passes')]
          })
        }
      })

      const rowAtHead = Effect.flatMap(KitmanDb, db =>
        db
          .select()
          .from(verificationEvidence)
          .where(
            and(
              eq(verificationEvidence.repoBindingId, repoBindingId),
              eq(verificationEvidence.treeFingerprint, tree('head-rerun-skip'))
            )
          )
      )

      const [before] = yield* run(rowAtHead)

      const rechecked = {
        ...passed('test'),
        rechecked: true,
        tests: checkTests([
          '<testcase classname="s.test.ts" name="from-base"/><testcase classname="s.test.ts" name="new-skip"><skipped/></testcase><testcase classname="s.test.ts" name="passes"/>'
        ])
      }

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.completeVerification(verificationLease(nextClaimed), {
            status: 'completed',
            evidence: {
              head: evidence('head-next', tree('head-rerun-skip'), [rechecked]),
              baseline: evidence('main-rerun-skip', tree('main-rerun-skip'), [])
            }
          })
        )
      )

      const after = yield* run(rowAtHead)

      expect(after).toMatchObject([
        { id: before?.id, createdAt: before?.createdAt, testsJson: { skippedTests: ['s.test.ts > new-skip'] } }
      ])

      const shownNext = yield* run(Effect.flatMap(RunOperations, operations => operations.show(nextRun.id)))
      const shownTest = shownNext.evidence.find(entry => entry.name === 'test')

      expect(shownTest).toMatchObject({ status: 'passed', newNotRun: ['s.test.ts > new-skip'] })
      expect(shownTest).not.toHaveProperty('skippedSinceBaseline')
      expect(shownTest).not.toHaveProperty('skippedRerun')
    })
  )

  it.live('stopping a Run cancels its waiting verifications', () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate())

      const started = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, { step: 'verify', deferredName: 'verify/verify', revision: 'head-3' })
        )
      )

      yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(admitted.id)))

      const waiting = yield* run(Effect.flatMap(ProgramRunStore, store => store.waiting(admitted.id)))

      expect(waiting).not.toContainEqual(expect.objectContaining({ verificationId: started.verificationId }))
    })
  )

  const workUnitOf = (workUnitId: string) =>
    Effect.flatMap(KitmanDb, db =>
      db
        .select()
        .from(workUnits)
        .where(eq(workUnits.id, workUnitId))
        .pipe(Effect.map(([unit]) => unit))
    )

  const verificationOf = (verificationId: string) =>
    Effect.flatMap(KitmanDb, db =>
      db
        .select()
        .from(runVerifications)
        .where(eq(runVerifications.id, verificationId))
        .pipe(Effect.map(([verification]) => verification))
    )

  /** The Runners recorded as lost in a verification, one for each loss. */
  const lossesOf = (verificationId: string) =>
    Effect.flatMap(KitmanDb, db =>
      db
        .select({ runnerId: runnerLosses.runnerId })
        .from(runnerLosses)
        .where(eq(runnerLosses.workUnitId, verificationId))
        .pipe(Effect.map(losses => losses.map(loss => loss.runnerId)))
    )

  it.live('stopping a Run cancels its orchestration and leased verification Work Units at the stop time', () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate())

      const { verificationId } = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, {
            step: 'verify',
            deferredName: 'verify/verify',
            revision: 'stopping',
            checks: ['test']
          })
        )
      )

      expect((yield* run(claimVerification))?.verification.id).toBe(verificationId)

      yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(admitted.id)))

      const [stopped] = yield* run(
        Effect.flatMap(KitmanDb, db => db.select().from(runs).where(eq(runs.id, admitted.id)))
      )

      const settled = { status: 'canceled', settledAt: stopped?.completedAt }

      expect(yield* run(workUnitOf(lease.workUnitId))).toMatchObject(settled)
      expect(yield* run(workUnitOf(verificationId))).toMatchObject(settled)
    })
  )

  it.live("the worker's lease expiry offers an expired verification again, however often it expires", () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate())

      const { verificationId } = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, {
            step: 'verify',
            deferredName: 'verify/verify',
            revision: 'expiring',
            checks: ['test']
          })
        )
      )

      // A 60 s lease taken ten minutes ago, as one whose Runner stopped responding.
      const claimLost = Effect.flatMap(ProgramRunStore, store =>
        store.claimVerification({
          workspaceId,
          pool: 'compute',
          teamIds: [teamId],
          runnerId,
          runnerReplicaId: replica,
          capacitySlot: 'slot-1',
          idempotencyKey: createId(),
          leaseDurationSeconds: 60,
          readsProfiles: true,
          now: toDate(wallClockMillis() - 10 * 60_000)
        })
      )

      // Other files' sweeps share the database and skip a lease this one has locked, so whichever sweep takes it, the
      // expiry is done once the lease is gone.
      const expire = Effect.andThen(
        Effect.flatMap(ProgramRunStore, store => store.reofferExpiredLeases()),
        workUnitOf(verificationId).pipe(
          Effect.repeat({
            until: unit => unit?.leaseId === null || unit?.status !== 'active',
            schedule: Schedule.spaced('20 millis')
          })
        )
      )

      expect((yield* run(claimLost))?.verification.id).toBe(verificationId)
      expect((yield* run(expire))?.leaseId).toBeNull()
      expect(yield* run(verificationOf(verificationId))).toMatchObject({ status: 'waiting', attempt: 2 })

      expect((yield* run(claimLost))?.verification.attempt).toBe(2)
      yield* run(expire)
      expect((yield* run(claimLost))?.verification.attempt).toBe(3)
      yield* run(expire)

      expect(yield* run(verificationOf(verificationId))).toMatchObject({ status: 'waiting', attempt: 4 })
      expect((yield* run(workUnitOf(verificationId)))?.status).toBe('active')
      expect(yield* run(lossesOf(verificationId))).toEqual([runnerId, runnerId, runnerId])
      yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(admitted.id)))
    })
  )

  it.live('offers a verification its Runner gives back unrun again, as a lost Runner, until it keeps coming back', () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate())

      const { verificationId } = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, {
            step: 'verify',
            deferredName: 'verify/verify',
            revision: 'stalling',
            checks: ['test']
          })
        )
      )

      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

      const reason = `test made no progress\u0000 with ${apiToken} for 10m. The Runner ended it as an infrastructure failure.`

      const redactedReason =
        'test made no progress with [Secret API_TOKEN] for 10m. The Runner ended it as an infrastructure failure.'

      const claimAndGiveBack = Effect.gen(function* () {
        let claimed = yield* run(claimVerification)

        while (claimed !== undefined && claimed.verification.id !== verificationId) {
          const leftover = claimed
          yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
          claimed = yield* run(claimVerification)
        }

        if (claimed === undefined) return yield* Effect.die('the verification was not offered')
        const held = claimed

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.releaseVerification(verificationLease(held), { reason, failureClass: 'CheckStalled' })
          )
        )
      })

      for (let given = 1; given < 5; given += 1) {
        yield* claimAndGiveBack
        expect(yield* run(verificationOf(verificationId))).toMatchObject({ status: 'waiting', attempt: given + 1 })
        expect(yield* run(workUnitOf(verificationId))).toMatchObject({ status: 'active', leaseId: null })
      }

      yield* claimAndGiveBack

      const expectedSummary = `Its Runner gave the verification back unrun 5 times in a row. The last time: ${redactedReason}`

      expect(yield* run(verificationOf(verificationId))).toMatchObject({
        status: 'failed',
        failureSummary: expectedSummary
      })
      expect((yield* run(workUnitOf(verificationId)))?.status).toBe('failed')
      expect(yield* run(lossesOf(verificationId))).toHaveLength(5)

      const [settled] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select()
            .from(runJournalDeferreds)
            .where(and(eq(runJournalDeferreds.runId, admitted.id), eq(runJournalDeferreds.name, 'verify/verify')))
        )
      )

      expect(settled?.exitJson).toBeDefined()
      expect(encodeUnknownJsonStringSync(settled?.exitJson)).not.toContain(apiToken)

      const exit = yield* decodeJournalExit(settled?.exitJson)

      expect(Exit.isFailure(exit)).toBe(true)

      if (Exit.isFailure(exit))
        expect(Cause.squash(exit.cause)).toEqual(
          JournalStepFailed.make({ step: 'verify', reason: expectedSummary, code: 'CheckStalled' })
        )

      yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(admitted.id)))
    })
  )

  describe('a verification whose check stalls', () => {
    const programs = <A>(use: (store: ProgramRunStore['Service']) => Effect.Effect<A, Error>) =>
      run(Effect.flatMap(ProgramRunStore, use))

    const claimOf = (runId: string) =>
      Effect.gen(function* () {
        for (
          let claimed = yield* run(claimVerification);
          claimed !== undefined;
          claimed = yield* run(claimVerification)
        ) {
          if (claimed.verification.runId === runId) return verificationLease(claimed)
          const leftover = verificationLease(claimed)
          yield* programs(store => store.releaseVerification(leftover))
        }

        return yield* Effect.die('the verification was not offered')
      })

    const verifying = (revision: string) =>
      Effect.gen(function* () {
        const { run: admitted, lease } = yield* run(orchestrate())

        const { verificationId } = yield* programs(store =>
          store.startVerification(lease, {
            step: 'verify',
            deferredName: 'verify/verify',
            revision,
            checks: ['lint', 'test']
          })
        )

        yield* programs(store => store.suspend(lease))

        return { runId: admitted.id, verificationId }
      })

    const stalls = (lease: ProgramLease, finished: readonly TreeEvidence[] = []) =>
      programs(store =>
        store.releaseVerification(lease, {
          reason: 'test made no progress. The Runner ended it as an infrastructure failure.',
          failureClass: 'CheckStalled',
          stalled: { check: 'test', silentMs: 600_000, finished }
        })
      )

    const showOf = (runId: string) => run(Effect.flatMap(RunOperations, operations => operations.show(runId)))

    it.live('keeps the failure of a check that finished for the next try, and shows which check stalled', () =>
      Effect.gen(function* () {
        const at = tree('stalls-once')
        const { runId } = yield* verifying('stalls-once')
        const first = yield* claimOf(runId)
        yield* resolvedFromProfile(first)
        yield* stalls(first, [evidence('stalls-once', at, [{ ...failed('lint'), outputTail: `FAIL ${apiToken}` }])])

        const second = yield* claimOf(runId)
        expect(second.attempt).toBe(2)
        expect(yield* programs(store => store.knownEvidence(second, [at]))).toMatchObject([{ name: 'lint' }])

        yield* programs(store =>
          store.completeVerification(second, {
            status: 'completed',
            evidence: { head: evidence('stalls-once', at, [passed('test')]) }
          })
        )

        const shown = yield* showOf(runId)

        expect(shown.stalledChecks).toMatchObject([{ step: 'verify', check: 'test', silentMs: 600_000, attempt: 1 }])
        expect(shown.evidence.map(({ name, status }) => ({ name, status }))).toEqual([
          { name: 'lint', status: 'failed' },
          { name: 'test', status: 'passed' }
        ])
        expect(encodeUnknownJsonStringSync(shown.evidence)).not.toContain(apiToken)
      })
    )

    it.live('keeps the log of every try under the same name', () =>
      Effect.gen(function* () {
        const { runId } = yield* verifying('stalls-with-logs')

        const keepLog = (lease: ProgramLease, text: string) =>
          run(
            Effect.flatMap(RunFileStore, store =>
              store.slot(
                { workspaceId, runId, verification: lease },
                {
                  step: 'verify',
                  madeBy: 'check',
                  name: 'test.log',
                  contentType: 'text/x-log',
                  byteSize: text.length,
                  sha256: digestSha256(text, 'hex')
                }
              )
            )
          )

        const first = yield* claimOf(runId)
        yield* resolvedFromProfile(first)
        yield* keepLog(first, 'waits for a lock')
        yield* stalls(first)

        const second = yield* claimOf(runId)
        yield* keepLog(second, 'got the lock')
        // A Runner that stops gives the verification back, and the next one starts its checks over.
        yield* programs(store => store.releaseVerification(second))

        yield* keepLog(yield* claimOf(runId), 'got it again')

        const kept = yield* run(Effect.flatMap(RunFileStore, store => store.list({ workspaceId, runId }, {})))

        expect(kept.map(file => [file.name, file.verificationAttempt])).toEqual([
          ['test.log', 1],
          ['test.log', 2],
          ['test.log', 3]
        ])
      })
    )

    it.live('fails naming the check once it stalled on 5 tries, however its Runners stop between them', () =>
      Effect.gen(function* () {
        const at = tree('stalls-always')
        const { runId, verificationId } = yield* verifying('stalls-always')

        for (let given = 1; given <= 5; given += 1) {
          const lease = yield* claimOf(runId)
          yield* resolvedFromProfile(lease)
          yield* stalls(lease, given === 1 ? [evidence('stalls-always', at, [failed('lint')])] : [])

          if (given === 5) break
          expect((yield* run(verificationOf(verificationId)))?.status).toBe('waiting')
          const stopped = yield* claimOf(runId)
          yield* programs(store => store.releaseVerification(stopped))
        }

        const settled = yield* run(verificationOf(verificationId))
        expect(settled?.status).toBe('failed')
        expect(settled?.failureSummary).toContain('The check "test" stalled on 5 tries')
        expect((yield* showOf(runId)).stalledChecks?.map(stall => stall.attempt)).toEqual([1, 3, 5, 7, 9])

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.update(runs).set({ status: 'failed', failureSummary: 'Step verify failed' }).where(eq(runs.id, runId))
          )
        )
        yield* run(Effect.flatMap(RunOperations, operations => operations.resume(runId)))

        const resumed = yield* claimOf(runId)
        // A person's Resume asks for the failures again and gives the check all its tries.
        expect(yield* programs(store => store.knownEvidence(resumed, [at]))).toEqual([])
        yield* stalls(resumed)
        expect((yield* run(verificationOf(verificationId)))?.status).toBe('waiting')
        yield* programs(store => store.stop(runId))
      })
    )
  })

  it.live('keeps a check’s files as made by that check, and its evidence lists their ids and no other Run’s', () =>
    Effect.gen(function* () {
      const log = (fileScope: RunFileScope, name: string) =>
        Effect.flatMap(RunFileStore, store =>
          store.slot(fileScope, {
            step: 'elsewhere',
            madeBy: 'program',
            name,
            contentType: 'text/x-log',
            byteSize: 2,
            sha256: digestSha256('ok', 'hex')
          })
        )

      const other = yield* run(orchestrate())
      const foreign = yield* run(log({ workspaceId, runId: other.run.id, lease: other.lease }, 'test.log'))
      const { run: admitted, lease } = yield* run(orchestrate())

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, {
            step: 'verify',
            deferredName: 'verify/verify',
            revision: 'head-files',
            checks: ['test']
          })
        )
      )
      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

      let claimed = yield* run(claimVerification)

      while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
        const leftover = claimed
        yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
        claimed = yield* run(claimVerification)
      }

      if (claimed === undefined) return yield* Effect.die('no verification claimed')
      const verifying = verificationLease(claimed)
      yield* resolvedFromProfile(verifying)
      const kept = yield* run(log({ workspaceId, runId: admitted.id, verification: verifying }, 'test.log'))

      const [row] = yield* run(
        Effect.flatMap(KitmanDb, db => db.select().from(runFiles).where(eq(runFiles.id, kept.file.id)))
      )

      expect(row).toMatchObject({ madeBy: 'check', verificationId: verifying.workUnitId, step: 'verify' })

      const complete = (fileIds: readonly string[]) =>
        Effect.flatMap(ProgramRunStore, store =>
          store.completeVerification(verifying, {
            status: 'completed',
            evidence: { head: evidence('head-files', tree('head-files'), [{ ...passed('test'), fileIds }]) }
          })
        )

      expect(yield* failure(complete([kept.file.id, foreign.file.id]))).toBe('not_found')

      yield* run(complete([kept.file.id]))

      const shown = yield* run(Effect.flatMap(RunOperations, operations => operations.show(admitted.id)))

      expect(shown.evidence.map(entry => [entry.name, entry.fileIds])).toEqual([['test', [kept.file.id]]])
    })
  )

  it.live("records how a failure's tests compare with a new baseline over what it holds, with that run's log", () =>
    Effect.gen(function* () {
      const [headTree, older, newer] = [tree('compared'), tree('compared-older'), tree('compared-newer')]

      const verifyAt = (baselineTree: string, check: (log: string) => TreeEvidence['checks'][number]) =>
        Effect.gen(function* () {
          const { run: admitted, lease } = yield* run(orchestrate())

          const store = <A>(use: (store: ProgramRunStore['Service']) => Effect.Effect<A, Error>) =>
            run(Effect.flatMap(ProgramRunStore, use))

          yield* store(programs =>
            programs.startVerification(lease, {
              step: 'verify',
              deferredName: 'verify/verify',
              revision: 'compared',
              checks: ['test']
            })
          )
          yield* store(programs => programs.suspend(lease))

          let claimed = yield* run(claimVerification)

          while (claimed !== undefined && claimed.verification.runId !== admitted.id) {
            const leftover = verificationLease(claimed)
            yield* store(programs => programs.releaseVerification(leftover))
            claimed = yield* run(claimVerification)
          }

          if (claimed === undefined) return yield* Effect.die('no verification claimed')
          const verifying = verificationLease(claimed)
          yield* resolvedFromProfile(verifying)

          const log = yield* run(
            Effect.flatMap(RunFileStore, files =>
              files.slot(
                { workspaceId, runId: admitted.id, verification: verifying },
                {
                  step: 'verify',
                  madeBy: 'program',
                  name: 'test.log',
                  contentType: 'text/x-log',
                  byteSize: 2,
                  sha256: digestSha256('ok', 'hex')
                }
              )
            )
          )

          yield* store(programs =>
            programs.completeVerification(verifying, {
              status: 'completed',
              evidence: {
                head: evidence('compared', headTree, [check(log.file.id)]),
                baseline: evidence('compared-main', baselineTree, [])
              }
            })
          )

          const [stored] = yield* run(
            Effect.flatMap(KitmanDb, db =>
              db.select().from(verificationEvidence).where(eq(verificationEvidence.treeFingerprint, headTree))
            )
          )

          const preExisting = run(
            Effect.map(
              Effect.flatMap(RunOperations, operations => operations.show(admitted.id)),
              shown => shown.evidence.map(entry => entry.preExisting)
            )
          )

          return { stored, log: log.file.id, verificationId: verifying.workUnitId, preExisting }
        })

      const compared = (baselineTree: string, atBaseline: 'passed' | 'failed') => ({
        ...failed('test'),
        tests: {
          ...checkTests(['<testcase classname="s.test.ts" name="reads"><failure/></testcase>']),
          failuresSince: { baselineTree, atBaseline }
        }
      })

      const first = yield* verifyAt(older, log => ({ ...compared(older, 'failed'), fileIds: [log] }))
      expect(yield* first.preExisting).toEqual([true])

      const again = yield* verifyAt(newer, () => ({ ...compared(newer, 'passed'), rechecked: true }))
      expect(yield* again.preExisting).toEqual([false])
      expect(yield* first.preExisting).toEqual([true])
      expect(again.stored).toMatchObject({ fileIds: [first.log], verificationId: first.verificationId })

      // One that ran again, which no fresh service judged, still has its comparison and its own log recorded.
      const ran = yield* verifyAt(older, log => ({ ...compared(older, 'failed'), fileIds: [log] }))
      expect(yield* ran.preExisting).toEqual([true])
      expect(yield* again.preExisting).toEqual([false])
      expect(ran.stored).toMatchObject({ fileIds: [ran.log], verificationId: ran.verificationId })
    })
  )

  describe('a command Step', () => {
    const commander = () => run(orchestrate(commanderSlug, { repoBindingId: commandRepoBindingId }))

    const startCommand = (lease: ProgramLease, step: string, command: CommandSpec) =>
      run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, { step, deferredName: `command/${step}`, command })
        )
      )

    const settledAs = (runId: string, deferredName: string) =>
      Effect.gen(function* () {
        const [deferred] = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select()
              .from(runJournalDeferreds)
              .where(and(eq(runJournalDeferreds.runId, runId), eq(runJournalDeferreds.name, deferredName)))
          )
        )

        return deferred === undefined ? undefined : yield* Effect.orDie(decodeJournalExit(deferred.exitJson))
      })

    /** Claims the Run's next verification as a Runner that runs commands, letting other Runs' go. */
    const claimCommand = (
      runId: string,
      runsCommands = true,
      personalOwnerUserId?: string,
      readsProfiles = true,
      pushesFinishedWork = true,
      buildArchitecture?: BuildArchitecture
    ) =>
      Effect.gen(function* () {
        const claim = Effect.flatMap(ProgramRunStore, store =>
          store.claimVerification({
            ...(personalOwnerUserId === undefined ? undefined : { personalOwnerUserId }),
            workspaceId,
            pool: 'compute',
            teamIds: [teamId],
            runnerId,
            runnerReplicaId: replica,
            capacitySlot: 'slot-1',
            idempotencyKey: createId(),
            leaseDurationSeconds: 60,
            measures: true,
            resolves: true,
            readsVersions: true,
            runsCommands,
            readsProfiles,
            pushesFinishedWork,
            ...(buildArchitecture === undefined ? undefined : { buildArchitecture })
          })
        )

        let claimed = yield* run(claim)

        while (claimed !== undefined && claimed.verification.runId !== runId) {
          const leftover = claimed
          yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(leftover))))
          claimed = yield* run(claim)
        }

        return claimed
      })

    const exited = {
      status: 'exited' as const,
      exitCode: 0,
      lastLine: 'wrote CHANGELOG.md',
      outputTail: 'wrote CHANGELOG.md',
      durationMs: 40
    }

    it.live("leaves a command for its Runner to look up in the base branch's Repository Profile", () =>
      Effect.gen(function* () {
        const { run: admitted, lease } = yield* commander()

        yield* startCommand(lease, 'unapproved', { run: 'changelog' })
        yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

        expect(yield* settledAs(admitted.id, 'command/unapproved')).toBeUndefined()

        const claimed = yield* claimCommand(admitted.id)

        if (claimed === undefined) return yield* Effect.die('the command was not offered')
        // Kitman holds no command line; the Runner reads it from the Profile.
        expect(claimed.verification.checksJson).toEqual([])

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.completeVerification(verificationLease(claimed), {
              status: 'completed',
              evidence: {
                head: { revision: 'c'.repeat(40), tree: tree('command'), checks: [] },
                commanded: { status: 'missing' }
              }
            })
          )
        )

        expect(yield* settledAs(admitted.id, 'command/unapproved')).toEqual(Exit.succeed({ status: 'missing' }))
      })
    )

    describe('for one platform', () => {
      const withRelease = (lease: ProgramLease, step: string, command: CommandSpec) =>
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(lease, {
            step,
            deferredName: `command/${step}`,
            revision: 'c'.repeat(40),
            command
          })
        )

      const buildFor = (step: string, command: Pick<CommandSpec, 'platform' | 'emulate'>) =>
        Effect.gen(function* () {
          const { run: admitted, lease } = yield* commander()
          yield* run(
            withRelease(lease, step, {
              run: 'build',
              ...command,
              ...(command.platform === undefined ? undefined : { tag: 'v1.2.0' })
            })
          )
          yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

          return admitted.id
        })

      const claimedOn = (runId: string, architecture?: BuildArchitecture) =>
        claimCommand(runId, true, undefined, true, true, architecture)

      const offeredOn = (runId: string, buildArchitecture: BuildArchitecture | undefined) =>
        Effect.map(
          run(
            Effect.flatMap(KitmanDb, db =>
              db
                .select({ id: workUnits.id })
                .from(workUnits)
                .where(
                  and(
                    eq(workUnits.runId, runId),
                    offeredVerification(
                      db,
                      {
                        workspaceId,
                        teamIds: [teamId],
                        runnerId,
                        runsCommands: true,
                        readsProfiles: true,
                        buildArchitecture
                      },
                      toDate(wallClockMillis())
                    )
                  )
                )
            )
          ),
          rows => rows.length === 1
        )

      it.live('is offered only to a Runner of its architecture, and with `emulate` to one that may emulate it', () =>
        Effect.gen(function* () {
          const offered = (step: string, command: Pick<CommandSpec, 'platform' | 'emulate'>) =>
            Effect.gen(function* () {
              const runId = yield* buildFor(step, command)

              return yield* Effect.filter([undefined, 'amd64', 'arm64'] as const, architecture =>
                offeredOn(runId, architecture)
              )
            })

          expect(yield* offered('arm64', { platform: 'linux/arm64' })).toEqual(['arm64'])
          expect(yield* offered('arm64-emulated', { platform: 'linux/arm64', emulate: true })).toEqual([
            'amd64',
            'arm64'
          ])
          expect(yield* offered('amd64', { platform: 'linux/amd64' })).toEqual(['amd64'])
          // Emulating amd64 on arm64 was never tried.
          expect(yield* offered('amd64-emulated', { platform: 'linux/amd64', emulate: true })).toEqual(['amd64'])
          expect(yield* offered('no-platform', {})).toEqual([undefined, 'amd64', 'arm64'])
        })
      )

      it.live('is refused on the server for any other command, storing none', () =>
        Effect.gen(function* () {
          const { run: admitted, lease } = yield* commander()

          for (const name of ['test', 'deploy'])
            expect(
              yield* failure(
                Effect.flatMap(ProgramRunStore, store =>
                  store.startVerification(lease, {
                    step: name,
                    deferredName: `command/${name}`,
                    command: { run: name, platform: 'linux/arm64', tag: 'v1.2.0' }
                  })
                )
              )
            ).toBe('step_refused')

          const stored = yield* run(
            Effect.flatMap(KitmanDb, db =>
              db
                .select({ id: runVerifications.id })
                .from(runVerifications)
                .where(eq(runVerifications.runId, admitted.id))
            )
          )

          expect(stored).toEqual([])
        })
      )

      it.live('is claimed by a Runner of its architecture, with its platform, and passed over by the others', () =>
        Effect.gen(function* () {
          const runId = yield* buildFor('claimed', { platform: 'linux/arm64' })

          expect(yield* claimedOn(runId)).toBeUndefined()
          expect(yield* claimedOn(runId, 'amd64')).toBeUndefined()

          const claimed = yield* claimedOn(runId, 'arm64')

          expect(claimed?.verification.commandJson).toEqual({
            run: 'build',
            platform: 'linux/arm64',
            tag: 'v1.2.0'
          })
        })
      )

      it.live('ends interrupted once its Runner stopped, though no other of its architecture is left', () =>
        Effect.gen(function* () {
          const runId = yield* buildFor('cut-off', { platform: 'linux/arm64' })
          const claimed = yield* claimedOn(runId, 'arm64')

          if (claimed === undefined) return yield* Effect.die('the build was not offered')

          yield* run(
            Effect.flatMap(KitmanDb, db =>
              db
                .update(workUnits)
                .set({ leaseExpiresAt: toDate(wallClockMillis() - 120_000) })
                .where(eq(workUnits.id, claimed.verification.id))
            )
          )

          expect(yield* claimedOn(runId, 'amd64')).toBeUndefined()
          expect(yield* settledAs(runId, 'command/cut-off')).toEqual(Exit.succeed({ status: 'interrupted' }))
        })
      )
    })

    it.live(
      "lets any Runner find the deploy command missing, and offers one it found only to the Run owner's personal Runner",
      () =>
        Effect.gen(function* () {
          const { run: admitted, lease } = yield* commander()

          yield* startCommand(lease, 'deploy', { run: 'deploy', args: ['v1.4.0'] })
          yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

          const offeredTo = (personalOwnerUserId?: string) =>
            Effect.map(
              run(
                Effect.flatMap(KitmanDb, db =>
                  db
                    .select({ id: workUnits.id })
                    .from(workUnits)
                    .where(
                      and(
                        eq(workUnits.runId, admitted.id),
                        offeredVerification(
                          db,
                          {
                            workspaceId,
                            teamIds: [teamId],
                            runnerId,
                            runsCommands: true,
                            readsProfiles: true,
                            ...(personalOwnerUserId === undefined ? undefined : { personalOwnerUserId })
                          },
                          toDate(wallClockMillis())
                        )
                      )
                    )
                )
              ),
              rows => rows.length
            )

          expect(yield* offeredTo()).toBe(1)

          const looking = yield* claimCommand(admitted.id)

          if (looking === undefined) return yield* Effect.die('the deploy command was not offered')
          expect(looking.runsDeployScript).toBe(false)

          yield* run(
            Effect.flatMap(ProgramRunStore, store =>
              store.completeVerification(verificationLease(looking), {
                status: 'completed',
                evidence: {
                  head: { revision: 'b'.repeat(40), tree: tree('main'), checks: [] },
                  deployScriptFound: true
                }
              })
            )
          )

          expect(yield* settledAs(admitted.id, 'command/deploy')).toBeUndefined()
          expect(yield* offeredTo()).toBe(0)
          expect(yield* offeredTo('user-2')).toBe(0)
          expect(yield* offeredTo('user-1')).toBe(1)

          const owners = yield* claimCommand(admitted.id, true, 'user-1')

          if (owners === undefined) return yield* Effect.die('the found deploy command was not offered')
          expect(owners.runsDeployScript).toBe(true)
        })
    )

    it.live('settles the deploy command as missing when a shared Runner finds no file', () =>
      Effect.gen(function* () {
        const { run: admitted, lease } = yield* commander()

        yield* startCommand(lease, 'deploy', { run: 'deploy', args: ['v1.4.0'] })
        yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

        const looking = yield* claimCommand(admitted.id)

        if (looking === undefined) return yield* Effect.die('the deploy command was not offered')

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.completeVerification(verificationLease(looking), {
              status: 'completed',
              evidence: {
                head: { revision: 'b'.repeat(40), tree: tree('main'), checks: [] },
                commanded: { status: 'missing' }
              }
            })
          )
        )

        expect(yield* settledAs(admitted.id, 'command/deploy')).toEqual(Exit.succeed({ status: 'missing' }))
      })
    )

    it.live(
      "gives the deploy command no command line, for the Runner to read from the base branch's Repository Profile",
      () =>
        Effect.gen(function* () {
          const { run: admitted, lease } = yield* commander()

          yield* startCommand(lease, 'deploy', { run: 'deploy', args: ['v1.4.0'] })
          yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

          const claimed = yield* claimCommand(admitted.id, true, 'user-1')

          if (claimed === undefined) return yield* Effect.die('the deploy command was not offered')
          expect(claimed.verification.checksJson).toEqual([])
          expect(claimed.verification.commandJson).toEqual({ run: 'deploy', args: ['v1.4.0'] })
          yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(claimed))))
        })
    )

    it.live('runs a command once, on a Runner that runs commands, and verify never runs it as a check', () =>
      Effect.gen(function* () {
        const { run: admitted, lease } = yield* commander()
        const args = ['since v1.0.0', 'a; rm -rf /']

        const started = yield* startCommand(lease, 'changelog', { run: 'changelog', args })
        expect(yield* startCommand(lease, 'changelog', { run: 'changelog', args })).toEqual(started)

        const verifier = yield* commander()

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.startVerification(verifier.lease, {
              step: 'verify',
              deferredName: 'verify/verify',
              checks: ['changelog']
            })
          )
        )
        yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(verifier.lease)))
        expect(
          yield* run(
            resolvedChecksOf(verifier.run.id, {
              file: 'kitman.config.ts',
              checks: [{ name: 'test', command: 'bun run test' }]
            })
          )
        ).toEqual({ refused: 'Not a check of kitman.config.ts: changelog' })
        yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(verifier.run.id)))
        yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

        expect(yield* claimCommand(admitted.id, false)).toBeUndefined()
        // An older Runner would not read the command from the base branch's Repository Profile.
        expect(yield* claimCommand(admitted.id, true, undefined, false)).toBeUndefined()

        const claimed = yield* claimCommand(admitted.id)

        if (claimed === undefined) return yield* Effect.die('the command was not offered')
        expect(claimed.verification.commandJson).toEqual({ run: 'changelog', args })
        expect(claimed.verification.checksJson).toEqual([])

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.completeVerification(verificationLease(claimed), {
              status: 'completed',
              evidence: { head: { revision: 'c'.repeat(40), tree: tree('command'), checks: [] }, commanded: exited }
            })
          )
        )

        expect(yield* settledAs(admitted.id, 'command/changelog')).toEqual(Exit.succeed(exited))
      })
    )

    it.live('is offered again, not ended, when its Runner gives it back unstarted', () =>
      Effect.gen(function* () {
        const { run: admitted, lease } = yield* commander()

        yield* startCommand(lease, 'unstarted', { run: 'unstarted' })
        yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

        const first = yield* claimCommand(admitted.id)

        if (first === undefined) return yield* Effect.die('the command was not offered')
        yield* run(
          Effect.flatMap(ProgramRunStore, store => store.releaseUnstarted(verificationLease(first), 'verification'))
        )

        expect(yield* settledAs(admitted.id, 'command/unstarted')).toBeUndefined()

        const again = yield* claimCommand(admitted.id)

        expect(again?.verification).toMatchObject({ id: first.verification.id, attempt: first.verification.attempt })
      })
    )

    it.live(
      'is offered again, waiting longer each time, when its repository could not be fetched, five times at most',
      () =>
        Effect.gen(function* () {
          const { run: admitted, lease } = yield* commander()
          const { verificationId } = yield* startCommand(lease, 'unfetched', { run: 'unfetched' })
          yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

          const reason = "git failed: error: cannot lock ref 'refs/remotes/origin/main'"
          const waits: number[] = []

          const giveBack = Effect.gen(function* () {
            const claimed = yield* claimCommand(admitted.id)

            if (claimed === undefined) return yield* Effect.die('the command was not offered')
            const before = wallClockMillis()

            yield* run(
              Effect.flatMap(ProgramRunStore, store =>
                store.releaseUnstarted(verificationLease(claimed), 'verification', { reason })
              )
            )

            return before
          })

          for (let restart = 0; restart < 5; restart += 1) {
            const before = yield* giveBack
            const unit = yield* run(workUnitOf(verificationId))

            expect(unit).toMatchObject({ status: 'active', leaseId: null })
            waits.push(Math.round(((unit?.wakeAt?.getTime() ?? 0) - before) / 60_000))
            expect(yield* claimCommand(admitted.id)).toBeUndefined()

            // As once the wait has ended.
            yield* run(
              Effect.flatMap(KitmanDb, db =>
                db
                  .update(workUnits)
                  .set({ wakeAt: toDate(wallClockMillis() - 1_000) })
                  .where(eq(workUnits.id, verificationId))
              )
            )
          }

          expect(waits).toEqual([1, 2, 4, 8, 16])
          expect(yield* settledAs(admitted.id, 'command/unfetched')).toBeUndefined()

          yield* giveBack

          const settled = yield* settledAs(admitted.id, 'command/unfetched')

          expect(settled !== undefined && Exit.isFailure(settled) && Cause.squash(settled.cause)).toEqual(
            JournalStepFailed.make({
              step: 'unfetched',
              reason: `The Runner could not fetch the repository again after 5 fresh starts: ${reason}`,
              code: 'ForgeUnreachable'
            })
          )
          expect(yield* run(lossesOf(verificationId))).toEqual([])
        })
    )

    it.live('wakes the Runners for a verification once its wait after a fetch that failed has ended', () =>
      Effect.gen(function* () {
        const { run: admitted, lease } = yield* commander()
        const { verificationId } = yield* startCommand(lease, 'waited', { run: 'waited' })

        yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

        const claimed = yield* claimCommand(admitted.id)

        if (claimed === undefined) return yield* Effect.die('the command was not offered')
        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.releaseUnstarted(verificationLease(claimed), 'verification', { reason: 'cannot lock ref' })
          )
        )
        yield* run(
          Effect.flatMap(ProgramRunStore, store => store.fireDueClocks(toDate(wallClockMillis() + 2 * 60_000)))
        )

        expect((yield* run(workUnitOf(verificationId)))?.wakeAt).toBeNull()
        expect((yield* claimCommand(admitted.id))?.verification.id).toBe(verificationId)
      })
    )

    it.live('ends interrupted, and is not offered again, when its Runner stops while it runs', () =>
      Effect.gen(function* () {
        const { run: admitted, lease } = yield* commander()

        yield* startCommand(lease, 'lapsed', { run: 'smoke' })
        yield* startCommand(lease, 'released', { run: 'smoke' })
        yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

        const first = yield* claimCommand(admitted.id)
        const second = yield* claimCommand(admitted.id)

        if (first === undefined || second === undefined) return yield* Effect.die('the commands were not offered')

        const lapsed = first.verification.deferredName === 'command/lapsed' ? first : second
        const released = lapsed === first ? second : first

        yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(released))))

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(workUnits)
              .set({ leaseExpiresAt: toDate(wallClockMillis() - 60_000) })
              .where(eq(workUnits.id, lapsed.verification.id))
          )
        )

        expect(yield* claimCommand(admitted.id)).toBeUndefined()
        expect(yield* settledAs(admitted.id, 'command/lapsed')).toEqual(Exit.succeed({ status: 'interrupted' }))
        expect(yield* settledAs(admitted.id, 'command/released')).toEqual(Exit.succeed({ status: 'interrupted' }))
      })
    )

    it.live('offers no second deploy attempt until 30 seconds after the lease of the first ended', () =>
      Effect.gen(function* () {
        const { run: admitted, lease } = yield* commander()

        yield* startCommand(lease, 'run/command', { run: 'deploy', args: ['v1.4.0'] })
        yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

        const first = yield* claimCommand(admitted.id, true, 'user-1')

        if (first === undefined) return yield* Effect.die('the deploy command was not offered')

        // The sweep and a claim each end a lost command.
        const settledAfterLeaseEnd = (seconds: number) =>
          Effect.gen(function* () {
            yield* run(
              Effect.flatMap(KitmanDb, db =>
                db
                  .update(workUnits)
                  .set({ leaseExpiresAt: toDate(wallClockMillis() - seconds * 1_000) })
                  .where(eq(workUnits.id, first.verification.id))
              )
            )
            yield* run(Effect.flatMap(ProgramRunStore, store => store.reofferExpiredLeases()))
            expect(yield* claimCommand(admitted.id, true, 'user-1')).toBeUndefined()

            return yield* settledAs(admitted.id, 'command/run/command')
          })

        // The program starts the next attempt once the first has settled.
        expect(yield* settledAfterLeaseEnd(1)).toBeUndefined()
        expect(yield* settledAfterLeaseEnd(20)).toBeUndefined()
        expect(yield* settledAfterLeaseEnd(31)).toEqual(Exit.succeed({ status: 'interrupted' }))
      })
    )

    it.live('shows an interrupted deploy command as stopped in the Run graph before its rerun succeeds', () =>
      Effect.gen(function* () {
        const { run: admitted, lease } = yield* commander()

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.recordActivity(lease, { name: 'command/run/command', attempt: 1, exit: journalSuccess(null) })
          )
        )
        yield* startCommand(lease, 'run/command', { run: 'deploy', args: ['v1.4.0'] })
        yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

        const first = yield* claimCommand(admitted.id, true, 'user-1')

        if (first === undefined) return yield* Effect.die('the deploy command was not offered')

        yield* run(Effect.flatMap(ProgramRunStore, store => store.releaseVerification(verificationLease(first))))
        expect(yield* settledAs(admitted.id, 'command/run/command')).toEqual(Exit.succeed({ status: 'interrupted' }))

        const resumed = yield* run(
          Effect.gen(function* () {
            const store = yield* ProgramRunStore

            for (let tries = 0; tries < 20; tries++) {
              const claimed = yield* store.claimOrchestration({
                workspaceId,
                teamIds: [teamId],
                runnerId,
                runnerReplicaId: replica,
                capacitySlot: 'slot-1',
                idempotencyKey: createId(),
                leaseDurationSeconds: 60
              })

              if (claimed === undefined) break

              if (claimed.runId === admitted.id) return leaseOf(claimed)
              yield* store.suspend(leaseOf(claimed))
            }

            return yield* Effect.die(`no resumed orchestration for ${admitted.id}`)
          })
        )

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.recordActivity(resumed, { name: 'command/run/command:2', attempt: 1, exit: journalSuccess(null) })
          )
        )
        yield* startCommand(resumed, 'run/command:2', { run: 'deploy', args: ['v1.4.0'] })
        yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(resumed)))

        const second = yield* claimCommand(admitted.id, true, 'user-1')

        if (second === undefined) return yield* Effect.die('the rerun deploy command was not offered')

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.completeVerification(verificationLease(second), {
              status: 'completed',
              evidence: {
                head: { revision: 'd'.repeat(40), tree: tree('deploy-rerun'), checks: [] },
                commanded: exited
              }
            })
          )
        )

        const shown = yield* run(Effect.flatMap(RunOperations, operations => operations.show(admitted.id)))
        const nodes = shown.graph.columns.flat()

        expect(nodes.find(node => node.id === 'command/run/command')).toMatchObject({
          status: 'stopped',
          outcome: 'interrupted'
        })
        expect(nodes.find(node => node.id === 'command/run/command:2')).toMatchObject({ status: 'succeeded' })
      })
    )

    it.live('is refused to a Run whose Loop was not granted run_command', () =>
      Effect.gen(function* () {
        const { lease } = yield* run(orchestrate(loopSlug, { repoBindingId: commandRepoBindingId }))

        expect(
          yield* failure(
            Effect.flatMap(ProgramRunStore, store =>
              store.startVerification(lease, { step: 'c', deferredName: 'command/c', command: { run: 'changelog' } })
            )
          )
        ).toBe('capability_denied')
      })
    )

    it.live(
      'refuses on the server a Secret the Loop does not declare, and a Secret value passed in env or args, storing none',
      () =>
        Effect.gen(function* () {
          const { run: admitted, lease } = yield* commander()

          const refused = (step: string, command: CommandSpec) =>
            failure(
              Effect.flatMap(ProgramRunStore, store =>
                store.startVerification(lease, { step, deferredName: `command/${step}`, command })
              )
            )

          expect(yield* refused('undeclared', { run: 'deploy-smoke', secrets: ['DEPLOY_KEY'] })).toBe(
            'capability_denied'
          )
          expect(yield* refused('in-env', { run: 'deploy-smoke', env: { TOKEN: apiToken } })).toBe('capability_denied')
          expect(yield* refused('in-args', { run: 'deploy-smoke', args: [`--token=${apiToken}`] })).toBe(
            'capability_denied'
          )

          yield* startCommand(lease, 'plain', { run: 'deploy-smoke', env: { TOKEN: 'not-a-secret' } })

          const held = yield* run(
            Effect.flatMap(KitmanDb, db =>
              db
                .select({ deferredName: runVerifications.deferredName })
                .from(runVerifications)
                .where(eq(runVerifications.runId, admitted.id))
            )
          )

          expect(held.map(row => row.deferredName)).toEqual(['command/plain'])
        })
    )

    it.live('pushes to the Run’s branch only in a Loop that writes its checkout, and moves the Run’s head', () =>
      Effect.gen(function* () {
        const writer = yield* run(orchestrate(writerSlug, { repoBindingId: commandRepoBindingId }))
        const reader = yield* commander()

        yield* startCommand(writer.lease, 'bump', { run: 'bump', args: ['1.2.3'] })
        yield* startCommand(reader.lease, 'bump', { run: 'bump', args: ['1.2.3'] })
        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.startVerification(writer.lease, {
              step: 'at-tag',
              deferredName: 'command/at-tag',
              revision: 'v1.0.0',
              command: { run: 'bump' }
            })
          )
        )
        yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(writer.lease)))
        yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(reader.lease)))

        const runOf = (runId: string) =>
          run(Effect.flatMap(KitmanDb, db => db.select().from(runs).where(eq(runs.id, runId)))).pipe(
            Effect.map(([row]) => row)
          )

        const branch = (yield* runOf(writer.run.id))?.branch

        if (branch === null || branch === undefined) return yield* Effect.die('the writing Run has no branch')

        const writes = yield* claimCommand(writer.run.id)
        const atTag = yield* claimCommand(writer.run.id)
        const reads = yield* claimCommand(reader.run.id)

        if (writes === undefined || atTag === undefined || reads === undefined)
          return yield* Effect.die('the commands were not offered')

        const [bumped, tagged] = writes.verification.deferredName === 'command/bump' ? [writes, atTag] : [atTag, writes]

        expect(bumped.verification.commandJson).toEqual({
          run: 'bump',
          args: ['1.2.3'],
          branch,
          runBase: expect.stringMatching(/^origin\//u)
        })
        expect(tagged.verification.commandJson).toEqual({ run: 'bump' })
        expect(reads.verification.commandJson).toEqual({ run: 'bump', args: ['1.2.3'] })

        const pushed = 'd'.repeat(40)

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.completeVerification(verificationLease(bumped), {
              status: 'completed',
              evidence: {
                head: { revision: 'c'.repeat(40), tree: tree('bump'), checks: [] },
                commanded: exited,
                pushed,
                boundary: {
                  kind: 'change',
                  changedPaths: ['VERSION'],
                  omittedPaths: 0,
                  files: [{ path: 'VERSION', excerpt: '+1.2.3', redacted: false, truncated: false }],
                  truncated: false
                }
              }
            })
          )
        )

        expect((yield* runOf(writer.run.id))?.headRevision).toBe(pushed)
        expect(yield* settledAs(writer.run.id, 'command/bump')).toEqual(Exit.succeed(exited))

        // Its change reaches Oversight as an agent Step's does.
        const boundaries = yield* run(
          Effect.flatMap(KitmanDb, db => db.select().from(runBoundaries).where(eq(runBoundaries.runId, writer.run.id)))
        )

        expect(boundaries).toEqual([
          expect.objectContaining({
            stepAttemptId: bumped.verification.id,
            stepKey: 'bump',
            evidenceJson: expect.objectContaining({ kind: 'change', changedPaths: ['VERSION'] })
          })
        ])
      })
    )

    it.live('begins the Run’s change where a command that pushed before its first agent Step began', () =>
      Effect.gen(function* () {
        const writer = yield* run(orchestrate(writerSlug, { repoBindingId: commandRepoBindingId }))

        const runOf = run(
          Effect.flatMap(KitmanDb, db => db.select().from(runs).where(eq(runs.id, writer.run.id)))
        ).pipe(Effect.map(([row]) => row))

        // A Run on an Epic's branch begins its change from that branch, not the default one.
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.update(runs).set({ baseBranch: 'feature/epic', headRevision: null }).where(eq(runs.id, writer.run.id))
          )
        )
        yield* startCommand(writer.lease, 'codegen', { run: 'codegen' })
        yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(writer.lease)))

        const claimed = yield* claimCommand(writer.run.id)

        if (claimed === undefined) return yield* Effect.die('the command was not offered')

        expect(claimed.verification.commandJson).toMatchObject({ runBase: 'origin/feature/epic' })

        const pushed = 'e'.repeat(40)

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.completeVerification(verificationLease(claimed), {
              status: 'completed',
              evidence: {
                head: { revision: 'c'.repeat(40), tree: tree('codegen'), checks: [] },
                commanded: exited,
                pushed
              }
            })
          )
        )

        // The next agent Step starts from the command's commit, as it records.
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.insert(stepAttempts).values({
              id: `${writer.run.id}-agent`,
              workspaceId,
              teamId,
              runId: writer.run.id,
              stepKey: 'build',
              sequence: 0,
              required: true,
              outputRejections: 0,
              reviewEvidenceJson: [],
              attempt: 1,
              status: 'waiting',
              inputManifestJson: {
                manifestVersion: 1,
                assembledAt: toDate(wallClockMillis()).toISOString(),
                entries: []
              },
              executionJson: { agent: { id: 'agent' }, metadata: {} },
              checkout: 'write',
              baseRevision: pushed
            })
          )
        )

        const after = yield* runOf

        if (after === undefined) return yield* Effect.die('the Run is gone')

        expect(after.headRevision).toBe(pushed)
        expect(yield* run(Effect.flatMap(KitmanDb, db => runBaseRevisionIn(db, after, 'main')))).toBe(
          'origin/feature/epic'
        )
      })
    )

    it.live('redacts a settled result of the Run’s Secrets and keeps it within its limits', () =>
      Effect.gen(function* () {
        const { run: admitted, lease } = yield* commander()

        yield* startCommand(lease, 'printer', { run: 'printer' })
        yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

        const claimed = yield* claimCommand(admitted.id)

        if (claimed === undefined) return yield* Effect.die('the command was not offered')

        const printed = `${'x'.repeat(commandTextLimit - apiToken.length)}${apiToken}`

        yield* run(
          Effect.flatMap(ProgramRunStore, store =>
            store.completeVerification(verificationLease(claimed), {
              status: 'completed',
              evidence: {
                head: { revision: 'c'.repeat(40), tree: tree('printer'), checks: [] },
                commanded: { ...exited, lastLine: printed, outputTail: printed }
              }
            })
          )
        )

        const settled = yield* settledAs(admitted.id, 'command/printer')
        const result = settled !== undefined && Exit.isSuccess(settled) ? settled.value : undefined

        expect(Schema.is(CommandResult)(result)).toBe(true)

        if (!Schema.is(CommandResult)(result) || result.status !== 'exited')
          return yield* Effect.die('the command did not settle as exited')

        expect(result.outputTail).toHaveLength(commandTextLimit)
        expect(result.outputTail.endsWith('[Secret API_TOKEN]')).toBe(true)
        expect(result.lastLine).not.toContain(apiToken)
      })
    )
  })

  describe('finished work whose push the forge refused for a workflow file', () => {
    const file = '.github/workflows/images.yml'

    const withStore = <A>(use: (store: ProgramRunStore['Service']) => Effect.Effect<A, Error>) =>
      Effect.flatMap(ProgramRunStore, use)

    const commanded = {
      status: 'exited' as const,
      exitCode: 0,
      lastLine: 'regenerated',
      outputTail: `regenerated with ${apiToken}`,
      durationMs: 40
    }

    const redacted = { ...commanded, outputTail: 'regenerated with [Secret API_TOKEN]' }

    const commit = 'd'.repeat(40)

    const head = { revision: 'c'.repeat(40), tree: tree('regenerated'), checks: [] }

    const heldAs = (lease: ProgramLease, evidence: VerificationEvidence) => ({
      file,
      missing: 'workflows permission' as const,
      ref: `refs/kitman/checkpoints/run/${lease.workUnitId}`,
      revision: 'e'.repeat(40),
      commit,
      evidence
    })

    /** Claims the Run's next verification, letting other Runs' go; one that waits is not offered. */
    const claimOf = (runId: string, pushesFinishedWork = true) =>
      Effect.gen(function* () {
        const claim = (pool: 'io' | 'compute') =>
          withStore(store =>
            store.claimVerification({
              workspaceId,
              pool,
              teamIds: [teamId],
              runnerId,
              runnerReplicaId: replica,
              capacitySlot: 'slot-1',
              idempotencyKey: createId(),
              leaseDurationSeconds: 60,
              runsCommands: true,
              readsProfiles: true,
              pushesFinishedWork
            })
          )

        for (const pool of ['io', 'compute'] as const)
          for (let claimed = yield* run(claim(pool)); claimed !== undefined; claimed = yield* run(claim(pool))) {
            if (claimed.verification.runId === runId) return claimed
            const leftover = verificationLease(claimed)
            // Settled, as one given back would be claimed again.
            yield* run(
              withStore(store =>
                store.completeVerification(leftover, { status: 'canceled', failureSummary: 'Left by another test' })
              )
            )
          }

        return undefined
      })

    const claimedOf = (runId: string) =>
      Effect.gen(function* () {
        return (yield* claimOf(runId)) ?? (yield* Effect.die('the verification was not offered'))
      })

    const askedOf = (runId: string) =>
      run(
        Effect.flatMap(KitmanDb, db =>
          db.select().from(questions).where(eq(questions.runId, runId)).orderBy(asc(questions.createdAt))
        )
      )

    const answer = (runId: string, value: string) =>
      Effect.gen(function* () {
        const open = (yield* askedOf(runId)).find(({ status }) => status === 'open')

        yield* run(
          withStore(store =>
            store.answerQuestion({
              questionId: open?.id ?? '',
              value,
              answeredByUserId: 'user-1',
              idempotencyKey: createId()
            })
          )
        )
      })

    const settledAs = (runId: string, deferredName: string) =>
      Effect.gen(function* () {
        const [deferred] = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select()
              .from(runJournalDeferreds)
              .where(and(eq(runJournalDeferreds.runId, runId), eq(runJournalDeferreds.name, deferredName)))
          )
        )

        return deferred === undefined ? undefined : yield* Effect.orDie(decodeJournalExit(deferred.exitJson))
      })

    /** A command that finished, was held and asked about, and was given back by its Runner. */
    const heldCommand = Effect.gen(function* () {
      const writer = yield* run(orchestrate(writerSlug, { repoBindingId: commandRepoBindingId }))

      yield* run(
        withStore(store =>
          store.startVerification(writer.lease, {
            step: 'regenerate',
            deferredName: 'command/regenerate',
            command: { run: 'regenerate' }
          })
        )
      )
      yield* run(withStore(store => store.suspend(writer.lease)))
      const lease = verificationLease(yield* claimedOf(writer.run.id))
      const held = heldAs(lease, { head, commanded })
      yield* run(withStore(store => store.holdRefusedPush(lease, held)))
      // A lost reply is asked again.
      yield* run(withStore(store => store.holdRefusedPush(lease, held)))
      yield* run(withStore(store => store.releaseVerification(lease)))

      return { runId: writer.run.id, held }
    })

    it.live('asks a person once about a finished command, and offers it to no Runner until they answer', () =>
      Effect.gen(function* () {
        const { runId, held } = yield* heldCommand
        const [question, ...others] = yield* askedOf(runId)

        expect(others).toEqual([])
        expect(question).toMatchObject({
          status: 'open',
          humanOnly: true,
          refusedPush: 'finished',
          stepKey: 'regenerate',
          options: ['Permission granted', 'Commit pushed']
        })

        for (const named of [file, '`workflows` permission', commit, `git fetch origin ${held.ref}`])
          expect(question?.prompt).toContain(named)

        expect(question?.prompt).not.toContain('--force')
        expect(yield* settledAs(runId, 'command/regenerate')).toBeUndefined()
        expect(yield* claimOf(runId)).toBeUndefined()
      })
    )

    it.live('goes on from the held command once answered, on a Runner that pushes it, even after one is lost', () =>
      Effect.gen(function* () {
        const { runId, held } = yield* heldCommand
        yield* answer(runId, 'Commit pushed')

        // The Run waits for the push, not for the answer.
        expect(yield* settledAs(runId, 'command/regenerate')).toBeUndefined()
        expect(yield* claimOf(runId, false)).toBeUndefined()

        const pushing = yield* claimedOf(runId)
        expect(pushing.verification.heldWorkJson).toEqual({
          ref: held.ref,
          revision: held.revision,
          evidence: { head, commanded: redacted }
        })

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(workUnits)
              .set({ leaseExpiresAt: toDate(wallClockMillis() - 60_000) })
              .where(eq(workUnits.id, pushing.verification.id))
          )
        )

        const again = yield* claimedOf(runId)
        expect(again.verification.id).toBe(pushing.verification.id)
        expect(again.verification.heldWorkJson).toEqual(pushing.verification.heldWorkJson)

        yield* run(
          withStore(store =>
            store.completeVerification(verificationLease(again), {
              status: 'completed',
              evidence: { head, commanded, pushed: commit }
            })
          )
        )

        const [after] = yield* run(Effect.flatMap(KitmanDb, db => db.select().from(runs).where(eq(runs.id, runId))))
        expect(after?.headRevision).toBe(commit)
        expect(yield* settledAs(runId, 'command/regenerate')).toEqual(Exit.succeed(redacted))
      })
    )

    it.live('asks again about held work the forge still refuses', () =>
      Effect.gen(function* () {
        const { runId, held } = yield* heldCommand
        yield* answer(runId, 'Commit pushed')
        const lease = verificationLease(yield* claimedOf(runId))
        yield* run(withStore(store => store.holdRefusedPush(lease, held)))
        yield* run(withStore(store => store.releaseVerification(lease)))

        expect((yield* askedOf(runId)).map(({ status }) => status)).toEqual(['answered', 'open'])
        expect(yield* claimOf(runId)).toBeUndefined()
      })
    )

    it.live('withdraws the Question when the command its Runner still holds fails', () =>
      Effect.gen(function* () {
        const { runId, held } = yield* heldCommand
        yield* answer(runId, 'Commit pushed')
        const lease = verificationLease(yield* claimedOf(runId))
        yield* run(withStore(store => store.holdRefusedPush(lease, held)))
        yield* run(
          withStore(store =>
            store.completeVerification(lease, { status: 'failed', failureSummary: 'The reply was lost' })
          )
        )

        expect((yield* askedOf(runId)).map(({ status }) => status)).toEqual(['answered', 'no_longer_needed'])
      })
    )

    it.live('waits for the same answer in a Run that was stopped and resumed, and does not run the command again', () =>
      Effect.gen(function* () {
        const { runId } = yield* heldCommand
        yield* run(withStore(store => store.stop(runId)))
        expect((yield* askedOf(runId)).map(({ status }) => status)).toEqual(['no_longer_needed'])

        yield* run(Effect.flatMap(RunOperations, operations => operations.resume(runId)))
        expect((yield* askedOf(runId)).map(({ status }) => status)).toEqual(['open'])
        expect(yield* claimOf(runId)).toBeUndefined()

        yield* answer(runId, 'Permission granted')
        expect((yield* claimedOf(runId)).verification.heldWorkJson).not.toBeNull()
      })
    )

    it.live('holds only what a Step that pushes says it did', () =>
      Effect.gen(function* () {
        const reader = yield* run(orchestrate(commanderSlug, { repoBindingId: commandRepoBindingId }))

        yield* run(
          withStore(store =>
            store.startVerification(reader.lease, {
              step: 'reads',
              deferredName: 'command/reads',
              command: { run: 'reads' }
            })
          )
        )
        yield* run(withStore(store => store.suspend(reader.lease)))
        const reads = verificationLease(yield* claimedOf(reader.run.id))

        expect(
          yield* failure(withStore(store => store.holdRefusedPush(reads, heldAs(reads, { head, commanded }))))
        ).toBe('capability_denied')

        const { runId } = yield* heldCommand
        yield* answer(runId, 'Commit pushed')
        const pushing = verificationLease(yield* claimedOf(runId))
        expect(yield* failure(withStore(store => store.holdRefusedPush(pushing, heldAs(pushing, { head }))))).toBe(
          'evidence_missing'
        )
      })
    )

    it.live('asks about a finished train, which the grant lets the Run push', () =>
      Effect.gen(function* () {
        const { run: admitted, lease } = yield* run(orchestrate())

        yield* run(
          withStore(store =>
            store.startVerification(lease, {
              step: 'built',
              deferredName: 'train/built',
              train: { branch: 'kitman/train/main', target: 'main', heads: ['a'.repeat(40)] }
            })
          )
        )
        yield* run(withStore(store => store.suspend(lease)))
        const building = verificationLease(yield* claimedOf(admitted.id))

        const train = {
          target: 'c'.repeat(40),
          revision: commit,
          cars: [{ head: 'a'.repeat(40), revision: commit }],
          left: []
        }

        yield* run(withStore(store => store.holdRefusedPush(building, heldAs(building, { head, train }))))
        yield* run(withStore(store => store.releaseVerification(building)))

        const [question] = yield* askedOf(admitted.id)
        expect(question?.prompt).toContain(`git push --force origin '${commit}:refs/heads/kitman/train/main'`)
        expect(yield* claimOf(admitted.id)).toBeUndefined()

        const granted = run(withStore(store => store.workflowsGranted(building.workUnitId)))
        expect(yield* granted).toBe(false)
        yield* answer(admitted.id, 'Permission granted')
        expect(yield* granted).toBe(true)
        expect((yield* claimedOf(admitted.id)).verification.heldWorkJson?.evidence).toEqual({ head, train })
      })
    )

    it.live('keeps the ref until the Run is done with it, then has it deleted', () =>
      Effect.gen(function* () {
        const { runId, held } = yield* heldCommand

        const listed = run(
          Effect.map(
            withStore(store => store.settledCheckpoints(runnerId)),
            rows => rows.filter(({ ref }) => ref === held.ref).map(({ stepAttemptId }) => stepAttemptId)
          )
        )

        const servedRef = run(
          Effect.map(
            Effect.flatMap(KitmanDb, db => servedRepository(db, runnerId, commandRepoBindingId)),
            served => served?.hasSettledCheckpointRef
          )
        )

        const [verification] = yield* run(
          Effect.flatMap(KitmanDb, db => db.select().from(runVerifications).where(eq(runVerifications.runId, runId)))
        )

        const id = verification?.id ?? ''
        expect(yield* listed).toEqual([])
        yield* run(withStore(store => store.stop(runId)))
        expect(yield* listed).toEqual([])

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(runs)
              .set({ updatedAt: toDate('2020-01-01T00:00:00Z') })
              .where(eq(runs.id, runId))
          )
        )
        expect(yield* listed).toEqual([id])
        expect(yield* servedRef).toBe(true)

        yield* run(withStore(store => store.forgetCheckpoints(runnerId, [id])))
        expect(yield* listed).toEqual([])
      })
    )
  })
})

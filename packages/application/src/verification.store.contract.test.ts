import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import {
  checkTests,
  createId,
  decodeJournalExit,
  type RepositoryCheck,
  storableTestId,
  type TreeEvidence,
  type VerificationEvidence
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  approvedVerifications,
  auditEvents,
  members,
  notifications,
  organizations,
  teams,
  repoBindings,
  users,
  runFiles,
  runJournalDeferreds,
  runnerReplicas,
  runners,
  runs,
  runVerifications,
  verificationEvidence,
  workUnits
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { and, eq, sql } from 'drizzle-orm'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Cause from 'effect/Cause'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Path from 'effect/Path'
import * as Redacted from 'effect/Redacted'
import * as Schedule from 'effect/Schedule'
import { KitmanDb, KitmanDbLive } from './db'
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
import { offeredVerification } from './program-run/verifications'
import { RunFileStore, runFileStoreLayer, type RunFileScope } from './run-file.store'
import { RunOperations, RunOperationsLive } from './run-operations'
import { deployedLoop } from './deployed-loop.test-support'
import { VerificationStore, VerificationStoreLive } from './verification.store'
import { makeWorkspaceStorage, WorkspaceStorage } from './workspace-storage'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `verification-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const runnerId = `${id}-runner`

const replica = `${id}-replica`

const repoBindingId = `${id}-repo`

/** A repository nobody has approved checks for. */
const bareRepoBindingId = `${id}-bare-repo`

const loopSlug = `${id}-verifier`

const digest = digestSha256(`${id}:verifier`, 'hex')

const unverifiedSlug = `${id}-unverified`

const unverifiedDigest = digestSha256(`${id}:unverified`, 'hex')

const human = { actorType: 'human' as const, actorId: 'user-1' }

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
    manifest: { id: loopSlug, capabilities: ['verify', 'measure', 'ask', 'publish_release'], checkout: 'write' },
    bundle: 'verifier'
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
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))

  const files = runFileStoreLayer({ maxFileBytes: 1024, maxFilesPerRun: 200 }).pipe(
    Layer.provide(Layer.merge(localStorage, Layer.succeed(WorkspaceStorage)(makeWorkspaceStorage(1024 ** 2))))
  )

  const runtime = ManagedRuntime.make(
    Layer.provideMerge(
      Layer.merge(RunOperationsLive, files),
      Layer.provideMerge(Layer.merge(ProgramRunStoreLive, VerificationStoreLive), database)
    )
  )

  type Services = ProgramRunStore | VerificationStore | RunOperations | RunFileStore | KitmanDb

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

  const claimVerificationAs = (measures: boolean, resolves = true, deploys = true, personalOwnerUserId?: string) =>
    Effect.gen(function* () {
      const store = yield* ProgramRunStore

      return yield* store.claimVerification({
        workspaceId,
        teamIds: [teamId],
        runnerId,
        runnerReplicaId: replica,
        capacitySlot: 'slot-1',
        idempotencyKey: createId(),
        leaseDurationSeconds: 60,
        measures,
        resolves,
        deploys,
        ...(personalOwnerUserId === undefined ? undefined : { personalOwnerUserId })
      })
    })

  const claimVerification = claimVerificationAs(true)

  const approve = (name: string, command: string, workingDirectory?: string) =>
    Effect.gen(function* () {
      const verifications = yield* VerificationStore

      return yield* verifications.approve({
        workspaceId,
        teamId,
        repoBindingId,
        check: { name, command, ...(workingDirectory === undefined ? undefined : { workingDirectory }) },
        actor: human
      })
    })

  const audit = Effect.gen(function* () {
    const db = yield* KitmanDb

    return yield* db
      .select({ action: auditEvents.action, metadata: auditEvents.metadataJson })
      .from(auditEvents)
      .where(and(eq(auditEvents.entityType, 'repo_binding'), eq(auditEvents.entityId, repoBindingId)))
      .orderBy(auditEvents.createdAt)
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

  it.live('keeps the approved set in Kitman and audits every change', () =>
    Effect.gen(function* () {
      yield* run(approve('test', 'bun run test'))
      yield* run(approve('lint', 'bun run lint --fix'))
      yield* run(approve('lint', 'bun run lint'))
      yield* run(approve('typecheck', 'bun run typecheck', 'apps/api'))
      yield* run(approve('scratch', 'true'))
      yield* run(
        Effect.flatMap(VerificationStore, store => store.remove({ repoBindingId, name: 'scratch', actor: human }))
      )

      const listed = yield* run(Effect.flatMap(VerificationStore, store => store.list(repoBindingId)))

      expect(listed.map(check => [check.name, check.command, check.workingDirectory])).toEqual([
        ['lint', 'bun run lint', undefined],
        ['test', 'bun run test', undefined],
        ['typecheck', 'bun run typecheck', 'apps/api']
      ])
      expect((yield* run(audit)).map(event => [event.action, event.metadata.name])).toEqual([
        ['verification.approved', 'test'],
        ['verification.approved', 'lint'],
        ['verification.approved', 'lint'],
        ['verification.approved', 'typecheck'],
        ['verification.approved', 'scratch'],
        ['verification.removed', 'scratch']
      ])
      expect(
        yield* failure(
          Effect.flatMap(VerificationStore, store => store.remove({ repoBindingId, name: 'scratch', actor: human }))
        )
      ).toBe('not_found')
    })
  )

  it.live('a verify Step snapshots the approved checks into a Work Unit any Runner may claim', () =>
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
        checksJson: [
          { name: 'lint', command: 'bun run lint' },
          { name: 'test', command: 'bun run test' }
        ]
      })
      expect(claimed?.repoBinding.id).toBe(repoBindingId)
      expect(claimed?.baselineBranch).toBeNull()
      expect(yield* run(Effect.flatMap(ProgramRunStore, store => store.waiting(admitted.id)))).toContainEqual({
        kind: 'verification',
        name: 'verify-head',
        verificationId: started.verificationId
      })

      if (claimed === undefined) return

      const heartbeat = (held: ProgramLease) =>
        Effect.flatMap(ProgramRunStore, store => store.heartbeatVerification(held))

      expect(yield* run(heartbeat(verificationLease(claimed)))).toEqual({ settled: false })
      // A fenced-out lease renews nothing.
      expect(yield* failure(heartbeat({ ...verificationLease(claimed), fencingToken: '0' }))).toBe('stale_lease')
    })
  )

  it.live('stops a Run while its verification settles, each taking the verification and then the Run', () =>
    Effect.gen(function* () {
      yield* run(approve('test', 'bun run test'))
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

  it.live('fails a verification whose Runners keep stopping on its third attempt, rather than offering it again', () =>
    Effect.gen(function* () {
      yield* run(approve('test', 'bun run test'))
      const { run: admitted, lease } = yield* run(orchestrate())

      yield* run(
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
            teamIds: [teamId],
            runnerId,
            runnerReplicaId: replica,
            capacitySlot: 'slot-1',
            idempotencyKey: createId(),
            leaseDurationSeconds: 60,
            now: toDate(wallClockMillis() - minutesAgo * 60_000)
          })
        )

      const attempts = []

      for (const minutesAgo of [30, 20, 10]) attempts.push((yield* run(claimLost(minutesAgo)))?.verification.attempt)

      expect(attempts).toEqual([1, 2, 3])
      expect(yield* run(claimVerification)).toBeUndefined()

      // Another file's sweep may be the one failing it, and commits after this read would otherwise run.
      const [resolved] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select()
            .from(runJournalDeferreds)
            .where(and(eq(runJournalDeferreds.runId, admitted.id), eq(runJournalDeferreds.name, 'verify/verify')))
        ).pipe(Effect.repeat({ until: ([row]) => row?.exitJson != null, schedule: Schedule.spaced('20 millis') }))
      )

      const exit = yield* Effect.orDie(decodeJournalExit(resolved?.exitJson ?? null))

      expect(Exit.isFailure(exit) && Cause.findErrorOption(exit.cause)).toMatchObject({
        value: {
          reason: 'The Runner running this attempt stopped responding, and the verification ran out of attempts'
        }
      })
    })
  )

  it.live('measures with no approved checks against the base branch head, and resolves the Step with the samples', () =>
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
      yield* run(Effect.flatMap(ProgramRunStore, store => store.suspend(lease)))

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
        const offeredTo = (claimant: { readonly deploys: boolean; readonly personalOwnerUserId?: string }) =>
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
                        { workspaceId, teamIds: [teamId], runnerId, measures: true, resolves: true, ...claimant },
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

  it.live("tells no one a found deploy waits when the Run owner's personal deploying Runner is online", () =>
    Effect.gen(function* () {
      const { run: admitted, lease } = yield* run(orchestrate())
      const personal = `${id}-personal-runner`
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
                deploy: true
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

      expect(notices).toEqual([])
    })
  )

  it.live('runs agent-suggested checks, labelled as such, only on a repository with none approved', () =>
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

      expect(claimed.verification.checksJson).toEqual([{ name: 'test', command: 'bun test', suggested: true }])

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

      // Where checks are approved, a suggestion runs nothing of its own.
      yield* run(approve('test', 'bun run test'))
      const approvedRun = yield* run(orchestrate())

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.startVerification(approvedRun.lease, {
            step: 'verify',
            deferredName: 'verify/verify',
            revision: 'head-a',
            suggested: [{ name: 'smoke', command: 'bun smoke' }]
          })
        )
      )

      const [launched] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.select().from(runVerifications).where(eq(runVerifications.runId, approvedRun.run.id))
        )
      )

      expect(launched?.checksJson.map(check => check.name)).not.toContain('smoke')
      expect(launched?.checksJson.some(check => check.suggested === true)).toBe(false)
      yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(approvedRun.run.id)))
      yield* run(Effect.flatMap(ProgramRunStore, store => store.stop(admitted.id)))
    })
  )

  it.live(
    'runs extra checks besides the approved ones, labelled as suggested, and refuses one that renames an approved command',
    () =>
      Effect.gen(function* () {
        const approvedTest = { name: 'test', command: 'bun run test' }
        const regression = { name: 'regression', command: 'bun run test:vitest src/regression.test.ts' }

        const launch = (step: string, extra: readonly { readonly name: string; readonly command: string }[]) =>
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

            const [launched] = yield* Effect.flatMap(KitmanDb, db =>
              db.select().from(runVerifications).where(eq(runVerifications.runId, admitted.run.id))
            )

            yield* Effect.flatMap(ProgramRunStore, store => store.stop(admitted.run.id))

            return Exit.isSuccess(started) ? launched?.checksJson : Cause.pretty(started.cause)
          })

        // With none approved, the extra check is the verification's only one.
        expect(yield* run(launch('alone', [regression]))).toEqual([{ ...regression, suggested: true }])

        yield* run(
          Effect.flatMap(VerificationStore, store =>
            store.approve({ workspaceId, teamId, repoBindingId: bareRepoBindingId, check: approvedTest, actor: human })
          )
        )

        expect(yield* run(launch('besides', [regression, approvedTest]))).toEqual([
          approvedTest,
          { ...regression, suggested: true }
        ])
        expect(yield* run(launch('clash', [{ name: 'test', command: 'bun test' }]))).toContain(
          'Already a check of this repository with another command: test'
        )

        yield* run(
          Effect.flatMap(VerificationStore, store =>
            store.remove({ repoBindingId: bareRepoBindingId, name: approvedTest.name, actor: human })
          )
        )
      })
  )

  it.live("leaves the repository's pipeline out of a verify Step that names no checks, and runs it when named", () =>
    Effect.gen(function* () {
      const pipeline = { name: 'platform-quality', command: 'scripts/check.sh', pipeline: true }

      const approved = yield* run(
        Effect.flatMap(VerificationStore, store =>
          store.approve({ workspaceId, teamId, repoBindingId: bareRepoBindingId, check: pipeline, actor: human })
        )
      )

      expect(approved).toMatchObject(pipeline)

      const launch = (step: string, request: { readonly checks?: readonly string[] }) =>
        Effect.gen(function* () {
          const admitted = yield* orchestrate(loopSlug, { repoBindingId: bareRepoBindingId })

          yield* Effect.flatMap(ProgramRunStore, store =>
            store.startVerification(admitted.lease, {
              step,
              deferredName: `verify/${step}`,
              revision: 'head-p',
              suggested: [{ name: 'test', command: 'bun test' }],
              ...request
            })
          )

          const [launched] = yield* Effect.flatMap(KitmanDb, db =>
            db.select().from(runVerifications).where(eq(runVerifications.runId, admitted.run.id))
          )

          yield* Effect.flatMap(ProgramRunStore, store => store.stop(admitted.run.id))

          return launched?.checksJson
        })

      // A Build's checks: the pipeline is not one, so the repository reads as having none approved.
      expect(yield* run(launch('verify', {}))).toEqual([{ name: 'test', command: 'bun test', suggested: true }])
      expect(yield* run(launch('pipeline', { checks: ['platform-quality'] }))).toEqual([pipeline])

      yield* run(
        Effect.flatMap(VerificationStore, store =>
          store.remove({ repoBindingId: bareRepoBindingId, name: pipeline.name, actor: human })
        )
      )
    })
  )

  it.live("runs a pipeline check's failure at a tree again, and keeps the new result", () =>
    Effect.gen(function* () {
      const pipeline = { name: 'platform-quality', command: 'scripts/check.sh', pipeline: true }

      yield* run(
        Effect.flatMap(VerificationStore, store =>
          store.approve({ workspaceId, teamId, repoBindingId, check: pipeline, actor: human })
        )
      )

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

      yield* run(
        Effect.flatMap(VerificationStore, store => store.remove({ repoBindingId, name: pipeline.name, actor: human }))
      )
    })
  )

  it.live(
    'never offers the evidence of a check that reads the target, and keeps what each verification found at a tree',
    () =>
      Effect.gen(function* () {
        const history = { name: 'migration-history', command: 'bun run test:migration-history', readsTarget: true }

        yield* run(
          Effect.flatMap(VerificationStore, store =>
            store.approve({ workspaceId, teamId, repoBindingId, check: history, actor: human })
          )
        )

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

        expect(yield* run(Effect.flatMap(VerificationStore, store => store.list(repoBindingId)))).toContainEqual(
          expect.objectContaining({ name: history.name, readsTarget: true })
        )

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

        yield* run(
          Effect.flatMap(VerificationStore, store => store.remove({ repoBindingId, name: history.name, actor: human }))
        )
      })
  )

  it.live(
    "reuses a check's failure at a tree, unless the verify asks to rerun failures, which keeps the new result",
    () =>
      Effect.gen(function* () {
        yield* run(approve('test', 'bun run test'))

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

  it.live("keeps a check's pipeline flag when it is approved again without one", () =>
    Effect.gen(function* () {
      const pipeline = { name: 'platform-quality', command: 'scripts/check.sh', pipeline: true }

      const approve = (check: RepositoryCheck) =>
        run(
          Effect.flatMap(VerificationStore, store =>
            store.approve({ workspaceId, teamId, repoBindingId: bareRepoBindingId, check, actor: human })
          )
        )

      yield* approve(pipeline)
      expect(yield* approve({ name: pipeline.name, command: pipeline.command })).toMatchObject({ pipeline: true })
      expect(yield* approve({ ...pipeline, pipeline: false })).not.toHaveProperty('pipeline')

      yield* run(
        Effect.flatMap(VerificationStore, store =>
          store.remove({ repoBindingId: bareRepoBindingId, name: pipeline.name, actor: human })
        )
      )
    })
  )

  it.live('refuses a verify Step with nothing approved to run, or without the capability', () =>
    Effect.gen(function* () {
      const { lease } = yield* run(orchestrate())

      expect(
        yield* failure(
          Effect.flatMap(ProgramRunStore, store =>
            store.startVerification(lease, {
              step: 'verify-e2e',
              deferredName: 'verify/verify-e2e',
              revision: 'abc123',
              checks: ['e2e']
            })
          )
        )
      ).toBe('step_refused')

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
                  { ...failed('lint'), tests: { ...checkTests([]), failedTests: ['a.test.ts > adds'] } },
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
              failedTests: ['a.test.ts > adds']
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

  it.live('records a check whose output and test ids hold NUL bytes, which Postgres cannot store', () =>
    Effect.gen(function* () {
      yield* run(approve('test', 'bun run test'))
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

  it.live('approving a suggested verification Question approves it for the repository', () =>
    Effect.gen(function* () {
      const { lease } = yield* run(orchestrate())

      const question = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.putQuestion(lease, {
            step: 'approve:e2e',
            prompt: 'Approve e2e?',
            options: ['Approve', 'Reject'],
            verification: { name: 'e2e', command: 'bun run e2e' },
            deferredName: 'ask/approve:e2e'
          })
        )
      )

      expect(
        (yield* run(Effect.flatMap(VerificationStore, store => store.list(repoBindingId)))).map(check => check.name)
      ).not.toContain('e2e')

      yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.answerQuestion({
            questionId: question.id,
            value: 'Approve',
            answeredByUserId: 'user-2',
            idempotencyKey: createId()
          })
        )
      )

      const [approved] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select()
            .from(approvedVerifications)
            .where(and(eq(approvedVerifications.repoBindingId, repoBindingId), eq(approvedVerifications.name, 'e2e')))
        )
      )

      expect(approved).toMatchObject({ command: 'bun run e2e', approvedByUserId: 'user-2' })
      expect((yield* run(audit)).at(-1)).toMatchObject({
        action: 'verification.approved',
        metadata: { name: 'e2e', via: 'question' }
      })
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

  it.live('stopping a Run cancels its orchestration and leased verification Work Units at the stop time', () =>
    Effect.gen(function* () {
      yield* run(approve('test', 'bun run test'))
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

  it.live("the worker's lease expiry offers an expired verification again, and fails it on its third expiry", () =>
    Effect.gen(function* () {
      yield* run(approve('test', 'bun run test'))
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
          teamIds: [teamId],
          runnerId,
          runnerReplicaId: replica,
          capacitySlot: 'slot-1',
          idempotencyKey: createId(),
          leaseDurationSeconds: 60,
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

      expect(yield* run(verificationOf(verificationId))).toMatchObject({ status: 'failed', attempt: 3 })
      expect((yield* run(workUnitOf(verificationId)))?.status).toBe('failed')

      // Another file's sweep may be the one failing it, and commits after this read would otherwise run.
      const [resolved] = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select()
            .from(runJournalDeferreds)
            .where(and(eq(runJournalDeferreds.runId, admitted.id), eq(runJournalDeferreds.name, 'verify/verify')))
        ).pipe(Effect.repeat({ until: ([row]) => row?.exitJson != null, schedule: Schedule.spaced('20 millis') }))
      )

      const exit = yield* Effect.orDie(decodeJournalExit(resolved?.exitJson ?? null))

      expect(Exit.isFailure(exit) && Cause.findErrorOption(exit.cause)).toMatchObject({
        value: {
          reason: 'The Runner running this attempt stopped responding, and the verification ran out of attempts'
        }
      })
    })
  )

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
})

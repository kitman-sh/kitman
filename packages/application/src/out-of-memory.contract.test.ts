import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import {
  type CommandSpec,
  createId,
  decodeJournalExit,
  defaultRunnerSettings,
  JournalStepFailed,
  type RanOutOfMemory,
  type ReportedSize
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  organizations,
  repoBindings,
  runJournalDeferreds,
  runnerLosses,
  runnerReplicas,
  runners,
  runVerifications,
  teams,
  verificationEvidence
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { UnchangedDeployFiles } from './deploy-approvals.test-support'
import { deployedLoop } from './deployed-loop.test-support'
import { recordSizes } from './expected-size'
import {
  ProgramRunStore,
  ProgramRunStoreLive,
  type ProgramRunStoreValue,
  type VerificationClaim
} from './program-run.store'
import { SecretStore } from './secret.store'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `memory-${process.pid}-${wallClockMillis()}-${createId()}`

const gib = 1024

const loop = `${id}-loop`

type Launch = {
  readonly checks?: readonly string[]
  readonly command?: CommandSpec
  readonly measure?: true
}

/** A Workspace with a repository and Runners that run checks in Environments, each giving one at most the GiB it names. */
const place = (runnersGib: Readonly<Record<string, number>>) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const now = toDate(wallClockMillis())
    const workspaceId = `${id}-${createId()}`
    const teamId = `${workspaceId}-team`
    const repoBindingId = `${workspaceId}-repo`
    const hostId = `${workspaceId}-host`

    yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
    yield* db
      .insert(teams)
      .values({ id: teamId, organizationId: workspaceId, name: teamId, createdAt: now, updatedAt: now })
    yield* db.insert(agentHosts).values({ id: hostId, createdAt: now, updatedAt: now })
    yield* db.insert(repoBindings).values({
      id: repoBindingId,
      workspaceId,
      teamId,
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: workspaceId,
      name: 'platform',
      defaultTargetBranch: 'main',
      createdAt: now,
      updatedAt: now
    })

    for (const [name, most] of Object.entries(runnersGib)) {
      const runnerId = `${workspaceId}-${name}`

      yield* db.insert(agents).values({
        id: `${runnerId}-agent`,
        name,
        hostId,
        mode: 'autonomous',
        publicKey: '{}',
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(runners).values({
        id: runnerId,
        workspaceId,
        agentIdentityId: `${runnerId}-agent`,
        scopeKind: 'workspace',
        teamAccessMode: 'all',
        name,
        status: 'active',
        settingsJson: { ...defaultRunnerSettings(false), checkSandbox: 'vm' },
        capabilitiesJson: {
          harnesses: [],
          configWriters: [],
          sandboxBackends: [],
          deliveryTools: [],
          bun: { available: true },
          secretProviderTypes: [],
          environmentMemoryMib: most * gib,
          command: true,
          measure: true,
          profile: true
        },
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(runnerReplicas).values({
        id: `${runnerId}-replica`,
        workspaceId,
        runnerId,
        name,
        status: 'active',
        healthStatus: 'healthy',
        drainState: 'accepting',
        capacityJson: {},
        lastHeartbeatAt: now,
        createdAt: now,
        updatedAt: now
      })
    }

    yield* deployedLoop({
      workspaceId,
      digest: digestSha256(workspaceId, 'hex'),
      loopSlug: loop,
      manifest: { id: loop, capabilities: ['verify', 'measure', 'run_command'], checkout: 'read' },
      bundle: 'loop'
    })

    const reach = (name: string) => ({
      workspaceId,
      teamIds: [teamId],
      runnerId: `${workspaceId}-${name}`,
      runnerReplicaId: `${workspaceId}-${name}-replica`,
      capacitySlot: 'slot-1',
      leaseDurationSeconds: 60
    })

    /** Starts a verification in a Run of its own. */
    const start = ({ checks = ['test'], command, measure }: Launch = {}) =>
      Effect.gen(function* () {
        const store = yield* ProgramRunStore
        const [name = ''] = Object.keys(runnersGib)

        const run = yield* store.admit({
          workspaceId,
          teamId,
          loop,
          input: { repoBindingId },
          actor: { actorType: 'human', actorId: 'user-1' },
          requestedByUserId: 'user-1'
        })

        const claimNext = Effect.suspend(() =>
          store.claimOrchestration({ ...reach(name), idempotencyKey: createId() })
        ).pipe(
          Effect.filterOrElse(
            claimed => claimed !== undefined,
            () => Effect.die('the Run was not offered')
          )
        )

        // A Run whose verification ended before is offered first.
        const claimed = yield* claimNext.pipe(
          Effect.tap(({ id: workUnitId, lease, runId }) =>
            runId === run.id ? Effect.void : store.suspend({ ...lease, workUnitId })
          ),
          Effect.repeat({ until: ({ runId }) => runId === run.id })
        )

        const lease = { ...claimed.lease, workUnitId: claimed.id }

        const { verificationId } = yield* store.startVerification(lease, {
          step: 'step',
          deferredName: 'step',
          ...(command === undefined ? undefined : { command }),
          ...(measure === undefined
            ? undefined
            : {
                measure: {
                  base: 'origin/main',
                  plan: {
                    command: 'true',
                    warmup: 0,
                    metrics: [{ name: 'wall_ms', direction: 'lower', role: 'primary' }]
                  },
                  samples: 1,
                  calibrate: false
                }
              }),
          ...(command === undefined && measure === undefined ? { checks } : undefined)
        })

        yield* store.suspend(lease)

        return { runId: run.id, verificationId }
      })

    const claim = (name: string) =>
      Effect.flatMap(ProgramRunStore, store =>
        store.claimVerification({
          ...reach(name),
          pool: 'compute',
          idempotencyKey: createId(),
          measures: true,
          runsCommands: true,
          readsProfiles: true,
          inEnvironments: ['checks'],
          environmentMemoryMib: (runnersGib[name] ?? 0) * gib
        })
      )

    const complete = (
      { verification, unit }: VerificationClaim,
      outcome: Parameters<ProgramRunStoreValue['completeVerification']>[1]
    ) =>
      Effect.flatMap(ProgramRunStore, store =>
        store.completeVerification(
          {
            workUnitId: unit.id,
            leaseOwnerId: unit.leaseOwnerId ?? '',
            runnerReplicaId: unit.leaseRunnerReplicaId ?? '',
            leaseId: unit.leaseId ?? '',
            attempt: verification.attempt,
            fencingToken: unit.fencingToken ?? '',
            capacitySlot: 'slot-1'
          },
          outcome
        )
      )

    /** Claims as Runner `name` and reports that `work` ran out of memory there with `memoryGib`. */
    const runOut = (
      name: string,
      memoryGib: number,
      work: RanOutOfMemory['work'] = { kind: 'check', check: 'test' },
      images?: RanOutOfMemory['images']
    ) =>
      Effect.gen(function* () {
        const claimed = yield* claim(name)

        if (claimed === undefined) return yield* Effect.die(`nothing was offered to ${name}`)
        yield* complete(claimed, {
          status: 'failed',
          failureSummary: 'It ran out of memory',
          outOfMemory: { work, memoryMib: memoryGib * gib, ...(images === undefined ? undefined : { images }) }
        })

        return claimed
      })

    const report = (name: string, sizes: readonly Pick<ReportedSize, 'peakMemoryMib' | 'outOfMemoryMib'>[]) =>
      Effect.forEach(sizes, size =>
        recordSizes(db, {
          runnerId: `${workspaceId}-${name}`,
          workspaceIds: [workspaceId],
          sizes: [{ kind: 'check' as const, check: 'test' }, { kind: 'setup' as const }].map(work => ({
            id: createId(),
            environment: 'environment-1',
            repoBindingId,
            work,
            cpuMillis: 1000,
            durationMillis: 1000,
            partial: false,
            endedAt: toDate(wallClockMillis()).toISOString(),
            ...(work.kind === 'setup' ? { peakMemoryMib: 100 } : size)
          }))
        })
      )

    return { start, claim, complete, runOut, report }
  })

const settled = (runId: string) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    const [deferred] = yield* db
      .select()
      .from(runJournalDeferreds)
      .where(and(eq(runJournalDeferreds.runId, runId), eq(runJournalDeferreds.name, 'step')))

    if (deferred === undefined) return undefined
    const exit = yield* decodeJournalExit(deferred.exitJson)

    return Exit.isSuccess(exit) ? exit.value : Cause.squash(exit.cause)
  })

const evidenceOf = (runId: string) =>
  KitmanDb.use(db =>
    db
      .select({ id: verificationEvidence.id })
      .from(verificationEvidence)
      .innerJoin(runVerifications, eq(verificationEvidence.verificationId, runVerifications.id))
      .where(eq(runVerifications.runId, runId))
  )

const lossesOf = (runId: string) =>
  KitmanDb.use(db => db.select().from(runnerLosses).where(eq(runnerLosses.runId, runId)))

contract('Out of memory against Postgres', () => {
  // SAFETY: test double; the stores here read only the Run's redactor.
  const secretStore = Layer.succeed(SecretStore, {
    redactor: () => Effect.succeed(<A>(value: A) => value)
  } as never)

  const runtime = ManagedRuntime.make(
    ProgramRunStoreLive.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.merge(KitmanDbLive, TasksLive).pipe(
            Layer.provide(kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') }))
          ),
          secretStore,
          UnchangedDeployFiles
        )
      )
    )
  )

  const run = <A, E>(effect: Effect.Effect<A, E, ProgramRunStore | KitmanDb>) =>
    Effect.promise(() => runtime.runPromise(effect))

  beforeAll(() => runtime.runPromise(Effect.void))

  afterAll(() => runtime.dispose())

  it.live('offers a check that ran out again with twice the memory, and fails its Step after the third time', () =>
    run(
      Effect.gen(function* () {
        const { start, claim, runOut } = yield* place({ large: 64 })
        const { runId } = yield* start()

        yield* runOut('large', 4)
        expect(yield* settled(runId)).toBeUndefined()
        const second = yield* runOut('large', 8)
        expect(second).toMatchObject({ verification: { attempt: 2 }, expected: { memoryMib: 8 * gib } })
        const third = yield* runOut('large', 16)
        expect(third).toMatchObject({ verification: { attempt: 3 }, expected: { memoryMib: 16 * gib } })

        expect(yield* settled(runId)).toEqual(
          JournalStepFailed.make({
            step: 'step',
            reason: 'Check "test" ran out of memory 3 times, the last with 16 GiB; the most any Runner has is 64 GiB',
            code: 'out_of_memory'
          })
        )
        expect(yield* claim('large')).toBeUndefined()
        expect(yield* evidenceOf(runId)).toEqual([])
        expect(yield* lossesOf(runId)).toEqual([])
      })
    )
  )

  it.live('gives a check no more than its Runner can, and offers one that ran out of that only to a larger one', () =>
    run(
      Effect.gen(function* () {
        const { start, claim, runOut } = yield* place({ small: 6, same: 6, large: 32 })
        const { runId } = yield* start()

        yield* runOut('small', 5)
        expect(yield* runOut('small', 6)).toMatchObject({ expected: { memoryMib: 6 * gib } })

        expect(yield* claim('small')).toBeUndefined()
        expect(yield* claim('same')).toBeUndefined()
        expect(yield* settled(runId)).toBeUndefined()
        expect(yield* claim('large')).toMatchObject({
          verification: { runId },
          expected: { memoryMib: 12 * gib }
        })
      })
    )
  )

  it.live('fails a check that ran out of the most memory any Runner has', () =>
    run(
      Effect.gen(function* () {
        const { start, runOut } = yield* place({ small: 4, large: 8 })
        const { runId } = yield* start()
        yield* runOut('large', 8, { kind: 'setup' })

        expect(yield* settled(runId)).toMatchObject({
          reason: 'The setup ran out of memory with 8 GiB; the most any Runner has is 8 GiB',
          code: 'out_of_memory'
        })
      })
    )
  )

  it.live('offers a measure that ran out again with twice the memory', () =>
    run(
      Effect.gen(function* () {
        const { start, claim, runOut } = yield* place({ large: 64 })
        const { runId } = yield* start({ measure: true })
        yield* runOut('large', 5, { kind: 'measure' })

        expect(yield* settled(runId)).toBeUndefined()
        expect(yield* claim('large')).toMatchObject({ verification: { runId }, expected: { memoryMib: 10 * gib } })
      })
    )
  )

  it.live('ends a command that ran out interrupted, with the reason, and never runs it again', () =>
    run(
      Effect.gen(function* () {
        const { start, claim, runOut } = yield* place({ large: 64 })
        const { runId } = yield* start({ command: { run: 'smoke' } })
        yield* runOut('large', 5, { kind: 'command' })

        expect(yield* settled(runId)).toEqual({ status: 'interrupted', reason: 'out_of_memory' })
        expect(yield* claim('large')).toBeUndefined()
      })
    )
  )

  it.live('ends a `build` that ran out interrupted with the images it had pushed', () =>
    run(
      Effect.gen(function* () {
        const { start, runOut } = yield* place({ large: 64 })
        const { runId } = yield* start({ command: { run: 'build' } })

        const images = [
          { host: 'registry.example.test', repository: 'acme/app', tag: 'v1', digest: `sha256:${'a'.repeat(64)}` }
        ]

        yield* runOut('large', 5, { kind: 'command' }, images)

        expect(yield* settled(runId)).toEqual({ status: 'interrupted', reason: 'out_of_memory', images })
      })
    )
  )

  it.live('offers a command whose setup ran out again, since the command never began', () =>
    run(
      Effect.gen(function* () {
        const { start, claim, runOut } = yield* place({ large: 64 })
        const { runId } = yield* start({ command: { run: 'smoke' } })
        yield* runOut('large', 5, { kind: 'setup' })

        expect(yield* settled(runId)).toBeUndefined()
        expect(yield* claim('large')).toMatchObject({ verification: { runId }, expected: { memoryMib: 10 * gib } })
      })
    )
  )

  it.live('starts the next Verification of a check that ran out with the memory it passed with', () =>
    run(
      Effect.gen(function* () {
        const { start, claim, complete, runOut, report } = yield* place({ large: 64 })
        yield* report('large', [{ peakMemoryMib: 1500 }, { peakMemoryMib: 1500 }, { peakMemoryMib: 1500 }])

        yield* start()
        expect(yield* runOut('large', 2)).toMatchObject({ expected: { memoryMib: 1500 } })
        yield* report('large', [{ peakMemoryMib: 1900, outOfMemoryMib: 2 * gib }])

        const again = yield* claim('large')

        if (again === undefined) return yield* Effect.die('it was not offered again')
        expect(again.expected?.memoryMib).toBe(4 * gib)
        yield* complete(again, {
          status: 'completed',
          evidence: { head: { revision: 'c'.repeat(40), tree: 'd'.repeat(40), checks: [] } }
        })
        yield* report('large', [{ peakMemoryMib: 3000 }])

        const next = yield* start()

        expect(yield* claim('large')).toMatchObject({
          verification: { runId: next.runId, attempt: 1 },
          expected: { memoryMib: 4 * gib }
        })
      })
    )
  )
})

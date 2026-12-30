import { expect, it } from '@effect/vitest'
import {
  canonicalSha256,
  createId,
  journalSuccess,
  type Event,
  type RunnerExecutionBackend,
  type RunnerRunSandboxes,
  type ResourcePool,
  type RunSandbox,
  sandboxOfNode
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { currentDate, toDate, wallClockMillis } from '@kitman/core/time'
import { runs, runVerifications, stepAttempts, workUnits } from '@kitman/db'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { afterEach, beforeAll } from 'vitest'
import { deployedLoop } from '../deployed-loop.test-support'
import {
  contract,
  createProgramRunHarness,
  withDb,
  withOperations,
  withStore,
  type ProgramRunServices
} from '../program-run.store.test-support'
import { KitmanDb } from '../db'
import { admitIn } from './admission'
import type { EnvironmentClaim } from './environment-room'
import type { ProgramLease } from './shared'

contract('a Run in a chosen backend', () => {
  const h = createProgramRunHarness('run-sandbox')
  const { id, workspaceId, teamId, runnerId, replicaA, runtime, run, failure } = h
  const checkingLoop = `${id}-checking`
  const { claimRun, claimStep, launchStep, leaseOf, stepLease } = h

  beforeAll(() =>
    runtime.runPromise(
      deployedLoop({
        workspaceId,
        digest: digestSha256(checkingLoop, 'hex'),
        loopSlug: checkingLoop,
        manifest: {
          id: checkingLoop,
          capabilities: ['agent_work', 'call', 'verify', 'publish_release', 'run_command'],
          checkout: 'write'
        },
        bundle: 'checking'
      })
    )
  )

  // As `createProgramRunHarness` does with agent Steps: one left active would come up in a later test's claims.
  afterEach(() =>
    runtime.runPromise(
      withDb(db =>
        db
          .update(workUnits)
          .set({ status: 'canceled', settledAt: toDate(wallClockMillis()) })
          .where(
            and(
              eq(workUnits.workspaceId, workspaceId),
              eq(workUnits.kind, 'verification'),
              eq(workUnits.status, 'active')
            )
          )
      )
    )
  )

  const start = (sandbox?: RunSandbox, actorType: 'human' | 'agent' | 'delegated_agent' = 'human') =>
    withStore(store =>
      store.admit({
        workspaceId,
        teamId,
        loop: checkingLoop,
        input: { name: 'Ada' },
        actor: { actorType, actorId: 'user-1' },
        requestedByUserId: 'user-1',
        ...(sandbox === undefined ? undefined : { sandbox })
      })
    )

  const startChild = (lease: ProgramLease, step: string, sandbox?: RunSandbox) =>
    withStore(store =>
      store.admitChild(lease, {
        step,
        loop: checkingLoop,
        input: { name: step },
        deferredName: `call/${step}`,
        ...(sandbox === undefined ? undefined : { sandbox })
      })
    )

  /** Launches an agent Step and a verify Step in the Run. */
  const work = (runId: string) =>
    Effect.gen(function* () {
      const lease = leaseOf(yield* claimRun(runId))
      const step = yield* launchStep(lease, 'build')

      const check = yield* withStore(store =>
        store.startVerification(lease, {
          step: 'verify',
          deferredName: 'verify/verify',
          repoBindingId: `${id}-repo`,
          revision: 'abc123',
          checks: ['test']
        })
      )

      for (const name of ['agent_work/build', 'verify/verify'])
        yield* withStore(store => store.recordActivity(lease, { name, attempt: 1, exit: journalSuccess(null) }))

      return { step: step.stepAttemptId, check: check.verificationId }
    })

  const claimCheck = (environment: EnvironmentClaim, pool: ResourcePool = 'compute') =>
    withStore(store =>
      store.claimVerification({
        ...environment,
        workspaceId,
        pool,
        teamIds: [teamId],
        runnerId,
        runnerReplicaId: replicaA,
        capacitySlot: 'slot-1',
        idempotencyKey: createId(),
        leaseDurationSeconds: 60,
        readsProfiles: true,
        deploys: true,
        resolves: true,
        runsCommands: true
      })
    )

  type ClaimedCheck = NonNullable<Effect.Success<ReturnType<typeof claimCheck>>>

  const checkLease = ({ verification, unit }: ClaimedCheck): ProgramLease => ({
    workUnitId: verification.id,
    leaseOwnerId: unit.leaseOwnerId ?? '',
    runnerReplicaId: unit.leaseRunnerReplicaId ?? '',
    leaseId: unit.leaseId ?? '',
    attempt: verification.attempt,
    fencingToken: unit.fencingToken ?? '',
    capacitySlot: unit.capacitySlot ?? ''
  })

  /** Every agent Step and check a Runner that says `environment` of itself is offered. */
  const offeredTo = (environment: EnvironmentClaim) =>
    Effect.gen(function* () {
      const steps: string[] = []
      const checks: string[] = []

      for (;;) {
        const claimed = yield* claimStep({ harnesses: ['claude'], environment })

        if (claimed === undefined) break
        steps.push(claimed.attempt.id)
      }

      for (;;) {
        const claimed = yield* claimCheck(environment)

        if (claimed === undefined) break
        checks.push(claimed.verification.id)
      }

      return { steps, checks }
    })

  const runsIn = (sandbox: RunSandbox): RunnerRunSandboxes => ({ agents: { [sandbox]: ['claude'] }, checks: [sandbox] })

  const nothing = { steps: [], checks: [] }

  const sandboxOf = (runId: string) =>
    withDb(db => db.select({ sandbox: runs.sandbox }).from(runs).where(eq(runs.id, runId))).pipe(
      Effect.map(([row]) => row?.sandbox)
    )

  const childrenOf = (runId: string) =>
    withDb(db => db.select({ id: runs.id }).from(runs).where(eq(runs.parentRunId, runId)))

  const eventFrom = (kind: 'schedule' | 'webhook', at: string): Event => {
    const eventId = createId()
    const bodyDigest = canonicalSha256({ eventId })

    const signature = {
      scheme: 'hmac' as const,
      keyRef: 'tracker',
      verified: true as const,
      verifiedAt: at,
      bodyDigest
    }

    const origin =
      kind === 'schedule'
        ? ({
            sourceKind: kind,
            source: {
              kind,
              scheduleId: 'schedule-1',
              scheduleVersion: 1,
              bindingId: 'binding-1',
              fireIndex: '1',
              scheduledAt: at,
              timezone: 'UTC',
              misfireDisposition: 'on_time'
            },
            auth: {
              mode: 'transactional_outbox',
              producer: { kind: 'schedule', id: 'schedule-1' },
              transactionId: eventId
            }
          } as const)
        : ({
            sourceKind: kind,
            source: {
              kind,
              integrationId: 'tracker',
              provider: 'linear',
              normalizedEventName: 'task.moved',
              bodyDigest,
              signature
            },
            auth: { mode: 'verified_signature', signature }
          } as const)

    return {
      contractVersion: 'run.v1',
      id: eventId,
      workspaceId,
      eventType: 'task.moved',
      ...origin,
      correlation: {},
      occurredAt: at,
      receivedAt: at,
      ordering: { key: eventId, guarantee: 'arrival', gapPolicy: 'process_arrival' },
      payload: {
        schema: { kind: 'typebox_ref', name: 'Fixture', version: '1', sha256: 'b'.repeat(64) },
        data: {},
        digest: canonicalSha256({})
      },
      deduplication: { scope: 'tracker', keyDigest: bodyDigest, basis: 'provider_delivery' },
      createdAt: at
    }
  }

  const startedBy = (kind: 'schedule' | 'webhook') =>
    Effect.flatMap(KitmanDb, db =>
      db.transaction(tx =>
        Effect.gen(function* () {
          return yield* admitIn(tx, {
            workspaceId,
            teamId,
            loop: checkingLoop,
            input: { name: 'Ada' },
            actor: { actorType: 'human', actorId: 'user-1' },
            requestedByUserId: 'user-1',
            automatic: { event: eventFrom(kind, (yield* currentDate).toISOString()) }
          })
        })
      )
    )

  it.live('refuses the choice from an agent, whoever it acts for', () =>
    Effect.gen(function* () {
      expect(yield* failure(start('vm', 'agent'))).toBe('forbidden')
      expect(yield* failure(start('current', 'delegated_agent'))).toBe('forbidden')
      expect((yield* run(start(undefined, 'delegated_agent'))).sandbox).toBeUndefined()
    })
  )

  it.live("keeps its parent's choice in a Child Run, and in that child's own", () =>
    Effect.gen(function* () {
      const parent = yield* run(start('vm'))
      const lease = leaseOf(yield* run(claimRun(parent.id)))
      const child = yield* run(startChild(lease, 'built'))
      const same = yield* run(startChild(lease, 'same', 'vm'))
      const grandchild = yield* run(startChild(leaseOf(yield* run(claimRun(child.runId))), 'reviewed'))

      expect(parent.sandbox).toBe('vm')
      expect(yield* run(sandboxOf(child.runId))).toBe('vm')
      expect(yield* run(sandboxOf(same.runId))).toBe('vm')
      expect(yield* run(sandboxOf(grandchild.runId))).toBe('vm')
    })
  )

  it.live('takes a choice for each Child Run of a Run a person started without one', () =>
    Effect.gen(function* () {
      const parent = yield* run(start())
      const lease = leaseOf(yield* run(claimRun(parent.id)))
      const current = yield* run(startChild(lease, 'current', 'current'))
      const vm = yield* run(startChild(lease, 'vm', 'vm'))
      const left = yield* run(startChild(lease, 'left'))
      const below = yield* run(startChild(leaseOf(yield* run(claimRun(left.runId))), 'below', 'vm'))

      expect(yield* run(sandboxOf(current.runId))).toBe('current')
      expect(yield* run(sandboxOf(vm.runId))).toBe('vm')
      expect(yield* run(sandboxOf(left.runId))).toBeNull()
      expect(yield* run(sandboxOf(below.runId))).toBe('vm')
    })
  )

  it.live("refuses a child's choice that differs from its parent's own, and starts no Child Run", () =>
    Effect.gen(function* () {
      const parent = yield* run(start('current'))
      const lease = leaseOf(yield* run(claimRun(parent.id)))
      const refused = yield* run(Effect.flip(startChild(lease, 'other', 'vm')))

      expect(refused.message).toContain('was started in `current`')
      expect(yield* run(childrenOf(parent.id))).toEqual([])
    })
  )

  const startedByOthers: readonly (readonly [
    string,
    Effect.Effect<{ readonly id: string }, Error, ProgramRunServices>
  ])[] = [
    ['an agent', start(undefined, 'delegated_agent')],
    ['a Schedule', startedBy('schedule')],
    ['an Event', startedBy('webhook')]
  ]

  it.live.each(startedByOthers)(
    "refuses a child's choice in a Run %s started, and starts no Child Run",
    ([, started]) =>
      Effect.gen(function* () {
        const parent = yield* run(started)
        const lease = leaseOf(yield* run(claimRun(parent.id)))
        const refused = yield* run(Effect.flip(startChild(lease, 'chosen', 'vm')))

        expect(refused.message).toContain('only in a Run a person started')
        expect(yield* run(childrenOf(parent.id))).toEqual([])
        expect((yield* run(startChild(lease, 'left'))).parentRunId).toBe(parent.id)
      })
  )

  it.live('offers a Run started with `vm` only to a Runner that advertises it', () =>
    Effect.gen(function* () {
      const { step, check } = yield* run(work((yield* run(start('vm'))).id))

      expect(yield* run(offeredTo({}))).toEqual(nothing)
      expect(yield* run(offeredTo({ inEnvironments: ['agents', 'checks'] }))).toEqual(nothing)
      expect(yield* run(offeredTo({ runSandboxes: runsIn('current') }))).toEqual(nothing)
      expect(yield* run(offeredTo({ runSandboxes: runsIn('vm'), withoutVmRuns: true }))).toEqual(nothing)
      expect(yield* run(offeredTo({ runSandboxes: runsIn('vm') }))).toEqual({ steps: [step], checks: [check] })
    })
  )

  it.live('offers the Steps and checks of two Child Runs one Loop started each only where its choice runs', () =>
    Effect.gen(function* () {
      const parent = yield* run(start())
      const lease = leaseOf(yield* run(claimRun(parent.id)))
      const current = yield* run(startChild(lease, 'current', 'current'))
      const vm = yield* run(startChild(lease, 'vm', 'vm'))
      const inCurrent = yield* run(work(current.runId))
      const inVm = yield* run(work(vm.runId))

      expect(yield* run(offeredTo({}))).toEqual(nothing)
      expect(yield* run(offeredTo({ runSandboxes: runsIn('vm') }))).toEqual({
        steps: [inVm.step],
        checks: [inVm.check]
      })
      expect(yield* run(offeredTo({ runSandboxes: runsIn('current') }))).toEqual({
        steps: [inCurrent.step],
        checks: [inCurrent.check]
      })
    })
  )

  const unrestrictedWork = [
    ['deploy', 'compute', { deploy: { tag: 'v3.0.0' } }],
    ['`deploy` command', 'compute', { revision: 'abc123', command: { run: 'deploy' } }],
    ['resolve', 'io', { resolve: { revisions: ['main'] } }]
  ] as const

  it.live.each(unrestrictedWork)(
    'offers the %s of a Run started with `vm` to a Runner without it, to run as its settings say',
    ([, pool, asked]) =>
      Effect.gen(function* () {
        const started = yield* run(start('vm'))
        const lease = leaseOf(yield* run(claimRun(started.id)))

        const { verificationId } = yield* run(
          withStore(store =>
            store.startVerification(lease, {
              step: 'unrestricted',
              deferredName: 'unrestricted/unrestricted',
              repoBindingId: `${id}-repo`,
              ...asked
            })
          )
        )

        const claimed = yield* run(claimCheck({}, pool))

        expect(claimed?.verification.id).toBe(verificationId)
        expect(claimed?.runSandbox).toBeUndefined()
      })
  )

  it.live('tells the Runner of a check the sandbox its Run was started in', () =>
    Effect.gen(function* () {
      const { check } = yield* run(work((yield* run(start('vm'))).id))
      const claimed = yield* run(claimCheck({ runSandboxes: runsIn('vm') }))

      expect(claimed?.verification.id).toBe(check)
      expect(claimed?.runSandbox).toBe('vm')
    })
  )

  it.live('offers a check that ran out of memory again where its Run works, to a Runner that gives it more', () =>
    Effect.gen(function* () {
      const { check } = yield* run(work((yield* run(start('vm'))).id))

      yield* run(
        withDb(db =>
          db
            .update(runVerifications)
            .set({ outOfMemoryJson: { work: { kind: 'check', check: 'test' }, memoryMib: 8192, times: 1 } })
            .where(eq(runVerifications.id, check))
        )
      )

      const givenMib = (environmentMemoryMib: number) =>
        run(claimCheck({ runSandboxes: runsIn('vm'), environmentMemoryMib }))

      expect(yield* givenMib(8192)).toBeUndefined()

      const claimed = yield* givenMib(32_768)

      expect(claimed?.verification.id).toBe(check)
      expect(claimed?.expected?.memoryMib).toBe(16_384)
    })
  )

  it.live('offers a Step that applies a change, which starts an agent on a conflict, only where its Run works', () =>
    Effect.gen(function* () {
      const { step } = yield* run(work((yield* run(start('vm'))).id))

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            const [launched] = yield* db.select().from(stepAttempts).where(eq(stepAttempts.id, step))

            if (launched?.launchJson == null) return yield* Effect.die('the Step has no launch')
            yield* db
              .update(stepAttempts)
              .set({ launchJson: { ...launched.launchJson, applyChange: { revision: 'a'.repeat(40) } } })
              .where(eq(stepAttempts.id, step))
          })
        )
      )

      const claimedBy = (environment: EnvironmentClaim) =>
        Effect.map(
          run(claimStep({ harnesses: ['claude'], appliesChanges: true, environment })),
          claimed => claimed?.attempt.id
        )

      const vmsWait: EnvironmentClaim = { inEnvironments: ['agents'], withoutEnvironments: true }

      expect(yield* claimedBy({})).toBeUndefined()
      expect(yield* claimedBy({ runSandboxes: runsIn('current') })).toBeUndefined()
      expect(yield* claimedBy({ runSandboxes: runsIn('vm'), withoutVmRuns: true })).toBeUndefined()
      expect(yield* claimedBy({ runSandboxes: runsIn('vm'), ...vmsWait })).toBeUndefined()
      expect(yield* claimedBy({ runSandboxes: runsIn('vm') })).toBe(step)
    })
  )

  const checkRow = (checkId: string) =>
    withDb(db => db.select().from(runVerifications).where(eq(runVerifications.id, checkId))).pipe(
      Effect.map(([row]) => row)
    )

  /** Claims the check of a new Run, whose Runner then says it runs in `vm`. */
  const checkInVm = Effect.gen(function* () {
    const started = yield* start('vm')
    const { check } = yield* work(started.id)
    const claimed = yield* claimCheck({ runSandboxes: runsIn('vm') })

    if (claimed?.verification.id !== check) return yield* Effect.die('the Runner was not offered the check')
    yield* withStore(store => store.heartbeatVerification(checkLease(claimed), 60, 'vm'))

    return { runId: started.id, check }
  })

  const loseLease = (checkId: string) =>
    withDb(db =>
      db
        .update(workUnits)
        .set({ leaseExpiresAt: toDate(wallClockMillis() - 60_000) })
        .where(eq(workUnits.id, checkId))
    )

  it.live('forgets what a check ran in once its Runner is lost and it is to run again', () =>
    Effect.gen(function* () {
      const { check } = yield* run(checkInVm)
      expect(yield* run(checkRow(check))).toMatchObject({ attempt: 1, ranIn: 'vm' })

      yield* run(loseLease(check))
      yield* run(claimCheck({ runSandboxes: runsIn('vm') }))

      expect(yield* run(checkRow(check))).toMatchObject({ attempt: 2, ranIn: null })
    })
  )

  it.live('keeps what finished work ran in while it is only pushed again', () =>
    Effect.gen(function* () {
      const { check } = yield* run(checkInVm)

      yield* run(
        withDb(db =>
          db
            .update(runVerifications)
            .set({
              heldWorkJson: {
                ref: 'refs/kitman/checkpoints/held',
                revision: 'a'.repeat(40),
                evidence: { head: { revision: 'a'.repeat(40), tree: 'b'.repeat(40), checks: [] } }
              }
            })
            .where(eq(runVerifications.id, check))
        )
      )
      yield* run(loseLease(check))
      yield* run(withStore(store => store.reofferExpiredLeases()))
      yield* run(claimCheck({ runSandboxes: runsIn('vm') }))

      expect((yield* run(checkRow(check)))?.ranIn).toBe('vm')
    })
  )

  it.live('forgets what a failed check ran in when its Run is resumed', () =>
    Effect.gen(function* () {
      const { runId, check } = yield* run(checkInVm)

      yield* run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db.update(runVerifications).set({ status: 'failed' }).where(eq(runVerifications.id, check))
            yield* db.update(workUnits).set({ status: 'failed' }).where(eq(workUnits.id, check))
            yield* db.update(runs).set({ status: 'failed' }).where(eq(runs.id, runId))
          })
        )
      )
      yield* run(withOperations(operations => operations.resume(runId)))

      expect(yield* run(checkRow(check))).toMatchObject({ status: 'waiting', ranIn: null })
    })
  )

  it.live('shows what the Steps and checks of two Runs on one Runner ran in', () =>
    Effect.gen(function* () {
      const both: EnvironmentClaim = {
        runSandboxes: { agents: { vm: ['claude'], current: ['claude'] }, checks: ['vm', 'current'] }
      }

      /** Runs a Run's agent Step and check in `ranIn`, as the one Runner reports it. */
      const shownIn = (sandbox: RunSandbox, ranIn: RunnerExecutionBackend) =>
        Effect.gen(function* () {
          const started = yield* start(sandbox)
          yield* work(started.id)
          const step = yield* claimStep({ harnesses: ['claude'], environment: both })
          const check = yield* claimCheck(both)

          if (step === undefined || check === undefined) return yield* Effect.die('the Runner was offered no work')
          yield* withStore(store => store.heartbeatAgentStep(stepLease(step), 60, { ranIn }))
          yield* withStore(store => store.heartbeatVerification(checkLease(check), 60, ranIn))

          const shown = yield* withOperations(operations => operations.show(started.id))

          return shown.graph.columns.flat().map(node => [node.name, sandboxOfNode(node)])
        })

      expect(yield* run(shownIn('vm', 'vm'))).toEqual([
        ['build', 'vm'],
        ['verify', 'vm']
      ])
      expect(yield* run(shownIn('current', 'srt'))).toEqual([
        ['build', 'srt'],
        ['verify', 'srt']
      ])
    })
  )

  it.live('offers a Runner whose VMs wait the work of a Run started in its other sandbox', () =>
    Effect.gen(function* () {
      const { step, check } = yield* run(work((yield* run(start('current'))).id))
      const settled = yield* run(work((yield* run(start())).id))

      const waiting: EnvironmentClaim = {
        inEnvironments: ['agents', 'checks'],
        withoutEnvironments: true,
        runSandboxes: { agents: { vm: ['claude'], current: ['claude'] }, checks: ['vm', 'current'] }
      }

      expect(yield* run(offeredTo(waiting))).toEqual({ steps: [step], checks: [check] })
      expect(yield* run(offeredTo({ inEnvironments: ['agents', 'checks'] }))).toEqual({
        steps: [settled.step],
        checks: [settled.check]
      })
    })
  )
})

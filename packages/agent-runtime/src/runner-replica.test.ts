import { TestFailure } from '@kitman/core/test-failure'
import type {
  ReportedUnclaimedEnvironment,
  ResourcePool,
  VerificationWorkUnit,
  WorkUnit,
  WorkUnitClaimResult
} from '@kitman/core'
import { toEpochMillis } from '@kitman/core/time'
import type { ResourceClass } from '@kitman/core/resource-class'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Clock from 'effect/Clock'
import * as Data from 'effect/Data'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Logger from 'effect/Logger'
import * as Scope from 'effect/Scope'
import { TestClock } from 'effect/testing'
import { describe, expect, it } from '@effect/vitest'
import { Canceled, LeaseRevoked, Settled, Steer, WorkAvailable } from '@kitman/live/rpc/runner'
import {
  controlFailureKind,
  failedWhenUnrun,
  isDeployBesideSlots,
  isNamedDeploy,
  makeReplicaSignals,
  computePermits,
  RunnerReplicaCancellation,
  runReplica,
  runClaimedVerification,
  runInClass,
  superviseReplica,
  type ClaimOptions,
  type HarnessSpend,
  type ReplicaSignals,
  type RunnerReplicaControl,
  type WorkExecutor,
  type ComputePermit,
  type ComputePermits
} from './runner-replica'
import { AgentStepFailure } from './agent-step-attempt'
import { checksRunningOf, makeChecksUnderWay } from './checks-under-way'
import { claimWatch } from './claim-watch'
import { runProcess } from './command'
import { makeEnvironmentReports } from './environment-reports'
import { makeLocalVerificationQueue } from './local-verification-queue'
import { processAlive, stopProcess } from './detached-process.test-support'
import { workProcessesByEnvironment, workUnitProcessEnvironment } from './step-processes'
import { workHolds } from './work-holds'

/** A control-plane response failure, shaped like the SDK's client error. */
class ControlFault extends Data.TaggedError('ControlFault')<{
  readonly message: string
  readonly status?: number
  readonly code?: string
}> {}

const staleLease = () => new ControlFault({ message: 'stale', status: 409, code: 'stale_lease' })

// SAFETY: a partial WorkUnit fixture; runReplica reads only the id and lease.
const work = {
  id: 'work-1',
  lease: {
    leaseOwnerId: 'runner-1',
    runnerReplicaId: 'replica-1',
    leaseId: 'lease-1',
    attempt: 1,
    fencingToken: 'fence-1',
    capacitySlot: 'slot-1',
    leaseExpiresAt: '2026-01-01T00:01:00.000Z',
    lastHeartbeatAt: '2026-01-01T00:00:00.000Z'
  }
} as WorkUnit

const deployLeasedUntil = (leaseExpiresAt: string) =>
  // SAFETY: a partial Verification fixture; runReplica reads only its id, lease, kind and command.
  ({
    ...work,
    kind: 'verification',
    checks: [],
    command: { run: 'deploy', args: ['v1.4.0'] },
    lease: { ...work.lease, leaseExpiresAt }
  }) as WorkUnit

describe('runReplica', () => {
  it.effect('uses the canonical control-plane sequence without releasing terminal work', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.sync(() => void calls.push('replica')),
        claim: () =>
          Effect.sync(() => {
            calls.push('claim')

            return { workUnit: work }
          }),
        heartbeatWork: () => Effect.sync(() => void calls.push('work')),
        complete: () => Effect.sync(() => void calls.push('complete')),
        releaseUnstarted: () => Effect.void,
        release: () => Effect.sync(() => void calls.push('release')),
        finished: () => Effect.sync(() => void calls.push('finished'))
      }

      const result = yield* runReplica(control, {
        execute: () =>
          Effect.sync(() => {
            calls.push('execute')

            return { status: 'completed' }
          })
      })

      expect(result).toEqual({ status: 'completed', workUnitId: 'work-1' })
      expect(calls).toEqual(['claim', 'execute', 'complete', 'finished'])
    })
  )

  it.live(
    'completes work while Kitman takes no report of its Environment, and has each taken once afterwards',
    () =>
      Effect.gen(function* () {
        const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'kitman-reports-' })
        const taken: ReportedUnclaimedEnvironment[] = []
        const refused = yield* Deferred.make<void>()
        let isCutOff = true
        let completed = false

        const { want } = yield* makeEnvironmentReports({
          directory,
          isAlone: () => true,
          wasNotRemoved: () => false,
          running: Effect.succeed([]),
          report: reported =>
            Effect.suspend(() => {
              if (isCutOff)
                return Effect.andThen(
                  Deferred.succeed(refused, undefined),
                  Effect.fail(new ControlFault({ message: 'socket closed' }))
                )
              taken.push(reported)

              return Effect.void
            })
        })

        const control: RunnerReplicaControl = {
          heartbeatReplica: () => Effect.void,
          claim: () => Effect.succeed({ workUnit: work }),
          heartbeatWork: () => Effect.void,
          complete: () => Effect.sync(() => void (completed = true)),
          releaseUnstarted: () => Effect.void,
          release: () => Effect.void
        }

        yield* runReplica(control, {
          execute: () =>
            Effect.gen(function* () {
              const wanted = yield* want({ kind: 'after_merge', repoBindingId: 'repo-1', workUnitId: work.id })
              yield* Effect.sleep('10 millis')
              yield* wanted.started('vm-1')
              yield* Effect.sleep('10 millis')

              return { status: 'completed' as const }
            }).pipe(Effect.scoped)
        })
        expect(completed).toBe(true)
        yield* Deferred.await(refused)
        expect(taken).toEqual([])

        const backAt = yield* Clock.currentTimeMillis
        isCutOff = false
        yield* Effect.sleep('20 millis').pipe(Effect.repeat({ until: () => taken.length >= 3 }))

        expect(taken.map(({ state }) => state)).toEqual(['wanted', 'started', 'ended'])
        const times = taken.map(({ at }) => toEpochMillis(at))
        expect(new Set(times).size).toBe(3)
        expect(times).toEqual(times.toSorted((a, b) => a - b))
        expect(Math.max(...times)).toBeLessThanOrEqual(backAt)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    30_000
  )

  it.effect('reaps the processes of work that completed before it reports the outcome', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => Effect.void,
        complete: () => Effect.sync(() => void calls.push('complete')),
        releaseUnstarted: () => Effect.void,
        release: () => Effect.sync(() => void calls.push('release'))
      }

      yield* runReplica(control, {
        execute: () => Effect.sync(() => (calls.push('execute'), { status: 'completed' as const })),
        reap: unit => Effect.sync(() => void calls.push(`reap ${unit.id}`))
      })

      expect(calls).toEqual(['execute', 'reap work-1', 'complete'])
    })
  )

  it.effect('is idle when the server has no work', () =>
    Effect.gen(function* () {
      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({}),
        heartbeatWork: () => Effect.void,
        complete: () => Effect.void,
        releaseUnstarted: () => Effect.void,
        release: () => Effect.void
      }

      expect(yield* runReplica(control, { execute: () => Effect.die('must not execute') })).toEqual({ status: 'idle' })
    })
  )

  it.effect('releases work that this runner cannot execute', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => Effect.void,
        complete: () => Effect.die('must not complete deferred work'),
        releaseUnstarted: () => Effect.void,
        release: () => Effect.sync(() => void calls.push('release'))
      }

      expect(yield* runReplica(control, { execute: () => Effect.succeed({ status: 'deferred' as const }) })).toEqual({
        status: 'deferred'
      })
      expect(calls).toEqual(['release'])
    })
  )

  it.effect('gives back work that never started as such, with the reason', () =>
    Effect.gen(function* () {
      const crashed = { reason: 'cannot lock ref' }
      const unstarted: unknown[] = []

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => Effect.void,
        complete: () => Effect.die('must not complete work that never started'),
        releaseUnstarted: (_id, _lease, reason) => Effect.sync(() => void unstarted.push(reason)),
        release: () => Effect.die('must not end a command that never started')
      }

      const deferred = { status: 'deferred' as const, unstarted: true as const, crashed }

      expect(yield* runReplica(control, { execute: () => Effect.succeed(deferred) })).toEqual({ status: 'deferred' })
      expect(unstarted).toEqual([crashed])
    })
  )

  it.effect.each([
    { reason: 'an error', execution: Effect.fail(new TestFailure({ message: 'git clone failed' })) },
    { reason: 'a defect', execution: Effect.die(new TestFailure({ message: 'git clone failed' })) }
  ])('fails a Work Unit that $reason kept from running, so it is not offered again', ({ execution }) =>
    Effect.gen(function* () {
      const released: string[] = []
      const completed: unknown[] = []

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => Effect.void,
        complete: ({ outcome }) => Effect.sync(() => void completed.push(outcome)),
        releaseUnstarted: () => Effect.void,
        release: id => Effect.sync(() => void released.push(id))
      }

      yield* runReplica(control, { execute: () => execution.pipe(failedWhenUnrun('agent Step')) })

      expect(released).toEqual([])
      expect(completed).toEqual([{ status: 'failed', failureSummary: 'Runner agent Step failed: git clone failed' }])
    })
  )

  it.effect('fails a Work Unit that its Runner host kept from running with the cause its typed error names', () =>
    Effect.gen(function* () {
      const completed: unknown[] = []

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => Effect.void,
        complete: ({ outcome }) => Effect.sync(() => void completed.push(outcome)),
        releaseUnstarted: () => Effect.void,
        release: () => Effect.void
      }

      const missing = Effect.fail(new AgentStepFailure({ reason: 'sandbox_unavailable', summary: 'srt is missing' }))

      yield* runReplica(control, { execute: () => missing.pipe(failedWhenUnrun('agent Step')) })

      expect(completed).toEqual([expect.objectContaining({ status: 'failed', hostCause: 'sandbox' })])
    })
  )

  it.effect('releases a claimed lease when execution fails', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => Effect.void,
        complete: () => Effect.void,
        releaseUnstarted: () => Effect.void,
        release: () => Effect.sync(() => void calls.push('release'))
      }

      const exit = yield* Effect.exit(
        runReplica(control, { execute: () => Effect.fail(new TestFailure({ message: 'executor_failed' })) })
      )

      expect(calls).toEqual(['release'])
      expect(Exit.isFailure(exit)).toBe(true)
    })
  )

  it.effect('releases the lease of the work it is executing when the Runner stops', () =>
    Effect.gen(function* () {
      const released: string[] = []

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => Effect.void,
        complete: () => Effect.die('must not complete interrupted work'),
        releaseUnstarted: () => Effect.void,
        release: workUnitId => Effect.sync(() => void released.push(workUnitId))
      }

      const replica = yield* Effect.forkChild(runReplica(control, { execute: () => Effect.never }))

      yield* Effect.yieldNow
      yield* Fiber.interrupt(replica)

      expect(released).toEqual(['work-1'])
    })
  )

  it.effect('stops within 5 seconds when the API is away and its release cannot be sent', () =>
    Effect.gen(function* () {
      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => Effect.void,
        complete: () => Effect.die('must not complete interrupted work'),
        releaseUnstarted: () => Effect.void,
        // An RPC call waits for its connection to come back.
        release: () => Effect.never
      }

      const replica = yield* Effect.forkChild(runReplica(control, { execute: () => Effect.never }))

      yield* Effect.yieldNow
      const stopping = yield* Effect.forkChild(Fiber.interrupt(replica))

      yield* TestClock.adjust('5 seconds')
      yield* Fiber.join(stopping)
    })
  )

  it.live('retries idempotent completion a bounded number of times', () =>
    Effect.gen(function* () {
      let completions = 0

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => Effect.void,
        complete: () => {
          completions++

          return completions < 3 ? Effect.fail(new TestFailure({ message: 'temporary' })) : Effect.void
        },
        releaseUnstarted: () => Effect.void,
        release: () => Effect.void
      }

      yield* runReplica(control, { execute: () => Effect.succeed({ status: 'completed' }) })
      expect(completions).toBe(3)
    })
  )

  it.live('retries a lost claim reply with the same idempotency key', () =>
    Effect.gen(function* () {
      let claims = 0
      let executions = 0
      const keys: string[] = []

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: idempotencyKey => {
          claims++
          keys.push(idempotencyKey)

          return claims === 1
            ? Effect.fail(new TestFailure({ message: 'lost control-plane reply' }))
            : Effect.succeed({ workUnit: work })
        },
        heartbeatWork: () => Effect.void,
        complete: () => Effect.void,
        releaseUnstarted: () => Effect.void,
        release: () => Effect.void
      }

      yield* runReplica(control, {
        execute: () =>
          Effect.sync(() => {
            executions++

            return { status: 'completed' as const }
          })
      })
      expect({ claims, executions }).toEqual({ claims: 2, executions: 1 })
      expect(keys).toEqual([keys[0], keys[0]])
    })
  )

  it.effect('uses the controlled clock for lease heartbeats', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => Effect.sync(() => void calls.push('work')),
        complete: () => Effect.void,
        releaseUnstarted: () => Effect.void,
        release: () => Effect.void
      }

      const program = Effect.scoped(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkScoped(
            runReplica(control, {
              execute: () => Effect.sleep(61_000).pipe(Effect.map(() => ({ status: 'completed' as const })))
            })
          )

          yield* Effect.yieldNow
          yield* TestClock.testClockWith(clock => clock.adjust(30_000))
          expect(calls).toEqual(['work'])
          void fiber
        })
      ).pipe(Effect.provide(TestClock.layer()))

      yield* program
    })
  )

  it.effect('interrupts the executor and releases the lease when work heartbeat renewal is lost', () =>
    Effect.gen(function* () {
      let interrupted = false
      let releases = 0

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => Effect.fail(new TestFailure({ message: 'lease lost' })),
        complete: () => Effect.die('must not complete after lease loss'),
        releaseUnstarted: () => Effect.void,
        release: () => Effect.sync(() => void releases++)
      }

      const program = Effect.scoped(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkScoped(
            runReplica(control, {
              execute: () => Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => void (interrupted = true))))
            })
          )

          yield* Effect.yieldNow
          yield* TestClock.testClockWith(clock => clock.adjust(30_000))
          yield* Effect.yieldNow
          yield* TestClock.testClockWith(clock => clock.adjust(1_000))
          yield* Effect.exit(Fiber.join(fiber))
        })
      ).pipe(Effect.provide(TestClock.layer()))

      yield* program
      expect(interrupted).toBe(true)
      expect(releases).toBe(1)
    })
  )

  it.effect('interrupts the executor and reports a requested cancellation', () =>
    Effect.gen(function* () {
      let interrupted = false
      const completions: unknown[] = []

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => Effect.fail(new RunnerReplicaCancellation()),
        complete: completion => Effect.sync(() => void completions.push(completion)),
        releaseUnstarted: () => Effect.void,
        release: () => Effect.die('must not release a requested cancellation')
      }

      const program = Effect.scoped(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkScoped(
            runReplica(control, {
              execute: () => Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => void (interrupted = true))))
            })
          )

          yield* TestClock.testClockWith(clock => clock.adjust(30_000))
          yield* Fiber.join(fiber)
        })
      ).pipe(Effect.provide(TestClock.layer()))

      yield* program
      expect(interrupted).toBe(true)
      expect(completions).toEqual([
        expect.objectContaining({
          workUnitId: 'work-1',
          outcome: { status: 'canceled', failureSummary: 'Cancellation requested' }
        })
      ])
    })
  )

  it.effect('stops the execution and never heartbeats or completes a Work Unit whose lease was lost', () =>
    Effect.gen(function* () {
      let interrupted = false
      const calls: string[] = []

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => Effect.sync(() => void calls.push('work')).pipe(Effect.andThen(Effect.fail(staleLease()))),
        complete: () => Effect.sync(() => void calls.push('complete')),
        releaseUnstarted: () => Effect.void,
        release: () => Effect.sync(() => void calls.push('release')),
        finished: () => Effect.sync(() => void calls.push('finished'))
      }

      const exit = yield* Effect.scoped(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkScoped(
            runReplica(control, {
              execute: () => Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => void (interrupted = true))))
            })
          )

          yield* TestClock.testClockWith(clock => clock.adjust(30_000))
          const exit = yield* Effect.exit(Fiber.join(fiber))
          yield* TestClock.testClockWith(clock => clock.adjust(300_000))

          return exit
        })
      ).pipe(Effect.provide(TestClock.layer()))

      expect(interrupted).toBe(true)
      expect(calls).toEqual(['work', 'finished'])
      expect(Exit.isFailure(exit)).toBe(true)
    })
  )

  it.effect('retries a transient heartbeat failure and keeps the lease', () =>
    Effect.gen(function* () {
      let heartbeats = 0

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () =>
          ++heartbeats === 1 ? Effect.fail(new ControlFault({ message: 'unavailable', status: 503 })) : Effect.void,
        complete: () => Effect.void,
        releaseUnstarted: () => Effect.void,
        release: () => Effect.die('must not release a held lease')
      }

      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkScoped(
            runReplica(control, {
              execute: () => Effect.sleep(40_000).pipe(Effect.as({ status: 'completed' as const }))
            })
          )

          yield* TestClock.testClockWith(clock => clock.adjust(40_000))

          return yield* Fiber.join(fiber)
        })
      ).pipe(Effect.provide(TestClock.layer()))

      expect(result).toEqual({ status: 'completed', workUnitId: 'work-1' })
      expect(heartbeats).toBe(2)
    })
  )

  /** A control plane that offers `workUnit`, renews its lease by `heartbeatWork` and records what it is told. */
  const offering = (workUnit: WorkUnit, heartbeatWork: RunnerReplicaControl['heartbeatWork']) => {
    const calls: string[] = []

    const control: RunnerReplicaControl = {
      heartbeatReplica: () => Effect.void,
      claim: () => Effect.succeed({ workUnit }),
      heartbeatWork,
      complete: () => Effect.sync(() => void calls.push('complete')),
      releaseUnstarted: () => Effect.sync(() => void calls.push('releaseUnstarted')),
      release: () => Effect.sync(() => void calls.push('release'))
    }

    return { control, calls }
  }

  it.effect('ends a deploy whose Runner is cut off from Kitman before its lease expires', () =>
    Effect.gen(function* () {
      const leaseSeconds = 120
      const { control } = offering(deployLeasedUntil('2026-01-01T00:02:00.000Z'), () => Effect.never)
      const started = yield* Deferred.make<number>()

      const platform = yield* Effect.context<BunServices.BunServices>()

      const running = yield* Effect.forkChild(
        runReplica(control, {
          execute: () =>
            runProcess(['sh', '-c', 'echo $$; exec sleep 300'], {
              timeout: '3 hours',
              onOutput: chunk => Deferred.succeed(started, Number(new TextDecoder().decode(chunk)))
            }).pipe(Effect.as({ status: 'completed' as const }), Effect.provideContext(platform))
        })
      )

      const deployProcess = yield* Deferred.await(started)
      const deployAlive = () => processAlive(deployProcess)
      yield* Effect.addFinalizer(() => Effect.sync(() => stopProcess(-deployProcess)))
      const aliveAtStart = deployAlive()

      // The process ends in real time, so each second of the lease gives it a moment to.
      for (let second = 1; second < leaseSeconds && deployAlive(); second += 1) {
        yield* TestClock.adjust('1 second')
        yield* TestClock.withLive(Effect.sleep('10 millis'))
      }

      const aliveAtLeaseEnd = deployAlive()
      yield* Fiber.interrupt(running)

      expect(aliveAtStart).toBe(true)
      expect(aliveAtLeaseEnd, 'the deploy still runs as its lease expires').toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect.each([
    { cutOff: 'hangs', unreachable: Effect.never },
    { cutOff: 'fails', unreachable: Effect.fail(new ControlFault({ message: 'unavailable', status: 503 })) }
  ])(
    'keeps a deploy running, and reports it once, when a connection that $cutOff returns before the deadline',
    ({ unreachable }) =>
      Effect.gen(function* () {
        const reconnected = yield* Deferred.make<void>()
        const started = yield* Deferred.make<number>()

        const { control, calls } = offering(deployLeasedUntil('2026-01-01T00:02:00.000Z'), () =>
          Effect.raceFirst(Deferred.await(reconnected), unreachable)
        )

        const platform = yield* Effect.context<BunServices.BunServices>()

        const running = yield* Effect.forkChild(
          runReplica(control, {
            execute: () =>
              runProcess(['sh', '-c', "trap 'exit 0' USR1; echo $$; while :; do /bin/sleep 0.02; done"], {
                timeout: '3 hours',
                onOutput: chunk => Deferred.succeed(started, Number(new TextDecoder().decode(chunk)))
              }).pipe(Effect.as({ status: 'completed' as const }), Effect.provideContext(platform))
          })
        )

        const deployProcess = yield* Deferred.await(started)
        yield* Effect.addFinalizer(() => Effect.sync(() => stopProcess(-deployProcess)))

        yield* TestClock.adjust('85 seconds')
        yield* Deferred.succeed(reconnected, undefined)
        yield* TestClock.adjust('10 minutes')
        yield* TestClock.withLive(Effect.sleep('100 millis'))

        expect(processAlive(deployProcess)).toBe(true)
        expect(calls).toEqual([])

        process.kill(deployProcess, 'SIGUSR1')

        expect(yield* Fiber.join(running)).toEqual({ status: 'completed', workUnitId: 'work-1' })
        expect(calls).toEqual(['complete'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect(
    'ends a cut-off deploy that ignores SIGTERM, and what it left in the background, before its lease expires',
    () =>
      Effect.gen(function* () {
        const { control, calls } = offering(deployLeasedUntil('2026-01-01T00:02:00.000Z'), () => Effect.never)
        const started = yield* Deferred.make<readonly number[]>()
        const platform = yield* Effect.context<BunServices.BunServices>()
        const { runnerId, reap } = yield* workProcessesByEnvironment
        const deployId = `deploy-${process.pid}`

        const script = [
          "trap '' TERM",
          '/bin/sleep 300 & grouped=$!',
          'setsid /bin/sleep 300 & detached=$!',
          'echo "$$ $grouped $detached"',
          'while :; do /bin/sleep 0.1; done'
        ].join('\n')

        const running = yield* Effect.forkChild(
          runReplica(control, {
            execute: () =>
              runProcess(['sh', '-c', script], {
                timeout: '3 hours',
                env: workUnitProcessEnvironment(runnerId, deployId, {}),
                onOutput: chunk =>
                  Deferred.succeed(started, new TextDecoder().decode(chunk).trim().split(' ').map(Number))
              }).pipe(Effect.as({ status: 'completed' as const }), Effect.provideContext(platform)),
            reap: () => reap(deployId)
          })
        )

        const processes = yield* Deferred.await(started)
        yield* Effect.addFinalizer(() => Effect.sync(() => processes.forEach(stopProcess)))
        const alive = () => processes.filter(processAlive)

        yield* TestClock.adjust('89 seconds')
        yield* TestClock.withLive(Effect.sleep('100 millis'))
        expect(alive()).toEqual(processes)

        // The process group's grace runs in real time, so the lease's last seconds pass at that pace.
        for (let second = 90; second < 120 && alive().length > 0; second += 1) {
          yield* TestClock.adjust('1 second')
          yield* TestClock.withLive(Effect.sleep('1 second'))
        }

        expect(alive(), 'what still runs as the lease expires').toEqual([])
        yield* TestClock.adjust('10 seconds')
        expect(yield* Fiber.join(running)).toEqual({ status: 'deferred' })
        expect(calls).toEqual(['release'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )

  it.effect('reaps a cut-off deploy whose execution ignores interruption before its lease expires', () =>
    Effect.gen(function* () {
      const { control, calls } = offering(deployLeasedUntil('2026-01-01T00:02:00.000Z'), () => Effect.never)
      const reaped = yield* Deferred.make<number>()

      const running = yield* Effect.forkChild(
        runReplica(control, {
          execute: () => Effect.uninterruptible(Effect.as(Deferred.await(reaped), { status: 'completed' as const })),
          reap: () => Effect.flatMap(Clock.currentTimeMillis, now => Effect.asVoid(Deferred.succeed(reaped, now)))
        })
      )

      yield* TestClock.adjust('5 minutes')

      expect(yield* Fiber.join(running)).toEqual({ status: 'deferred' })
      expect(yield* Deferred.await(reaped)).toBeLessThan(120_000)
      expect(calls).toEqual(['release'])
    })
  )

  it.effect("counts a deploy's deadline from when its last renewal was asked, not from its late answer", () =>
    Effect.gen(function* () {
      const askedAt: number[] = []
      let endedAt: number | undefined

      const { control } = offering(deployLeasedUntil('2026-01-01T00:02:00.000Z'), () =>
        Effect.flatMap(Clock.currentTimeMillis, now => {
          askedAt.push(now)

          return askedAt.length === 1 ? Effect.sleep('40 seconds') : Effect.never
        })
      )

      const running = yield* Effect.forkChild(
        runReplica(control, {
          execute: () =>
            Effect.never.pipe(
              Effect.onInterrupt(() => Effect.map(Clock.currentTimeMillis, now => void (endedAt = now)))
            )
        })
      )

      yield* TestClock.adjust('5 minutes')

      expect(yield* Fiber.join(running)).toEqual({ status: 'deferred' })
      expect(askedAt).toEqual([15_000, 55_000])
      expect(endedAt).toBe(15_000 + 90_000)
    })
  )

  it.effect("keeps a deploy running past Kitman's default lease of 60 seconds while its renewals are answered", () =>
    Effect.gen(function* () {
      const { control, calls } = offering(deployLeasedUntil('2026-01-01T00:01:00.000Z'), () =>
        Effect.sleep('5 seconds')
      )

      const running = yield* Effect.forkChild(
        runReplica(control, { execute: () => Effect.as(Effect.sleep('1 hour'), { status: 'completed' as const }) })
      )

      yield* TestClock.adjust('61 minutes')

      expect(yield* Fiber.join(running)).toEqual({ status: 'completed', workUnitId: 'work-1' })
      expect(calls).toEqual(['complete'])
    })
  )

  it.effect('starts a deploy whose claim was answered late only once its lease is renewed', () =>
    Effect.gen(function* () {
      const events: string[] = []

      const { control } = offering(deployLeasedUntil('2026-01-01T00:01:00.000Z'), () =>
        Effect.andThen(
          Effect.sleep('5 seconds'),
          Effect.sync(() => void events.push('renewed'))
        )
      )

      const late: RunnerReplicaControl = {
        ...control,
        claim: () => Effect.andThen(Effect.sleep('50 seconds'), control.claim('late', { pool: 'io' }))
      }

      const running = yield* Effect.forkChild(
        runReplica(late, {
          execute: () => Effect.sync(() => (events.push('started'), { status: 'completed' as const }))
        })
      )

      yield* TestClock.adjust('1 minute')
      yield* Fiber.join(running)

      expect(events).toEqual(['renewed', 'started'])
    })
  )

  it.effect('keeps a deploy running when a renewal fails only once its dead socket is noticed', () =>
    Effect.gen(function* () {
      const askedSeconds: (number | undefined)[] = []

      const { control, calls } = offering(
        deployLeasedUntil('2026-01-01T00:01:00.000Z'),
        (_workUnitId, _lease, leaseDurationSeconds) =>
          Effect.suspend(() => {
            askedSeconds.push(leaseDurationSeconds)

            // The WebSocket's ping interval and ping timeout are 25 seconds each.
            return askedSeconds.length === 3
              ? Effect.andThen(
                  Effect.sleep('50 seconds'),
                  Effect.fail(new ControlFault({ message: 'socket closed', status: 503 }))
                )
              : Effect.void
          })
      )

      const running = yield* Effect.forkChild(
        runReplica(control, { execute: () => Effect.as(Effect.sleep('10 minutes'), { status: 'completed' as const }) })
      )

      yield* TestClock.adjust('10 minutes')

      expect(yield* Fiber.join(running)).toEqual({ status: 'completed', workUnitId: 'work-1' })
      expect(calls).toEqual(['complete'])
      expect(new Set(askedSeconds)).toEqual(new Set([120]))
    })
  )

  it.effect('renews again before it starts a deploy whose renewal was answered late', () =>
    Effect.gen(function* () {
      const events: string[] = []

      const { control } = offering(deployLeasedUntil('2026-01-01T00:01:00.000Z'), () =>
        Effect.andThen(
          events.length === 0 ? Effect.sleep('100 seconds') : Effect.void,
          Effect.sync(() => void events.push('renewed'))
        )
      )

      const running = yield* Effect.forkChild(
        runReplica(control, {
          execute: () => Effect.sync(() => (events.push('started'), { status: 'completed' as const }))
        })
      )

      yield* TestClock.adjust('100 seconds')

      expect(yield* Fiber.join(running)).toEqual({ status: 'completed', workUnitId: 'work-1' })
      expect(events).toEqual(['renewed', 'renewed', 'started'])
    })
  )

  it.effect('leaves a command other than the deploy running while Kitman cannot be reached', () =>
    Effect.gen(function* () {
      // SAFETY: the deploy fixture with another command's name.
      const smoke = { ...deployLeasedUntil('2026-01-01T00:01:00.000Z'), command: { run: 'smoke' } } as WorkUnit

      const { control, calls } = offering(smoke, (_workUnitId, _lease, leaseDurationSeconds) => {
        expect(leaseDurationSeconds).toBeUndefined()

        return Effect.never
      })

      const running = yield* Effect.forkChild(
        runReplica(control, { execute: () => Effect.as(Effect.sleep('5 minutes'), { status: 'completed' as const }) })
      )

      yield* TestClock.adjust('5 minutes')
      yield* Fiber.join(running)

      expect(calls).toEqual(['complete'])
    })
  )

  it.effect('does not retry an unauthorized claim', () =>
    Effect.gen(function* () {
      let claims = 0

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => {
          claims++

          return Effect.fail(new ControlFault({ message: 'revoked', status: 401 }))
        },
        heartbeatWork: () => Effect.void,
        complete: () => Effect.void,
        releaseUnstarted: () => Effect.void,
        release: () => Effect.void
      }

      const exit = yield* Effect.exit(runReplica(control, { execute: () => Effect.die('must not execute') }))

      expect(claims).toBe(1)
      expect(Exit.isFailure(exit)).toBe(true)
    })
  )

  it.live('completes once with a stable identity when the completion acknowledgement is lost', () =>
    Effect.gen(function* () {
      const keys: string[] = []
      let executions = 0

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => Effect.void,
        complete: completion => {
          keys.push(completion.idempotencyKey)

          return keys.length === 1 ? Effect.fail(new ControlFault({ message: 'connection reset' })) : Effect.void
        },
        releaseUnstarted: () => Effect.void,
        release: () => Effect.die('must not release completed work')
      }

      yield* runReplica(control, {
        execute: () =>
          Effect.sync(() => {
            executions++

            return { status: 'completed' as const }
          })
      })

      expect(executions).toBe(1)
      expect(keys).toEqual(['work-1:fence-1', 'work-1:fence-1'])
    })
  )
})

describe('runReplica settlement', () => {
  it.effect('stops executing and reports nothing once the control plane has settled the Work Unit', () =>
    Effect.gen(function* () {
      let interrupted = false
      const calls: string[] = []

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => Effect.sync(() => (calls.push('work'), { settled: true })),
        complete: () => Effect.sync(() => void calls.push('complete')),
        releaseUnstarted: () => Effect.void,
        release: () => Effect.sync(() => void calls.push('release'))
      }

      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkScoped(
            runReplica(control, {
              execute: () => Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => void (interrupted = true))))
            })
          )

          yield* TestClock.testClockWith(clock => clock.adjust(30_000))

          return yield* Fiber.join(fiber)
        })
      ).pipe(Effect.provide(TestClock.layer()))

      expect(result).toEqual({ status: 'completed', workUnitId: 'work-1' })
      expect(interrupted).toBe(true)
      expect(calls).toEqual(['work'])
    })
  )

  it.effect('reports nothing when the executor saw the Work Unit settled', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => Effect.void,
        complete: () => Effect.sync(() => void calls.push('complete')),
        releaseUnstarted: () => Effect.void,
        release: () => Effect.sync(() => void calls.push('release')),
        finished: () => Effect.sync(() => void calls.push('finished'))
      }

      expect(yield* runReplica(control, { execute: () => Effect.succeed({ status: 'settled' as const }) })).toEqual({
        status: 'completed',
        workUnitId: 'work-1'
      })
      expect(calls).toEqual(['finished'])
    })
  )

  const spent = { input: 900, output: 40, cached: 12_000 }

  const spendingExecutor = () => {
    const spending = new Map<string, HarnessSpend>()

    return {
      execute: () =>
        Effect.never.pipe(
          Effect.onInterrupt(() => Effect.sync(() => void spending.set('work-1', { tokens: spent, ranModel: 'glm-5' })))
        ),
      spent: (workUnitId: string) =>
        Effect.sync(() => {
          const tokens = spending.get(workUnitId)
          spending.delete(workUnitId)

          return tokens
        })
    }
  }

  it.effect(
    'gives back what the Harness spent, and its model, with the lease of a Work Unit the control plane settled',
    () =>
      Effect.gen(function* () {
        const releases: unknown[] = []

        const control: RunnerReplicaControl = {
          heartbeatReplica: () => Effect.void,
          claim: () => Effect.succeed({ workUnit: work }),
          heartbeatWork: () => Effect.succeed({ settled: true }),
          complete: () => Effect.die('a settled Work Unit is not completed'),
          releaseUnstarted: () => Effect.void,
          release: (_id, _lease, crashed, tokens, ranModel) =>
            Effect.sync(() => void releases.push({ crashed, tokens, ranModel }))
        }

        const result = yield* Effect.scoped(
          Effect.gen(function* () {
            const fiber = yield* Effect.forkScoped(runReplica(control, spendingExecutor()))
            yield* TestClock.testClockWith(clock => clock.adjust(30_000))

            return yield* Fiber.join(fiber)
          })
        ).pipe(Effect.provide(TestClock.layer()))

        expect(result).toEqual({ status: 'completed', workUnitId: 'work-1' })
        expect(releases).toEqual([{ crashed: undefined, tokens: spent, ranModel: 'glm-5' }])
      })
  )

  it.effect(
    'gives back what the Harness spent, and the model it ran, when the executor saw the Work Unit settled',
    () =>
      Effect.gen(function* () {
        const releases: unknown[] = []

        const control: RunnerReplicaControl = {
          heartbeatReplica: () => Effect.void,
          claim: () => Effect.succeed({ workUnit: work }),
          heartbeatWork: () => Effect.void,
          complete: () => Effect.die('a settled Work Unit is not completed'),
          releaseUnstarted: () => Effect.void,
          release: (_id, _lease, _crashed, tokens, ranModel) =>
            Effect.sync(() => void releases.push([tokens, ranModel]))
        }

        yield* runReplica(control, {
          execute: () => Effect.succeed({ status: 'settled' as const, tokens: spent, ranModel: 'glm-5' })
        })
        expect(releases).toEqual([[spent, 'glm-5']])
      })
  )

  it.effect('gives back what the Harness spent, and its model, with the lease of a Runner that is shutting down', () =>
    Effect.gen(function* () {
      const releases: unknown[] = []

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => Effect.void,
        complete: () => Effect.die('an interrupted Work Unit is released, not completed'),
        releaseUnstarted: () => Effect.void,
        release: (_id, _lease, crashed, tokens, ranModel) =>
          Effect.sync(() => void releases.push({ crashed, tokens, ranModel }))
      }

      const run = yield* Effect.forkChild(runReplica(control, spendingExecutor()))
      yield* Effect.yieldNow
      yield* Fiber.interrupt(run)

      expect(releases).toEqual([{ crashed: undefined, tokens: spent, ranModel: 'glm-5' }])
    })
  )

  it.effect('reports what the Harness spent, and its model, with a pushed cancellation', () =>
    Effect.gen(function* () {
      const outcomes: unknown[] = []
      const signals = yield* makeReplicaSignals

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => Effect.void,
        complete: completion => Effect.sync(() => void outcomes.push(completion.outcome)),
        releaseUnstarted: () => Effect.void,
        release: () => Effect.die('a canceled Work Unit is completed, not released')
      }

      const run = yield* Effect.forkChild(runReplica(control, spendingExecutor(), signals))
      yield* Effect.yieldNow
      yield* signals.push(Canceled.make({ workUnitId: 'work-1' }))
      yield* Fiber.join(run)

      expect(outcomes).toEqual([
        { status: 'canceled', failureSummary: 'Cancellation requested', tokens: spent, ranModel: 'glm-5' }
      ])
    })
  )

  it.effect(
    'gives back what the Harness spent, and its model, with the lease of a Runner stopped before its completion arrived',
    () =>
      Effect.gen(function* () {
        const releases: unknown[] = []
        const completing = yield* Deferred.make<void>()

        const control: RunnerReplicaControl = {
          heartbeatReplica: () => Effect.void,
          claim: () => Effect.succeed({ workUnit: work }),
          heartbeatWork: () => Effect.void,
          complete: () => Effect.andThen(Deferred.succeed(completing, undefined), Effect.never),
          releaseUnstarted: () => Effect.void,
          release: (_id, _lease, crashed, tokens, ranModel) =>
            Effect.sync(() => void releases.push({ crashed, tokens, ranModel }))
        }

        const run = yield* Effect.forkChild(
          runReplica(control, {
            execute: () =>
              Effect.succeed({ status: 'failed' as const, failureSummary: 'boom', tokens: spent, ranModel: 'glm-5' })
          })
        )

        yield* Deferred.await(completing)
        yield* Fiber.interrupt(run)

        expect(releases).toEqual([{ crashed: undefined, tokens: spent, ranModel: 'glm-5' }])
      })
  )

  it.effect('reports nothing with the lease of a Runner stopped before the completion of a failed start arrived', () =>
    Effect.gen(function* () {
      const releases: unknown[] = []
      const completing = yield* Deferred.make<void>()

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => Effect.void,
        complete: () => Effect.andThen(Deferred.succeed(completing, undefined), Effect.never),
        releaseUnstarted: () => Effect.void,
        release: (_id, _lease, crashed, tokens, ranModel) =>
          Effect.sync(() => void releases.push({ crashed, tokens, ranModel }))
      }

      const run = yield* Effect.forkChild(
        runReplica(control, {
          execute: () =>
            Effect.succeed({
              status: 'failed' as const,
              failureSummary: 'no such binary',
              harnessHold: { reason: 'failed_to_start' as const },
              tokens: 'none' as const
            })
        })
      )

      yield* Deferred.await(completing)
      yield* Fiber.interrupt(run)

      expect(releases).toEqual([{ crashed: undefined, tokens: undefined, ranModel: undefined }])
    })
  )
})

describe('controlFailureKind', () => {
  it('classifies control-plane failures', () => {
    expect(
      [
        new ControlFault({ message: 'network' }),
        new ControlFault({ message: 'busy', status: 429 }),
        new ControlFault({ message: 'down', status: 503 }),
        new ControlFault({ message: 'revoked', status: 401 }),
        new ControlFault({ message: 'denied', status: 403 }),
        staleLease(),
        new ControlFault({ message: 'conflict', status: 409 }),
        new ControlFault({ message: 'invalid', status: 400 })
      ].map(controlFailureKind)
    ).toEqual([
      'transient',
      'transient',
      'transient',
      'unauthorized',
      'unauthorized',
      'stale_lease',
      'stale_lease',
      'rejected'
    ])
  })
})

/** A permit a claim takes, failing the test when none is free. */
/** Slots of the io pool alone. */
const ioSlots = (io: number): Record<ResourcePool, number> => ({ io, compute: 0 })

/** Slots of the compute pool alone. */
const computeSlots = (compute: number): Record<ResourcePool, number> => ({ io: 0, compute })

const takePermit = (permits: ComputePermits) =>
  Effect.filterOrElse(
    permits.take,
    (permit): permit is ComputePermit => permit !== undefined,
    () => Effect.die('no permit was free')
  )

describe('superviseReplica', () => {
  const idleControl = (claims: string[]) => (slot: string) =>
    ({
      heartbeatReplica: () => Effect.void,
      claim: () => Effect.sync(() => (claims.push(slot), {})),
      heartbeatWork: () => Effect.void,
      complete: () => Effect.void,
      releaseUnstarted: () => Effect.void,
      release: () => Effect.void
    }) satisfies RunnerReplicaControl

  it.effect('backs off within bounds while idle', () =>
    Effect.gen(function* () {
      const claims: string[] = []

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            superviseReplica({
              slots: ['slot-1'],
              control: idleControl(claims),
              executor: { execute: () => Effect.die('idle') }
            })
          )
          yield* Effect.yieldNow
          yield* TestClock.testClockWith(clock => clock.adjust(60_000))
          const firstMinute = claims.length
          yield* TestClock.testClockWith(clock => clock.adjust(600_000))

          // 1s, 2s, 4s, 8s, 16s, 30s backoff: at most a claim every 30s once settled.
          expect(firstMinute).toBeLessThanOrEqual(7)
          expect(claims.length - firstMinute).toBeLessThanOrEqual(21)
          expect(claims.length - firstMinute).toBeGreaterThanOrEqual(19)
        })
      ).pipe(Effect.provide(TestClock.layer()))
    })
  )

  it.effect('looks for work on one slot while there is none, whatever its concurrency', () =>
    Effect.gen(function* () {
      const claims: string[] = []

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            superviseReplica({
              concurrency: Effect.succeed(ioSlots(4_294_967_296)),
              control: idleControl(claims),
              executor: { execute: () => Effect.die('idle') }
            })
          )
          yield* Effect.yieldNow
          yield* TestClock.testClockWith(clock => clock.adjust(600_000))

          expect(new Set(claims)).toEqual(new Set(['io-1']))
        })
      ).pipe(Effect.provide(TestClock.layer()))
    })
  )

  it.effect('takes queued work on the slots a raised concurrency allows, with no new signal and no upper limit', () =>
    Effect.gen(function* () {
      const signals = yield* makeReplicaSignals
      let concurrency = 1
      // Kitman refuses a claim past the capacity the replica last sent, which follows its concurrency a heartbeat later.
      let capacity = 1
      let running = 0
      let claimed = 0

      const control = (slot: string): RunnerReplicaControl => ({
        ...idleControl([])(slot),
        heartbeatReplica: () => Effect.sync(() => (capacity = concurrency)),
        claim: () =>
          Effect.sync(() => {
            if (running >= capacity) return {}
            claimed += 1

            // SAFETY: a partial WorkUnit fixture, as above.
            return { workUnit: { ...work, id: `work-${claimed}`, kind: 'agent_step' } as WorkUnit }
          })
      })

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            superviseReplica({
              concurrency: Effect.sync(() => ioSlots(concurrency)),
              control,
              executor: {
                execute: () =>
                  Effect.sync(() => {
                    running += 1
                  }).pipe(Effect.andThen(Effect.never))
              },
              signals
            })
          )
          yield* signals.push(WorkAvailable.make({}))
          yield* TestClock.testClockWith(clock => clock.adjust(2_000))

          expect(running).toBe(1)

          concurrency = 40
          yield* TestClock.testClockWith(clock => clock.adjust(2_000))

          expect(running).toBe(1)

          // The next replica heartbeat, 10 seconds after the first, sends the new capacity.
          yield* TestClock.testClockWith(clock => clock.adjust(8_000))

          expect(running).toBe(40)
        })
      ).pipe(Effect.provide(TestClock.layer()))
    })
  )

  it.effect('stops the slots past a lowered concurrency once their work is done, and looks for work on one', () =>
    Effect.gen(function* () {
      const claims: string[] = []
      let concurrency = 3
      let queued = 3
      const finishing: Deferred.Deferred<void>[] = []

      const control = (slot: string): RunnerReplicaControl => ({
        ...idleControl([])(slot),
        claim: () =>
          Effect.sync(() => {
            claims.push(slot)

            if (queued === 0) return {}
            queued -= 1

            // SAFETY: a partial WorkUnit fixture, as above.
            return { workUnit: { ...work, id: `work-${queued}`, kind: 'agent_step' } as WorkUnit }
          })
      })

      const execute = () =>
        Effect.gen(function* () {
          const finished = yield* Deferred.make<void>()
          finishing.push(finished)
          yield* Deferred.await(finished)

          return { status: 'settled' as const }
        })

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            superviseReplica({ concurrency: Effect.sync(() => ioSlots(concurrency)), control, executor: { execute } })
          )
          yield* TestClock.testClockWith(clock => clock.adjust(2_000))

          expect(finishing).toHaveLength(3)

          concurrency = 1

          for (const finished of finishing) yield* Deferred.succeed(finished, undefined)

          yield* TestClock.testClockWith(clock => clock.adjust(60_000))
          claims.length = 0
          yield* TestClock.testClockWith(clock => clock.adjust(600_000))

          expect(new Set(claims)).toEqual(new Set(['io-1']))
        })
      ).pipe(Effect.provide(TestClock.layer()))
    })
  )

  it.effect('starts no work above a lowered concurrency while its other slots are still busy', () =>
    Effect.gen(function* () {
      const claims: string[] = []
      let concurrency = 3
      const finishing = new Map<string, Deferred.Deferred<void>>()
      let claimed = 0

      const control = (slot: string): RunnerReplicaControl => ({
        ...idleControl([])(slot),
        claim: () =>
          Effect.gen(function* () {
            claims.push(slot)
            claimed += 1
            finishing.set(slot, yield* Deferred.make<void>())

            // SAFETY: a partial WorkUnit fixture, as above.
            return {
              workUnit: {
                ...work,
                id: `work-${claimed}`,
                kind: 'agent_step',
                lease: { ...work.lease, capacitySlot: slot }
              } as WorkUnit
            }
          })
      })

      const execute = (unit: WorkUnit) =>
        Effect.gen(function* () {
          const finished = finishing.get(unit.lease?.capacitySlot ?? '')

          if (finished !== undefined) yield* Deferred.await(finished)

          return { status: 'settled' as const }
        })

      const finish = (slot: string) => {
        const finished = finishing.get(slot)

        return finished === undefined ? Effect.void : Deferred.succeed(finished, undefined)
      }

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            superviseReplica({ concurrency: Effect.sync(() => ioSlots(concurrency)), control, executor: { execute } })
          )
          yield* TestClock.testClockWith(clock => clock.adjust(2_000))

          expect(new Set(claims)).toEqual(new Set(['io-1', 'io-2', 'io-3']))

          concurrency = 1
          claims.length = 0
          yield* finish('io-1')
          yield* TestClock.testClockWith(clock => clock.adjust(120_000))

          expect(claims).toEqual([])

          yield* finish('io-2')
          yield* finish('io-3')
          yield* TestClock.testClockWith(clock => clock.adjust(2_000))

          expect(claims).toEqual(['io-1'])
        })
      ).pipe(Effect.provide(TestClock.layer()))
    })
  )

  it.effect(
    'once a lowered concurrency is full, a retried claim takes back only a lease granted to its lost reply',
    () =>
      Effect.gen(function* () {
        const replay = (grantsBeforeFailing: boolean) =>
          Effect.gen(function* () {
            let concurrency = 3
            let running = 0
            let peak = 0
            let failed = false
            const granted = new Map<string, WorkUnit>()
            const asked: ClaimOptions[] = []
            const released: string[] = []
            const finishing: Deferred.Deferred<void>[] = []

            const control = (slot: string): RunnerReplicaControl => ({
              ...idleControl([])(slot),
              claim: (idempotencyKey, options) =>
                Effect.suspend(() => {
                  asked.push(options)
                  const known = granted.get(idempotencyKey)

                  if (known !== undefined) return Effect.succeed({ workUnit: known })

                  if (options.heldOnly === true) return Effect.succeed({})

                  // SAFETY: a partial WorkUnit fixture, as above.
                  const unit = { ...work, id: `work-${granted.size + 1}`, kind: 'agent_step' } as WorkUnit

                  // The fourth claim fails, and the concurrency drops before its retry.
                  if (granted.size === 3 && !failed) {
                    failed = true
                    concurrency = 1

                    if (grantsBeforeFailing) granted.set(idempotencyKey, unit)

                    return Effect.fail(Object.assign(new Error('unavailable'), { status: 503 }))
                  }

                  granted.set(idempotencyKey, unit)

                  return Effect.succeed({ workUnit: unit })
                }),
              release: workUnitId => Effect.sync(() => void released.push(workUnitId))
            })

            const execute = () =>
              Effect.gen(function* () {
                const finished = yield* Deferred.make<void>()
                finishing.push(finished)
                running += 1
                peak = Math.max(peak, running)
                yield* Deferred.await(finished)
                running -= 1

                return { status: 'settled' as const }
              })

            return yield* Effect.scoped(
              Effect.gen(function* () {
                yield* Effect.forkScoped(
                  superviseReplica({
                    concurrency: Effect.sync(() => ioSlots(concurrency)),
                    control,
                    executor: { execute }
                  })
                )
                yield* TestClock.testClockWith(clock => clock.adjust(2_000))

                expect(running).toBe(3)

                const [first] = finishing

                if (first !== undefined) yield* Deferred.succeed(first, undefined)
                yield* TestClock.testClockWith(clock => clock.adjust(5_000))

                expect(asked.at(-1)?.heldOnly).toBe(true)
                expect(released).toEqual([])

                return { running, peak, granted: granted.size }
              })
            ).pipe(Effect.provide(TestClock.layer()))
          })

        expect(yield* replay(true)).toEqual({ running: 3, peak: 3, granted: 4 })
        expect(yield* replay(false)).toEqual({ running: 2, peak: 3, granted: 3 })
      })
  )

  it.effect('two slots retrying at once after the concurrency drops start no more work than it allows', () =>
    Effect.gen(function* () {
      let concurrency = 2
      let running = 0
      let peakAfterDrop = 0
      let failures = 0
      const tried = new Set<string>()
      const finishing: Deferred.Deferred<void>[] = []

      const control = (slot: string): RunnerReplicaControl => ({
        ...idleControl([])(slot),
        claim: (idempotencyKey, options) =>
          Effect.gen(function* () {
            if (options.heldOnly === true) return {}

            // SAFETY: a partial WorkUnit fixture, as above.
            const unit = { ...work, id: `work-${idempotencyKey}`, kind: 'agent_step' } as WorkUnit

            if (finishing.length < 2) return { workUnit: unit }

            // Replacement claims, and their retries, answer slower than the retry backoff's jitter.
            yield* Effect.sleep(200)

            if (tried.has(idempotencyKey)) return { workUnit: unit }

            // Both replacement claims are in flight together, fail without a lease, and the concurrency drops.
            tried.add(idempotencyKey)
            failures += 1

            if (failures === 2) concurrency = 1

            return yield* Effect.fail(Object.assign(new Error('unavailable'), { status: 503 }))
          })
      })

      const execute = () =>
        Effect.gen(function* () {
          const finished = yield* Deferred.make<void>()
          finishing.push(finished)
          running += 1

          if (concurrency === 1) peakAfterDrop = Math.max(peakAfterDrop, running)
          yield* Deferred.await(finished)
          running -= 1

          return { status: 'settled' as const }
        })

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            superviseReplica({ concurrency: Effect.sync(() => ioSlots(concurrency)), control, executor: { execute } })
          )
          yield* TestClock.testClockWith(clock => clock.adjust(2_000))

          expect(running).toBe(2)

          yield* Effect.forEach(finishing.slice(0, 2), finished => Deferred.succeed(finished, undefined))
          yield* TestClock.testClockWith(clock => clock.adjust(10_000))

          expect(failures).toBe(2)
          expect(running).toBe(1)
          expect(peakAfterDrop).toBe(1)
        })
      ).pipe(Effect.provide(TestClock.layer()))
    })
  )

  it.effect(
    "takes back a lease granted to a woken slot's lost reply, though another slot's recovery found nothing",
    () =>
      Effect.gen(function* () {
        let concurrency = 3
        const signals = yield* makeReplicaSignals
        const deferB = yield* Deferred.make<void>()
        const calls = new Map<string, number>()
        const granted = new Map<string, WorkUnit>()
        const started: string[] = []

        // SAFETY: partial WorkUnit fixtures, as above.
        const unit = (id: string) => ({ ...work, id, kind: 'agent_step' }) as WorkUnit
        const unavailable = () => Object.assign(new Error('unavailable'), { status: 503 })

        const control = (slot: string): RunnerReplicaControl => ({
          ...idleControl([])(slot),
          claim: (idempotencyKey, options) =>
            Effect.gen(function* () {
              const known = granted.get(idempotencyKey)

              if (known !== undefined) return { workUnit: known }

              if (options.heldOnly === true) return {}
              const call = (calls.get(slot) ?? 0) + 1
              calls.set(slot, call)

              if (slot === 'io-1') return { workUnit: unit('work-a') }

              if (slot === 'io-2' && call === 1) return { workUnit: unit('work-b') }

              // Slot 3's woken claim fails late, then slot 2's is granted but its reply is lost, and the concurrency drops.
              if (slot === 'io-3' && call === 2) return yield* Effect.fail(unavailable()).pipe(Effect.delay(1_010))

              if (slot === 'io-2' && call === 2) {
                yield* Effect.sleep(50)
                granted.set(idempotencyKey, unit('work-c'))
                concurrency = 1

                return yield* Effect.fail(unavailable())
              }

              return {}
            }),
          release: () => signals.push(WorkAvailable.make({}))
        })

        const execute = (work: WorkUnit) =>
          Effect.suspend(() => {
            started.push(work.id)

            return work.id === 'work-b'
              ? Effect.as(Deferred.await(deferB), { status: 'deferred' as const })
              : Effect.never
          })

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.forkScoped(
              superviseReplica({
                concurrency: Effect.sync(() => ioSlots(concurrency)),
                control,
                executor: { execute },
                signals
              })
            )
            yield* TestClock.testClockWith(clock => clock.adjust(2_000))

            expect(started.toSorted()).toEqual(['work-a', 'work-b'])

            yield* Deferred.succeed(deferB, undefined)
            yield* TestClock.testClockWith(clock => clock.adjust(5_000))

            expect(started.toSorted()).toEqual(['work-a', 'work-b', 'work-c'])
          })
        ).pipe(Effect.provide(TestClock.layer()))
      })
  )

  it.effect('a claim the control plane never answers does not keep its free slots from claiming queued work', () =>
    Effect.gen(function* () {
      const started: string[] = []
      let claims = 0

      const control = (slot: string): RunnerReplicaControl => ({
        ...idleControl([])(slot),
        claim: () =>
          Effect.suspend(() => {
            claims += 1

            // The spare started once two Steps run asks, and no reply comes.
            if (claims === 3) return Effect.never

            // SAFETY: a partial WorkUnit fixture, as above.
            return Effect.succeed({ workUnit: { ...work, id: `work-${claims}`, kind: 'agent_step' } as WorkUnit })
          })
      })

      const execute = (unit: WorkUnit) =>
        Effect.andThen(
          Effect.sync(() => started.push(unit.id)),
          Effect.never
        )

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            superviseReplica({ concurrency: Effect.succeed(ioSlots(4)), control, executor: { execute } })
          )
          yield* TestClock.testClockWith(clock => clock.adjust(2_000))

          expect(started.toSorted()).toEqual(['work-1', 'work-2'])

          yield* TestClock.testClockWith(clock => clock.adjust(58_000))

          expect(started.toSorted()).toEqual(['work-1', 'work-2', 'work-4', 'work-5'])
        })
      ).pipe(Effect.provide(TestClock.layer()))
    })
  )

  /** A replica whose `answer` decides each claim, counted from 1, and what it was sent, started and gave back. */
  const claimingReplica = (
    answer: (claim: number, options: ClaimOptions) => Effect.Effect<WorkUnitClaimResult, Error>
  ) => {
    const keys: string[] = []
    const started: string[] = []
    const released: string[] = []
    const unstarted: string[] = []
    const renewed: string[] = []
    const finished: string[] = []

    const control = (slot: string): RunnerReplicaControl => ({
      ...idleControl([])(slot),
      claim: (idempotencyKey, options) =>
        Effect.suspend(() => {
          keys.push(idempotencyKey)

          return answer(keys.length, options)
        }),
      heartbeatWork: workUnitId => Effect.sync(() => void renewed.push(workUnitId)),
      release: workUnitId => Effect.sync(() => void released.push(workUnitId)),
      releaseUnstarted: workUnitId => Effect.sync(() => void unstarted.push(workUnitId)),
      finished: (workUnitId, leaseId) => Effect.sync(() => void finished.push(`${workUnitId} ${leaseId}`))
    })

    const execute = (unit: WorkUnit) =>
      Effect.andThen(
        Effect.sync(() => started.push(unit.id)),
        Effect.never
      )

    return { keys, started, released, unstarted, renewed, finished, control, executor: { execute } }
  }

  const leased = (id: string, kind: WorkUnit['kind'] = 'agent_step'): WorkUnitClaimResult => ({
    // SAFETY: a partial WorkUnit fixture, as above.
    workUnit: { ...work, id, kind, lease: { ...work.lease, leaseId: `lease-${id}` } } as WorkUnit
  })

  const after = (millis: number) => TestClock.testClockWith(clock => clock.adjust(millis))

  it.effect('claims for its only free slot within an idle recheck, though two requests go unanswered', () =>
    Effect.gen(function* () {
      const replica = claimingReplica(claim => (claim <= 2 ? Effect.never : Effect.succeed(leased('work-a'))))

      yield* Effect.gen(function* () {
        yield* Effect.forkScoped(superviseReplica({ concurrency: Effect.succeed(ioSlots(1)), ...replica }))
        yield* after(59_000)

        expect(replica.started).toEqual(['work-a'])
        expect(new Set(replica.keys).size).toBe(1)
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    })
  )

  it.effect('claims compute work within an idle recheck, though an unanswered claim holds the only permit', () =>
    Effect.gen(function* () {
      const replica = claimingReplica((claim, options) => {
        if (claim === 1) return Effect.never

        return Effect.succeed(options.pool === 'compute' ? leased('check', 'verification') : {})
      })

      yield* Effect.gen(function* () {
        yield* Effect.forkScoped(
          superviseReplica({
            concurrency: Effect.succeed({ io: 4, compute: 4 }),
            permits: computePermits(Effect.succeed(1)),
            ...replica
          })
        )
        yield* after(59_000)

        expect(replica.started).toEqual(['check'])
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    })
  )

  it.effect('claims for every woken slot, though the first of their claims is unanswered', () =>
    Effect.gen(function* () {
      const signals = yield* makeReplicaSignals
      const replica = claimingReplica(claim => (claim === 1 ? Effect.never : Effect.succeed(leased(`work-${claim}`))))

      yield* Effect.gen(function* () {
        yield* Effect.forkScoped(superviseReplica({ slots: ['slot-1', 'slot-2'], signals, ...replica }))
        yield* after(59_000)

        expect(replica.started).toEqual(['work-2', 'work-3'])
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    })
  )

  it.effect('takes the answer of a claim that is always slow, and runs its work once', () =>
    Effect.gen(function* () {
      const replica = claimingReplica(() => Effect.as(Effect.sleep('4 minutes'), leased('work-a')))

      yield* Effect.gen(function* () {
        yield* Effect.forkScoped(superviseReplica({ concurrency: Effect.succeed(ioSlots(1)), ...replica }))
        yield* after(241_000)

        expect(replica.started).toEqual(['work-a'])

        yield* after(300_000)

        expect(replica.started).toEqual(['work-a'])
        expect(replica.released).toEqual([])
        expect(replica.finished).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    })
  )

  it.effect('gives back other work granted to a request whose answer came too late, as never started', () =>
    Effect.gen(function* () {
      const replica = claimingReplica(claim =>
        claim === 1 ? Effect.as(Effect.sleep(30_000), leased('late')) : Effect.succeed(leased('taken'))
      )

      yield* Effect.gen(function* () {
        yield* Effect.forkScoped(superviseReplica({ concurrency: Effect.succeed(ioSlots(1)), ...replica }))
        yield* after(31_000)

        expect(replica.started).toEqual(['taken'])
        expect(replica.unstarted).toEqual(['late'])
        expect(replica.released).toEqual([])
        expect(replica.finished).toEqual(['late lease-late'])
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    })
  )

  it.effect('renews at once a lease that may have been granted as its claim was first asked', () =>
    Effect.gen(function* () {
      const replica = claimingReplica(claim => (claim <= 2 ? Effect.never : Effect.succeed(leased('work-a'))))

      yield* Effect.gen(function* () {
        yield* Effect.forkScoped(superviseReplica({ concurrency: Effect.succeed(ioSlots(1)), ...replica }))
        yield* after(41_000)

        expect(replica.started).toEqual(['work-a'])
        expect(replica.renewed).toEqual(['work-a'])

        yield* after(28_000)

        expect(replica.renewed).toEqual(['work-a'])

        yield* after(2_000)

        expect(replica.renewed).toEqual(['work-a', 'work-a'])
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    })
  )

  it.effect('takes back only what it was granted when it asks again after the concurrency dropped', () =>
    Effect.gen(function* () {
      let concurrency = 2
      const asked: (boolean | undefined)[] = []

      const replica = claimingReplica((claim, options) => {
        if (claim === 1) return Effect.succeed(leased('work-a'))
        asked.push(options.heldOnly)

        return claim === 2 ? Effect.never : Effect.succeed({})
      })

      yield* Effect.gen(function* () {
        yield* Effect.forkScoped(superviseReplica({ concurrency: Effect.sync(() => ioSlots(concurrency)), ...replica }))
        yield* after(5_000)
        concurrency = 1
        yield* after(20_000)

        expect(asked).toEqual([undefined, true])
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    })
  )

  it.effect('reports stalled claims when some of a backlog is granted and every later claim is unanswered', () =>
    Effect.gen(function* () {
      const signals = yield* makeReplicaSignals
      const claims = claimWatch(signals.generation)

      const replica = claimingReplica((claim, options) =>
        claims.watch(options, claim <= 2 ? Effect.succeed(leased(`work-${claim}`)) : Effect.never)
      )

      yield* signals.push(WorkAvailable.make({}))

      yield* Effect.gen(function* () {
        yield* Effect.forkScoped(superviseReplica({ concurrency: Effect.succeed(ioSlots(4)), signals, ...replica }))
        yield* after(170_000)

        expect(yield* claims.problems).toEqual([])

        yield* after(30_000)

        expect((yield* claims.problems).map(problem => problem.code)).toEqual(['claims_stalled'])
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    })
  )

  it.effect('releases the leases of all its busy slots at once when it stops', () =>
    Effect.gen(function* () {
      let released = 0
      let claimed = 0

      const control = (slot: string): RunnerReplicaControl => ({
        ...idleControl([])(slot),
        claim: () =>
          Effect.sync(() => {
            if (claimed >= 3) return {}
            claimed += 1

            // SAFETY: a partial WorkUnit fixture, as above.
            return { workUnit: { ...work, id: `work-${claimed}`, kind: 'agent_step' } as WorkUnit }
          }),
        release: () => Effect.sleep('4 seconds').pipe(Effect.andThen(Effect.sync(() => (released += 1))))
      })

      yield* Effect.gen(function* () {
        const supervised = yield* Effect.forkChild(
          superviseReplica({
            concurrency: Effect.succeed(ioSlots(3)),
            control,
            executor: { execute: () => Effect.never }
          })
        )

        yield* TestClock.testClockWith(clock => clock.adjust(2_000))

        expect(claimed).toBe(3)

        yield* Effect.forkChild(Fiber.interrupt(supervised))
        yield* TestClock.testClockWith(clock => clock.adjust(4_000))

        expect(released).toBe(3)
      }).pipe(Effect.provide(TestClock.layer()))
    })
  )

  it.effect('runs each pool up to its own concurrency, neither taking the slots of the other', () =>
    Effect.gen(function* () {
      const running = new Map<string, ResourcePool>()
      const finishing = new Map<string, Deferred.Deferred<void>>()
      let claimed = 0

      const control = (slot: string): RunnerReplicaControl => ({
        ...idleControl([])(slot),
        // More of each pool is queued than it has slots for.
        claim: (_idempotencyKey, options) =>
          Effect.sync(() => {
            const kind = options.pool === 'io' ? 'agent_step' : 'verification'

            // SAFETY: a partial WorkUnit fixture, as above, of the pool that claims.
            return { workUnit: { ...work, id: `${options.pool}-${++claimed}`, kind } as WorkUnit }
          })
      })

      const execute = (unit: WorkUnit) =>
        Effect.gen(function* () {
          running.set(unit.id, unit.kind === 'verification' ? 'compute' : 'io')
          const finished = yield* Deferred.make<void>()
          finishing.set(unit.id, finished)
          yield* Deferred.await(finished)

          return { status: 'completed' as const }
        }).pipe(Effect.ensuring(Effect.sync(() => running.delete(unit.id))))

      const runningIn = (pool: ResourcePool) => [...running].flatMap(([id, of]) => (of === pool ? [id] : []))

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            superviseReplica({
              concurrency: Effect.succeed({ io: 5, compute: 2 }),
              permits: computePermits(Effect.succeed(2)),
              control,
              executor: { execute }
            })
          )
          yield* TestClock.testClockWith(clock => clock.adjust(1_000))

          expect(runningIn('io')).toHaveLength(5)
          expect(runningIn('compute')).toHaveLength(2)

          const [ended = ''] = runningIn('compute')
          const finished = finishing.get(ended)

          if (finished !== undefined) yield* Deferred.succeed(finished, undefined)
          yield* TestClock.testClockWith(clock => clock.adjust(1_000))

          expect(runningIn('compute')).toHaveLength(2)
          expect(runningIn('compute')).not.toContain(ended)
          expect(runningIn('io')).toHaveLength(5)
        })
      ).pipe(Effect.provide(TestClock.layer()))
    })
  )

  it.effect('counts the compute work of an older process against its cap, and runs none beside exclusive work', () =>
    Effect.gen(function* () {
      let older = { compute: 1, exclusive: 0 }
      const permits = computePermits(Effect.succeed(2), { older: () => older })

      const own = yield* takePermit(permits)
      expect(yield* permits.take).toBeUndefined()
      expect(yield* permits.held).toBe(1)
      yield* own.give

      older = { compute: 1, exclusive: 1 }
      expect(yield* permits.take).toBeUndefined()

      older = { compute: 1, exclusive: 0 }
      let alone = false
      yield* Effect.forkChild(permits.exclusive(Effect.sync(() => (alone = true))))
      yield* Effect.yieldNow
      expect(alone).toBe(false)

      older = { compute: 0, exclusive: 0 }
      yield* permits.notify
      yield* Effect.yieldNow
      yield* Effect.yieldNow
      expect(alone).toBe(true)
    })
  )

  it.effect('borrows every permit once it hands over, also for what already waits for one', () =>
    Effect.gen(function* () {
      const permits = computePermits(Effect.succeed(1))
      const own = yield* takePermit(permits)
      const ran: string[] = []
      const waiting = yield* Effect.forkChild(permits.withPermit(Effect.sync(() => ran.push('waiting'))))
      yield* Effect.yieldNow
      expect(ran).toEqual([])

      let lent = 0
      yield* permits.borrowFrom(work =>
        Effect.andThen(
          Effect.sync(() => (lent += 1)),
          work
        )
      )
      yield* Fiber.join(waiting)
      yield* own.give
      yield* permits.withPermit(Effect.sync(() => ran.push('later')))

      expect(ran).toEqual(['waiting', 'later'])
      expect(lent).toBe(2)
      expect(yield* permits.take).toBeUndefined()
      expect(yield* permits.held).toBe(0)
    })
  )

  it.effect('claims compute work as soon as other compute work gives its permit back, with no new signal', () =>
    Effect.gen(function* () {
      const permits = computePermits(Effect.succeed(1))
      const signals = yield* makeReplicaSignals
      const claims: string[] = []
      // A `kitman verify` an agent runs holds the only permit.
      const local = yield* takePermit(permits)

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            superviseReplica({
              slots: ['compute-1'],
              pool: 'compute',
              permits,
              signals,
              control: idleControl(claims),
              executor: { execute: () => Effect.never }
            })
          )
          yield* TestClock.testClockWith(clock => clock.adjust(5_000))

          expect(claims).toEqual([])

          yield* local.give
          yield* TestClock.testClockWith(clock => clock.adjust(1))

          expect(claims).toEqual(['compute-1'])
        })
      ).pipe(Effect.provide(TestClock.layer()))
    })
  )

  it.effect(
    'claims a queued exclusive Release check at the next permit given back, before the checks of agents that already wait',
    () =>
      Effect.gen(function* () {
        const permits = computePermits(Effect.succeed(4))
        const signals = yield* makeReplicaSignals
        const checking: string[] = []
        const claimed: string[] = []
        const started: string[] = []
        const firstEnds = yield* Deferred.make<void>()
        const othersEnd = yield* Deferred.make<void>()

        // SAFETY: a partial Verification fixture, as above.
        const releaseCheck = {
          ...work,
          id: 'gate/retry',
          kind: 'verification',
          resourceClass: 'exclusive'
        } as VerificationWorkUnit

        const queued: VerificationWorkUnit[] = []

        const agentChecks = makeLocalVerificationQueue({
          permits,
          scope: yield* Scope.Scope,
          execute: ({ input }) =>
            Effect.gen(function* () {
              checking.push(input.checkout)
              yield* Deferred.await(input.checkout === 'step-1' ? firstEnds : othersEnd)

              return { results: [], skipped: [] }
            })
        })

        yield* Effect.forkScoped(
          superviseReplica({
            concurrency: Effect.succeed(computeSlots(4)),
            permits,
            signals,
            control: slot => ({
              ...idleControl([])(slot),
              claim: (_idempotencyKey, options) =>
                Effect.sync(() => {
                  const workUnit = options.pool === 'compute' && options.heldOnly !== true ? queued.shift() : undefined

                  if (workUnit === undefined) return {}
                  claimed.push(workUnit.id)

                  return { workUnit }
                })
            }),
            executor: {
              execute: unit =>
                unit.kind === 'verification'
                  ? runClaimedVerification(
                      permits,
                      unit
                    )(
                      Effect.andThen(
                        Effect.sync(() => started.push(unit.id)),
                        Effect.never
                      )
                    )
                  : Effect.die('only the Release check was queued')
            }
          })
        )
        yield* TestClock.adjust('5 seconds')

        const holding = ['step-1', 'step-2', 'step-3', 'step-4']

        for (const attemptId of [...holding, 'step-5', 'step-6']) {
          yield* agentChecks.submit({ checkout: attemptId, attemptId }, attemptId)
          yield* TestClock.adjust(0)
        }

        expect(checking).toEqual(holding)

        queued.push(releaseCheck)
        yield* signals.push(WorkAvailable.make({}))
        yield* TestClock.adjust('1 second')

        yield* Deferred.succeed(firstEnds, undefined)
        yield* TestClock.adjust('1 second')
        expect({ claimed, checking }).toEqual({ claimed: ['gate/retry'], checking: holding })

        yield* Deferred.succeed(othersEnd, undefined)
        yield* TestClock.adjust('1 second')
        expect({ started, checking }).toEqual({ started: ['gate/retry'], checking: holding })
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  )

  it.effect(
    'promotes a compute slot already waiting behind agent checks when WorkAvailable arrives for queued work',
    () =>
      Effect.gen(function* () {
        const permits = computePermits(Effect.succeed(1))
        const signals = yield* makeReplicaSignals
        const checking: string[] = []
        const claimed: string[] = []
        const ends = new Map<string, Deferred.Deferred<void>>()
        const queued: VerificationWorkUnit[] = []

        const agentChecks = makeLocalVerificationQueue({
          permits,
          scope: yield* Scope.Scope,
          execute: ({ input }) =>
            Effect.gen(function* () {
              const end = yield* Deferred.make<void>()
              ends.set(input.checkout, end)
              checking.push(input.checkout)
              yield* Deferred.await(end)

              return { results: [], skipped: [] }
            })
        })

        // Fill the sole permit and queue an agent check before the slot starts waiting without a signal.
        yield* agentChecks.submit({ checkout: 'step-1', attemptId: 'step-1' }, 'step-1')
        yield* TestClock.adjust(0)
        yield* agentChecks.submit({ checkout: 'step-2', attemptId: 'step-2' }, 'step-2')
        yield* TestClock.adjust(0)

        yield* Effect.forkScoped(
          superviseReplica({
            slots: ['compute-1'],
            pool: 'compute',
            permits,
            signals,
            control: slot => ({
              ...idleControl([])(slot),
              claim: (_idempotencyKey, options) =>
                Effect.sync(() => {
                  const workUnit = options.pool === 'compute' && options.heldOnly !== true ? queued.shift() : undefined

                  if (workUnit === undefined) return {}
                  claimed.push(workUnit.id)

                  return { workUnit }
                })
            }),
            executor: { execute: () => Effect.never }
          })
        )
        yield* TestClock.adjust(0)

        // WorkAvailable arrives while the slot is already queued behind step-2.
        // SAFETY: a partial Verification fixture, as above.
        queued.push({
          ...work,
          id: 'gate/promoted',
          kind: 'verification',
          resourceClass: 'compute'
        } as VerificationWorkUnit)
        yield* signals.push(WorkAvailable.make({}))
        yield* TestClock.adjust(0)

        const firstEnd = ends.get('step-1')

        if (firstEnd === undefined) return yield* Effect.die('step-1 never started')
        yield* Deferred.succeed(firstEnd, undefined)
        yield* TestClock.adjust(0)

        expect({ claimed, checking }).toEqual({ claimed: ['gate/promoted'], checking: ['step-1'] })
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  )

  it.effect('claims signalled compute work ahead of waiting agent checks after a prior check completes', () =>
    Effect.gen(function* () {
      const permits = computePermits(Effect.succeed(1))
      const signals = yield* makeReplicaSignals
      const checking: string[] = []
      const claimed: string[] = []
      const firstCheckEnds = yield* Deferred.make<void>()
      const step1Ends = yield* Deferred.make<void>()

      const queued: VerificationWorkUnit[] = [
        // SAFETY: a partial Verification fixture, as above.
        { ...work, id: 'build/first', kind: 'verification', resourceClass: 'compute' } as VerificationWorkUnit
      ]

      const agentChecks = makeLocalVerificationQueue({
        permits,
        scope: yield* Scope.Scope,
        execute: ({ input }) =>
          Effect.gen(function* () {
            checking.push(input.checkout)
            yield* Deferred.await(input.checkout === 'step-1' ? step1Ends : Deferred.makeUnsafe<void>())

            return { results: [], skipped: [] }
          })
      })

      yield* Effect.forkScoped(
        superviseReplica({
          slots: ['compute-1'],
          pool: 'compute',
          permits,
          signals,
          control: slot => ({
            ...idleControl([])(slot),
            claim: (_idempotencyKey, options) =>
              Effect.sync(() => {
                const workUnit = options.pool === 'compute' && options.heldOnly !== true ? queued.shift() : undefined

                if (workUnit === undefined) return {}
                claimed.push(workUnit.id)

                return { workUnit }
              })
          }),
          executor: {
            execute: unit =>
              unit.id === 'build/first'
                ? Effect.as(Deferred.await(firstCheckEnds), { status: 'completed' as const })
                : Effect.never
          }
        })
      )
      yield* TestClock.adjust(0)
      expect(claimed).toEqual(['build/first'])

      yield* agentChecks.submit({ checkout: 'step-1', attemptId: 'step-1' }, 'step-1')
      yield* agentChecks.submit({ checkout: 'step-2', attemptId: 'step-2' }, 'step-2')
      yield* TestClock.adjust(0)

      // A Release check arrives while build/first holds the only permit and both agent checks wait.
      // SAFETY: a partial Verification fixture, as above.
      queued.push({ ...work, id: 'gate/next', kind: 'verification', resourceClass: 'compute' } as VerificationWorkUnit)
      yield* signals.push(WorkAvailable.make({}))
      yield* TestClock.adjust(0)

      // step-1 takes the permit released by build/first; the slot waits ahead of step-2 and claims gate/next when step-1 ends.
      yield* Deferred.succeed(firstCheckEnds, undefined)
      yield* TestClock.adjust(0)
      expect(checking).toEqual(['step-1'])

      yield* Deferred.succeed(step1Ends, undefined)
      yield* TestClock.adjust(0)
      expect({ claimed, checking }).toEqual({ claimed: ['build/first', 'gate/next'], checking: ['step-1'] })
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  )

  it.effect(
    'lets agent checks use every compute permit when no compute work waits, including after an empty WorkAvailable',
    () =>
      Effect.gen(function* () {
        const permits = computePermits(Effect.succeed(4))
        const signals = yield* makeReplicaSignals
        const checking: string[] = []
        const ends = new Map<string, Deferred.Deferred<void>>()
        let claims = 0

        const agentChecks = makeLocalVerificationQueue({
          permits,
          scope: yield* Scope.Scope,
          execute: ({ input }) =>
            Effect.gen(function* () {
              const end = yield* Deferred.make<void>()
              ends.set(input.checkout, end)
              checking.push(input.checkout)
              yield* Deferred.await(end)

              return { results: [], skipped: [] }
            })
        })

        yield* Effect.forkScoped(
          superviseReplica({
            concurrency: Effect.succeed(computeSlots(4)),
            permits,
            signals,
            control: slot => ({
              ...idleControl([])(slot),
              claim: () =>
                Effect.sync(() => {
                  claims += 1

                  return {}
                })
            }),
            executor: { execute: () => Effect.die('no compute work was queued') }
          })
        )
        yield* TestClock.adjust('5 seconds')

        for (const attemptId of ['step-1', 'step-2', 'step-3', 'step-4', 'step-5']) {
          yield* agentChecks.submit({ checkout: attemptId, attemptId }, attemptId)
          yield* TestClock.adjust(0)
        }

        expect(checking).toEqual(['step-1', 'step-2', 'step-3', 'step-4'])
        expect(yield* permits.held).toBe(4)

        // A WorkAvailable for non-compute work checks once on the freed permit and hands it straight back to step-5.
        const claimsBefore = claims
        yield* signals.push(WorkAvailable.make({}))
        yield* TestClock.adjust('1 second')

        const firstEnd = ends.get('step-1')

        if (firstEnd === undefined) return yield* Effect.die('step-1 never started')
        yield* Deferred.succeed(firstEnd, undefined)
        yield* TestClock.adjust('1 second')

        expect(claims).toBe(claimsBefore + 1)
        expect(checking).toEqual(['step-1', 'step-2', 'step-3', 'step-4', 'step-5'])
        expect(yield* permits.held).toBe(4)
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  )

  describe('gives each freed compute permit to whoever has waited longest', () => {
    /**
     * One permit, which `first` holds. `order` says who got it since: a check an agent runs by its name, the replica's
     * slot by the Work Unit it claimed, or `nothing` for a claim that found none.
     */
    const onePermit = Effect.gen(function* () {
      const permits = computePermits(Effect.succeed(1))
      const signals = yield* makeReplicaSignals
      const order: string[] = []
      const queued: string[] = []
      const ends = new Map<string, Deferred.Deferred<void>>()

      const running = (name: string) =>
        Effect.gen(function* () {
          const end = yield* Deferred.make<void>()
          ends.set(name, end)
          order.push(name)
          yield* Deferred.await(end)
        })

      const settled = TestClock.adjust(0)

      const end = (name: string) =>
        Effect.andThen(
          Effect.suspend(() => Deferred.succeed(ends.get(name) ?? Deferred.makeUnsafe<void>(), undefined)),
          settled
        )

      const check = (name: string) => Effect.tap(Effect.forkScoped(permits.withPermit(running(name))), () => settled)

      const slot = Effect.tap(
        Effect.forkScoped(
          superviseReplica({
            slots: ['compute-1'],
            pool: 'compute',
            permits,
            signals,
            control: capacitySlot => ({
              ...idleControl([])(capacitySlot),
              claim: () =>
                Effect.sync(() => {
                  const id = queued.shift()

                  if (id === undefined) order.push('nothing')

                  // SAFETY: a partial WorkUnit fixture, as above.
                  return id === undefined ? {} : { workUnit: { ...work, id } as WorkUnit }
                })
            }),
            executor: { execute: ({ id }) => Effect.as(running(id), { status: 'completed' as const }) }
          })
        ),
        () => settled
      )

      yield* check('first')
      order.length = 0

      return { permits, order, queued, check, slot, end, settled }
    })

    it.effect('a slot in its turn, however many checks of agents arrive after it and however long it waits', () =>
      Effect.gen(function* () {
        const { order, queued, check, slot, end } = yield* onePermit
        queued.push('build')
        yield* check('before')
        yield* slot
        yield* check('after')
        yield* TestClock.adjust('10 minutes')
        yield* check('later')

        yield* end('first')
        expect(order).toEqual(['before'])

        yield* end('before')
        expect(order).toEqual(['before', 'build'])

        yield* end('build')
        expect(order).toEqual(['before', 'build', 'after'])
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    )

    it.effect('a check of an agent in its turn, however much work a slot could go on with', () =>
      Effect.gen(function* () {
        const { order, queued, check, slot, end } = yield* onePermit
        queued.push('build-1', 'build-2', 'build-3')
        yield* slot
        yield* check('agent-1')
        yield* check('agent-2')

        for (const name of ['first', 'build-1', 'agent-1', 'agent-2', 'build-2']) yield* end(name)

        expect(order).toEqual(['build-1', 'agent-1', 'agent-2', 'build-2', 'build-3'])
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    )

    it.effect('at once to the next when a slot finds nothing to claim in its turn', () =>
      Effect.gen(function* () {
        const { order, check, slot, end } = yield* onePermit
        yield* slot
        yield* check('agent')
        yield* end('first')

        expect(order).toEqual(['nothing', 'agent'])
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    )

    it.effect('or to the next when a check is interrupted just as its turn comes', () =>
      Effect.gen(function* () {
        const { permits, order, check, end } = yield* onePermit
        yield* end('first')
        const own = yield* takePermit(permits)
        const interrupted = yield* check('interrupted')
        yield* check('next')

        yield* own.give
        yield* Fiber.interrupt(interrupted)
        yield* TestClock.adjust(0)
        expect(order.at(-1)).toBe('next')

        yield* end('next')
        expect(yield* permits.held).toBe(0)
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    )

    it.effect('or to the next when a slot is stopped just as its turn comes', () =>
      Effect.gen(function* () {
        const { permits, order, queued, check, slot, end } = yield* onePermit
        yield* end('first')
        const own = yield* takePermit(permits)
        queued.push('build')
        const stopped = yield* slot
        yield* check('next')

        yield* own.give
        yield* Fiber.interrupt(stopped)
        yield* TestClock.adjust(0)
        expect(order.at(-1)).toBe('next')

        yield* end('next')
        expect(yield* permits.held).toBe(0)
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    )

    it.effect('and none to who stopped waiting, or to who asks beside those who wait', () =>
      Effect.gen(function* () {
        const { permits, order, check, end } = yield* onePermit
        const gone = yield* check('gone')
        yield* check('next')
        yield* Fiber.interrupt(gone)
        yield* Effect.andThen(end('first'), end('next'))

        expect(order).toEqual(['next'])
        expect(yield* permits.held).toBe(0)

        const own = yield* takePermit(permits)
        yield* check('waiting')
        yield* own.give
        expect(yield* permits.take).toBeUndefined()
        yield* TestClock.adjust(0)
        expect(order).toEqual(['next', 'waiting'])
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    )

    it.effect('or to the next when a slot past the concurrency gets its turn', () =>
      Effect.gen(function* () {
        const { permits, order, check, end } = yield* onePermit
        let compute = 1
        yield* Effect.forkScoped(
          superviseReplica({
            concurrency: Effect.sync(() => computeSlots(compute)),
            permits,
            signals: yield* makeReplicaSignals,
            control: idleControl(order),
            executor: { execute: () => Effect.never }
          })
        )
        yield* TestClock.adjust(0)
        yield* check('next')

        compute = 0
        yield* end('first')
        expect(order).toEqual(['next'])

        yield* end('next')
        expect(yield* permits.held).toBe(0)
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    )

    it.effect('and counts a slot out once that is to stop just as its turn comes', () =>
      Effect.gen(function* () {
        let [cap, compute] = [0, 2]
        const permits = computePermits(Effect.sync(() => cap))
        const claims: string[] = []
        yield* Effect.forkScoped(
          superviseReplica({
            concurrency: Effect.sync(() => computeSlots(compute)),
            permits,
            signals: yield* makeReplicaSignals,
            control: idleControl(claims),
            executor: { execute: () => Effect.never }
          })
        )
        yield* TestClock.adjust(0)

        // Nobody tells of the room, so the slot finds it as it looks whether it should stop.
        ;[cap, compute] = [1, 0]
        yield* TestClock.adjust('1 minute')
        expect(claims).toEqual([])

        // One idle slot looks for work, as before.
        compute = 2
        yield* TestClock.adjust('10 seconds')
        expect(claims).toEqual(['compute-1'])
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    )

    it.effect('and none to a slot of a process that borrows its permits from now on', () =>
      Effect.gen(function* () {
        const { permits, order, queued, check, slot, end } = yield* onePermit
        queued.push('build')
        yield* slot
        yield* check('agent')

        yield* permits.borrowFrom(lent => lent)
        yield* TestClock.adjust(0)
        expect(order).toEqual(['agent'])

        yield* Effect.andThen(end('first'), end('agent'))
        yield* TestClock.adjust('10 minutes')
        expect(order).toEqual(['agent'])
        expect(yield* permits.held).toBe(0)
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    )

    it.effect('to a slot again, without a new signal, when exclusive work held it back in its turn', () =>
      Effect.gen(function* () {
        const permits = computePermits(Effect.succeed(1))
        const claims: string[] = []
        let isolating = false
        const local = yield* takePermit(permits)
        yield* Effect.forkScoped(
          superviseReplica({
            slots: ['compute-1'],
            pool: 'compute',
            // As if exclusive work came and went between the slot's turn and its claim.
            permits: {
              ...permits,
              isolating: Effect.sync(() => {
                const now = isolating
                isolating = false

                return now
              })
            },
            signals: yield* makeReplicaSignals,
            control: idleControl(claims),
            executor: { execute: () => Effect.never }
          })
        )
        yield* TestClock.adjust(0)

        isolating = true
        yield* Effect.andThen(local.give, TestClock.adjust(0))
        expect(claims).toEqual(['compute-1'])
        expect(yield* permits.held).toBe(0)
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    )

    it.effect('even when there is room that nobody told of, before who asks for it', () =>
      Effect.gen(function* () {
        let cap = 0
        const permits = computePermits(Effect.sync(() => cap))
        let ran = false
        yield* Effect.forkScoped(
          permits.withPermit(
            Effect.andThen(
              Effect.sync(() => (ran = true)),
              Effect.never
            )
          )
        )
        yield* TestClock.adjust(0)

        cap = 1
        expect(yield* permits.take).toBeUndefined()
        expect(ran).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    )

    it.effect('as many as there is room for once host pressure eases or an older process ends its work', () =>
      Effect.gen(function* () {
        let paused = true
        let older = { compute: 2, exclusive: 0 }
        const permits = computePermits(Effect.succeed(3), { paused: Effect.sync(() => paused), older: () => older })
        const started: string[] = []

        for (const name of ['a', 'b', 'c', 'd'])
          yield* Effect.forkScoped(
            permits.withPermit(
              Effect.andThen(
                Effect.sync(() => started.push(name)),
                Effect.never
              )
            )
          ).pipe(Effect.andThen(TestClock.adjust(0)))

        expect(started).toEqual([])

        paused = false
        yield* Effect.andThen(permits.notify, TestClock.adjust(0))
        expect(started).toEqual(['a'])

        older = { compute: 0, exclusive: 0 }
        yield* Effect.andThen(permits.notify, TestClock.adjust(0))
        expect(started).toEqual(['a', 'b', 'c'])
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    )
  })

  it.effect(
    'runs exclusive work alone in the compute pool: it waits for what is running, and none starts or is claimed beside it',
    () =>
      Effect.gen(function* () {
        const permits = computePermits(Effect.succeed(3))
        const started: string[] = []
        const ends = { shared: yield* Deferred.make<void>(), exclusive: yield* Deferred.make<void>() }

        const verification = (name: string, end: Deferred.Deferred<void>) =>
          Effect.andThen(
            Effect.sync(() => started.push(name)),
            Deferred.await(end)
          )

        const shared = yield* takePermit(permits)
        yield* Effect.forkChild(permits.shared(verification('shared', ends.shared)))
        yield* Effect.yieldNow
        const exclusive = yield* takePermit(permits)
        yield* Effect.forkChild(permits.exclusive(verification('exclusive', ends.exclusive)))
        yield* Effect.yieldNow

        // It waits for the running one, and meanwhile this process takes no other compute work.
        expect(started).toEqual(['shared'])
        expect(yield* permits.full).toBe(true)
        expect(yield* permits.take).toBeUndefined()

        const later = yield* Effect.forkChild(permits.shared(verification('later', ends.shared)))
        yield* Deferred.succeed(ends.shared, undefined)
        yield* shared.give
        yield* Effect.yieldNow

        expect(started).toEqual(['shared', 'exclusive'])

        yield* Deferred.succeed(ends.exclusive, undefined)
        yield* exclusive.give
        yield* Fiber.join(later)

        expect(started).toEqual(['shared', 'exclusive', 'later'])
        expect(yield* permits.full).toBe(false)
      })
  )

  it.effect('interrupts compute work waiting behind exclusive work, and exclusive work waiting for others', () =>
    Effect.gen(function* () {
      const permits = computePermits(Effect.succeed(3))
      const started: string[] = []
      const end = yield* Deferred.make<void>()

      const running = (name: string) =>
        Effect.andThen(
          Effect.sync(() => started.push(name)),
          Deferred.await(end)
        )

      const agentStep = yield* Effect.forkChild(permits.shared(running('compute agent step')))
      yield* Effect.yieldNow
      const exclusive = yield* Effect.forkChild(permits.exclusive(running('exclusive')))
      yield* Effect.yieldNow
      const waiting = yield* Effect.forkChild(permits.shared(running('waiting')))
      yield* Effect.yieldNow

      // Neither waits out the compute agent Step: a revoked lease or a stopping Runner ends them at once.
      yield* Fiber.interrupt(waiting)
      yield* Fiber.interrupt(exclusive)

      expect(started).toEqual(['compute agent step'])
      expect(yield* permits.isolating).toBe(false)
      expect(yield* permits.full).toBe(false)

      // Nothing they held is left behind: later exclusive work starts once that Step ends.
      const later = yield* Effect.forkChild(permits.exclusive(Effect.sync(() => started.push('later'))))
      yield* Deferred.succeed(end, undefined)
      yield* Fiber.join(agentStep)
      yield* Fiber.join(later)

      expect(started).toEqual(['compute agent step', 'later'])
    })
  )

  it.effect('under host pressure starts less compute work at once, and held work starts when the throttle lifts', () =>
    Effect.gen(function* () {
      let throttle = 1
      const permits = computePermits(Effect.succeed(2), { throttle: Effect.sync(() => throttle) })
      const started: string[] = []

      expect(yield* permits.take).toBeDefined()
      expect(yield* permits.take).toBeUndefined()
      expect(yield* permits.full).toBe(true)

      const held = yield* Effect.forkChild(permits.withPermit(Effect.sync(() => started.push('held'))))
      yield* TestClock.adjust('1 hour')
      expect(started).toEqual([])

      throttle = 2
      yield* permits.notify
      yield* Fiber.join(held)
      expect(started).toEqual(['held'])
    }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect('memory pressure holds all compute work back with no bound, until it eases', () =>
    Effect.gen(function* () {
      let paused = true

      const permits = computePermits(Effect.succeed(2), {
        paused: Effect.sync(() => paused)
      })

      const started: string[] = []
      const held = yield* Effect.forkChild(permits.withPermit(Effect.sync(() => started.push('held'))))

      yield* TestClock.adjust('1 hour')
      expect(started).toEqual([])
      expect(yield* permits.take).toBeUndefined()

      paused = false
      yield* permits.notify
      yield* Fiber.join(held)
      expect(started).toEqual(['held'])
    }).pipe(Effect.provide(TestClock.layer()))
  )

  it.effect('claims no compute work while exclusive work waits or runs, and io work all the while', () =>
    Effect.gen(function* () {
      const permits = computePermits(Effect.succeed(3))
      const asked: ClaimOptions[] = []
      const end = yield* Deferred.make<void>()

      const control = (slot: string): RunnerReplicaControl => ({
        ...idleControl([])(slot),
        claim: (_idempotencyKey, options) => Effect.sync(() => (asked.push(options), {}))
      })

      yield* Effect.scoped(
        Effect.gen(function* () {
          const exclusive = yield* Effect.forkScoped(permits.exclusive(Deferred.await(end)))
          yield* Effect.yieldNow
          yield* Effect.forkScoped(
            superviseReplica({
              concurrency: Effect.succeed({ io: 1, compute: 1 }),
              permits,
              control,
              executor: { execute: () => Effect.never }
            })
          )
          yield* TestClock.testClockWith(clock => clock.adjust(30_000))

          expect(new Set(asked.map(options => options.pool))).toEqual(new Set(['io']))

          yield* Deferred.succeed(end, undefined)
          yield* Fiber.join(exclusive)
          yield* TestClock.testClockWith(clock => clock.adjust(60_000))

          expect(new Set(asked.map(options => options.pool))).toEqual(new Set(['io', 'compute']))
        })
      ).pipe(Effect.provide(TestClock.layer()))
    })
  )

  it.effect(
    'frees the compute slots of checks that ended while the API connection dropped, and starts a queued check',
    () =>
      Effect.gen(function* () {
        const claimed: string[] = []
        const checks = makeChecksUnderWay({ idleLimit: '5 minutes' })
        const processes = new Set<string>()
        const checksEnd = yield* Deferred.make<void>()
        const signals = yield* makeReplicaSignals
        // The renewal of each check's lease sent while the connection is down fails once, then goes through on a retry.
        let failedRenewals = 0

        // SAFETY: partial WorkUnit fixtures, as above.
        const queued = ['check-1', 'check-2', 'check-3', 'check-4'].map(
          id => ({ ...work, id, kind: 'verification' }) as WorkUnit
        )

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.forkScoped(
              superviseReplica({
                concurrency: Effect.succeed({ io: 6, compute: 3 }),
                permits: computePermits(Effect.succeed(3)),
                control: slot => ({
                  ...idleControl([])(slot),
                  claim: (_idempotencyKey, options) =>
                    Effect.sync(() => {
                      const workUnit = options.pool === 'compute' ? queued.shift() : undefined

                      if (workUnit !== undefined) claimed.push(workUnit.id)

                      return workUnit === undefined ? {} : { workUnit }
                    }),
                  heartbeatWork: () =>
                    failedRenewals > 0
                      ? Effect.fail(new ControlFault({ message: 'socket closed' })).pipe(
                          Effect.ensuring(Effect.sync(() => (failedRenewals -= 1)))
                        )
                      : Effect.void
                }),
                executor: {
                  // Each check ends; what its Work Unit sent after it went out on the dropped socket and is never answered.
                  execute: unit =>
                    checks.watching(unit.id)(
                      Effect.andThen(
                        checks.running(
                          Effect.acquireUseRelease(
                            Effect.sync(() => processes.add(unit.id)),
                            () => Deferred.await(checksEnd),
                            () => Effect.sync(() => processes.delete(unit.id))
                          )
                        ),
                        Effect.never
                      )
                    ),
                  checksRunning: unit =>
                    checksRunningOf(checks, workUnitId => Effect.succeed(processes.has(workUnitId)))(unit.id)
                },
                signals
              })
            )
            yield* TestClock.testClockWith(clock => clock.adjust(1_000))

            expect(claimed).toEqual(['check-1', 'check-2', 'check-3'])

            // The connection drops while the checks run, and the Runner reconnects at the next renewals.
            failedRenewals = 3
            yield* TestClock.testClockWith(clock => clock.adjust(30_000))
            yield* signals.reconnected
            yield* TestClock.testClockWith(clock => clock.adjust(10_000))
            // The checks end later; what each Work Unit sends then is never answered.
            yield* Deferred.succeed(checksEnd, undefined)
            yield* TestClock.testClockWith(clock => clock.adjust(240_000))
            yield* signals.push(WorkAvailable.make({}))
            yield* TestClock.testClockWith(clock => clock.adjust(5_000))

            expect(processes.size).toBe(0)
            expect(claimed).not.toContain('check-4')

            // Past the idle limit and the grace, with no restart.
            yield* TestClock.testClockWith(clock => clock.adjust(120_000))
            yield* signals.push(WorkAvailable.make({}))
            yield* TestClock.testClockWith(clock => clock.adjust(5_000))

            expect(claimed).toContain('check-4')
          })
        ).pipe(Effect.provide(TestClock.layer()))
      })
  )

  /** One verification slot over `queued`, whose Work Units never return and run checks while `checking` says so. */
  const hangingChecksReplica = (input: {
    readonly queued: string[]
    readonly claimed: string[]
    readonly released: string[]
    readonly checking: () => boolean
    readonly failRenewal: () => boolean
    readonly signals: ReplicaSignals
  }) =>
    superviseReplica({
      slots: ['slot-1'],
      control: slot => ({
        ...idleControl([])(slot),
        claim: () =>
          Effect.sync(() => {
            const id = input.queued.shift()

            if (id === undefined) return {}
            input.claimed.push(id)

            // SAFETY: partial WorkUnit fixtures, as above.
            return { workUnit: { ...work, id, kind: 'verification' } as WorkUnit }
          }),
        heartbeatWork: () =>
          input.failRenewal() ? Effect.fail(new ControlFault({ message: 'socket closed' })) : Effect.void,
        release: workUnitId => Effect.sync(() => input.released.push(workUnitId))
      }),
      // Read when called, so the replica must ask again at each probe.
      executor: { execute: () => Effect.never, checksRunning: () => Effect.succeed(input.checking()) },
      signals: input.signals
    })

  it.effect('keeps the slot of work whose checks still run, or run again soon, after a reconnection', () =>
    Effect.gen(function* () {
      const claimed: string[] = []
      const released: string[] = []
      const signals = yield* makeReplicaSignals
      let checking = true
      let failures = 0

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            hangingChecksReplica({
              queued: ['check-1', 'check-2'],
              claimed,
              released,
              checking: () => checking,
              failRenewal: () => failures-- > 0,
              signals
            })
          )
          yield* TestClock.testClockWith(clock => clock.adjust(1_000))

          // Its checks still run when the renewal goes through again.
          failures = 1
          yield* TestClock.testClockWith(clock => clock.adjust(30_000))
          // Gone between two checks at the next reconnection, then back within the grace.
          checking = false
          yield* signals.reconnected
          yield* TestClock.testClockWith(clock => clock.adjust(10_000))
          checking = true
          yield* TestClock.testClockWith(clock => clock.adjust(300_000))

          expect(released).toEqual([])
          expect(claimed).toEqual(['check-1'])
        })
      ).pipe(Effect.provide(TestClock.layer()))
    })
  )

  it.effect('gives back work whose checks are gone though the Runner never lost the API, and claims the next', () =>
    Effect.gen(function* () {
      const claimed: string[] = []
      const released: string[] = []
      const signals = yield* makeReplicaSignals
      let checking = true

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            hangingChecksReplica({
              queued: ['check-1', 'check-2'],
              claimed,
              released,
              checking: () => checking,
              failRenewal: () => false,
              signals
            })
          )
          yield* TestClock.testClockWith(clock => clock.adjust(120_000))
          expect(released).toEqual([])

          checking = false
          yield* TestClock.testClockWith(clock => clock.adjust(65_000))
          yield* signals.push(WorkAvailable.make({}))
          yield* TestClock.testClockWith(clock => clock.adjust(5_000))

          expect(released).toEqual(['check-1'])
          expect(claimed).toEqual(['check-1', 'check-2'])
        })
      ).pipe(Effect.provide(TestClock.layer()))
    })
  )

  it.effect('gives back work whose checks are gone once the signal socket reconnects, and claims the next', () =>
    Effect.gen(function* () {
      const claimed: string[] = []
      const released: string[] = []
      const signals = yield* makeReplicaSignals

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            hangingChecksReplica({
              queued: ['check-1', 'check-2'],
              claimed,
              released,
              checking: () => false,
              failRenewal: () => false,
              signals
            })
          )
          yield* TestClock.testClockWith(clock => clock.adjust(1_000))
          yield* signals.reconnected
          yield* TestClock.testClockWith(clock => clock.adjust(29_000))

          expect(released).toEqual([])

          yield* TestClock.testClockWith(clock => clock.adjust(2_000))
          yield* signals.push(WorkAvailable.make({}))
          yield* TestClock.testClockWith(clock => clock.adjust(5_000))

          expect(released).toEqual(['check-1'])
          expect(claimed).toEqual(['check-1', 'check-2'])
        })
      ).pipe(Effect.provide(TestClock.layer()))
    })
  )

  /** One slot over `queued`, whose claims go to `claimed` and whose work-a's lease renewal is refused when `refused`. */
  const leaseLosingReplica = (input: {
    readonly claimed: string[]
    readonly refused: boolean
    readonly execute: (unit: WorkUnit) => Effect.Effect<never>
    readonly reap: (unit: WorkUnit) => Effect.Effect<void>
    readonly signals?: ReplicaSignals
  }) => {
    const queued: WorkUnit[] = [
      { ...work, id: 'work-a' },
      { ...work, id: 'work-b' }
    ]

    return superviseReplica({
      concurrency: Effect.succeed(ioSlots(1)),
      control: slot => ({
        ...idleControl([])(slot),
        claim: () =>
          Effect.sync(() => {
            const workUnit = queued.shift()

            if (workUnit !== undefined) input.claimed.push(workUnit.id)

            return workUnit === undefined ? {} : { workUnit }
          }),
        heartbeatWork: workUnitId =>
          input.refused && workUnitId === 'work-a' ? Effect.fail(staleLease()) : Effect.void
      }),
      executor: { execute: input.execute, reap: input.reap },
      ...(input.signals === undefined ? undefined : { signals: input.signals })
    })
  }

  it.effect('ends the work of a refused lease by reaping its processes, frees the slot and claims the queue head', () =>
    Effect.gen(function* () {
      const claimed: string[] = []
      const reaped: string[] = []
      const ended: string[] = []
      // The work's processes ignore its interruption until they are reaped.
      const processesEnded = yield* Deferred.make<void>()

      const claimedInTime = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            leaseLosingReplica({
              claimed,
              refused: true,
              execute: unit =>
                Effect.never.pipe(
                  Effect.onInterrupt(() => (unit.id === 'work-a' ? Deferred.await(processesEnded) : Effect.void)),
                  Effect.ensuring(Effect.sync(() => ended.push(unit.id)))
                ),
              reap: unit =>
                Effect.andThen(
                  Effect.sync(() => reaped.push(unit.id)),
                  unit.id === 'work-a' ? Deferred.succeed(processesEnded, undefined) : Effect.void
                )
            })
          )
          yield* Effect.yieldNow
          // The lease of work-a is refused at its first renewal, half its 60-second lease in.
          yield* TestClock.testClockWith(clock => clock.adjust(30_000))
          // One claim interval: an idle slot claims within a minute even without a signal.
          yield* TestClock.testClockWith(clock => clock.adjust(60_000))

          return [...claimed]
        })
      ).pipe(Effect.provide(TestClock.layer()))

      expect(claimedInTime).toEqual(['work-a', 'work-b'])
      expect(reaped[0]).toBe('work-a')
      expect(ended[0]).toBe('work-a')
    })
  )

  it.effect('frees the slot of work whose lease was refused even when reaping its processes does not end it', () =>
    Effect.gen(function* () {
      const claimed: string[] = []
      const reaped: string[] = []

      const claimedInTime = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            leaseLosingReplica({
              claimed,
              refused: true,
              execute: unit =>
                unit.id === 'work-a' ? Effect.never.pipe(Effect.onInterrupt(() => Effect.never)) : Effect.never,
              reap: unit => Effect.sync(() => void reaped.push(unit.id))
            })
          )
          yield* Effect.yieldNow
          yield* TestClock.testClockWith(clock => clock.adjust(30_000))
          // Two graces of 30 seconds, then one claim interval.
          yield* TestClock.testClockWith(clock => clock.adjust(120_000))

          return [...claimed]
        })
      ).pipe(Effect.provide(TestClock.layer()))

      expect(claimedInTime).toEqual(['work-a', 'work-b'])
      expect(reaped[0]).toBe('work-a')
    })
  )

  it.effect('ends work whose lease was revoked by a push and reaps its processes', () =>
    Effect.gen(function* () {
      const claimed: string[] = []
      const reaped: string[] = []
      const ended: string[] = []
      const signals = yield* makeReplicaSignals

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            leaseLosingReplica({
              claimed,
              refused: false,
              execute: unit => Effect.never.pipe(Effect.ensuring(Effect.sync(() => ended.push(unit.id)))),
              reap: unit => Effect.sync(() => void reaped.push(unit.id)),
              signals
            })
          )
          yield* Effect.yieldNow
          yield* signals.push(LeaseRevoked.make({ workUnitId: 'work-a' }))
          yield* TestClock.testClockWith(clock => clock.adjust(60_000))
        })
      ).pipe(Effect.provide(TestClock.layer()))

      expect(claimed).toEqual(['work-a', 'work-b'])
      expect(ended[0]).toBe('work-a')
      expect(reaped[0]).toBe('work-a')
    })
  )

  it.effect('waits without bound for its work to stop when the Runner stops, then reaps it', () =>
    Effect.gen(function* () {
      const reaped: string[] = []
      const stopping = yield* Deferred.make<void>()

      yield* Effect.gen(function* () {
        const replica = yield* Effect.forkChild(
          leaseLosingReplica({
            claimed: [],
            refused: false,
            execute: () => Effect.never.pipe(Effect.onInterrupt(() => Deferred.await(stopping))),
            reap: unit => Effect.sync(() => void reaped.push(unit.id))
          })
        )

        yield* Effect.yieldNow
        const stopped = yield* Effect.forkChild(Fiber.interrupt(replica))
        yield* TestClock.testClockWith(clock => clock.adjust(600_000))

        expect(stopped.pollUnsafe()).toBeUndefined()
        expect(reaped).toEqual([])

        yield* Deferred.succeed(stopping, undefined)
        yield* Fiber.join(stopped)

        expect(reaped).toEqual(['work-a'])
      }).pipe(Effect.provide(TestClock.layer()))
    })
  )

  it.effect('keeps other slots working when one slot fails', () =>
    Effect.gen(function* () {
      const claims: string[] = []
      const idle = idleControl(claims)

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            superviseReplica({
              slots: ['slot-1', 'slot-2'],
              control: slot =>
                slot === 'slot-1' ? { ...idle(slot), claim: () => Effect.die('slot-1 broke') } : idle(slot),
              executor: { execute: () => Effect.die('idle') }
            })
          )
          yield* Effect.yieldNow
          yield* TestClock.testClockWith(clock => clock.adjust(60_000))

          expect(claims.filter(slot => slot === 'slot-2').length).toBeGreaterThan(1)
        })
      ).pipe(Effect.provide(TestClock.layer()))
    })
  )

  it.effect('stops when the control plane rejects the runner credential', () =>
    Effect.gen(function* () {
      const claims: string[] = []
      const idle = idleControl(claims)

      const exit = yield* Effect.exit(
        superviseReplica({
          slots: ['slot-1'],
          control: slot => ({
            ...idle(slot),
            claim: () => Effect.fail(new ControlFault({ message: 'revoked', status: 401 }))
          }),
          executor: { execute: () => Effect.die('idle') }
        })
      )

      expect(Exit.isFailure(exit)).toBe(true)
    })
  )
})

describe('replica signals', () => {
  const idleControl = (claims: string[]) => (slot: string) =>
    ({
      heartbeatReplica: () => Effect.void,
      claim: () => Effect.sync(() => (claims.push(slot), {})),
      heartbeatWork: () => Effect.void,
      complete: () => Effect.void,
      releaseUnstarted: () => Effect.void,
      release: () => Effect.void
    }) satisfies RunnerReplicaControl

  it.effect('makes one claim per signal while idle, not one per slot', () =>
    Effect.gen(function* () {
      const claims: string[] = []
      const signals = yield* makeReplicaSignals

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            superviseReplica({
              slots: ['slot-1', 'slot-2'],
              control: idleControl(claims),
              executor: { execute: () => Effect.die('idle') },
              signals
            })
          )
          yield* Effect.yieldNow
          yield* TestClock.testClockWith(clock => clock.adjust(50_000))

          expect(claims).toEqual(['slot-1'])

          yield* signals.push(WorkAvailable.make({}))
          yield* Effect.yieldNow

          expect(claims).toEqual(['slot-1', 'slot-1'])
        })
      ).pipe(Effect.provide(TestClock.layer()))
    })
  )

  it.effect('claims again within a minute when no signal comes, so a lost one cannot idle every slot', () =>
    Effect.gen(function* () {
      const claims: string[] = []
      const signals = yield* makeReplicaSignals

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            superviseReplica({
              slots: ['slot-1', 'slot-2'],
              control: idleControl(claims),
              executor: { execute: () => Effect.die('idle') },
              signals
            })
          )
          yield* Effect.yieldNow
          yield* TestClock.testClockWith(clock => clock.adjust(61_000))

          expect(claims.filter(slot => slot === 'slot-1').length).toBeGreaterThanOrEqual(2)
          expect(claims.filter(slot => slot === 'slot-2').length).toBeGreaterThanOrEqual(1)
        })
      ).pipe(Effect.provide(TestClock.layer()))
    })
  )

  it.effect('backs off a Work Unit it defers, though its release signals it again', () =>
    Effect.gen(function* () {
      let claims = 0
      const signals = yield* makeReplicaSignals

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            superviseReplica({
              slots: ['slot-1'],
              control: () => ({
                heartbeatReplica: () => Effect.void,
                claim: () => Effect.sync(() => (claims++, { workUnit: work })),
                heartbeatWork: () => Effect.never,
                complete: () => Effect.die('must not complete deferred work'),
                releaseUnstarted: () => Effect.void,
                release: () => signals.push(WorkAvailable.make({}))
              }),
              executor: { execute: () => Effect.succeed({ status: 'deferred' as const }) },
              signals
            })
          )
          yield* Effect.yieldNow
          yield* TestClock.testClockWith(clock => clock.adjust(60_000))

          // 1s, 2s, 4s, 8s, 16s, 30s: a handful of claims in a minute, not one per tick.
          expect(claims).toBeLessThanOrEqual(7)
        })
      ).pipe(Effect.provide(TestClock.layer()))
    })
  )

  it.effect('lets woken slots claim in turn until one finds nothing', () =>
    Effect.gen(function* () {
      const claims: string[] = []
      const queued: WorkUnit[] = []
      const signals = yield* makeReplicaSignals

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            superviseReplica({
              slots: ['slot-1', 'slot-2', 'slot-3'],
              control: slot => ({
                ...idleControl([])(slot),
                claim: () =>
                  Effect.sync(() => {
                    const workUnit = queued.shift()
                    claims.push(`${slot}:${workUnit?.id ?? 'none'}`)

                    return workUnit === undefined ? {} : { workUnit }
                  })
              }),
              executor: { execute: () => Effect.never },
              signals
            })
          )
          yield* Effect.yieldNow
          queued.push({ ...work, id: 'work-a' }, { ...work, id: 'work-b' })
          yield* signals.push(WorkAvailable.make({}))
          yield* Effect.yieldNow

          expect(claims).toEqual(['slot-1:none', 'slot-1:work-a', 'slot-2:work-b', 'slot-3:none'])
        })
      ).pipe(Effect.provide(TestClock.layer()))
    })
  )

  describe('deploying beside its slots', () => {
    // SAFETY: partial WorkUnit fixtures, as above.
    const unit = (id: string, slot: string) =>
      ({ ...work, id, kind: 'verification', lease: { ...work.lease, capacitySlot: slot } }) as WorkUnit

    const verification = (id: string, slot: string, resourceClass: ResourceClass) =>
      // SAFETY: as above.
      ({ ...unit(id, slot), resourceClass }) as VerificationWorkUnit

    it.effect.each([
      { slots: 1, held: ['compute-1:check'] },
      { slots: 0, held: [] }
    ])('claims one named deploy at a time with $slots slots, all of them taken', ({ slots, held }) =>
      Effect.gen(function* () {
        const claims: string[] = []
        const checks = ['check', 'queued']
        const deploys = ['deploy-a', 'deploy-b']
        const first = yield* Deferred.make<void>()

        const control = (slot: string) =>
          ({
            ...idleControl([])(slot),
            claim: (_idempotencyKey, options) =>
              Effect.sync(() => {
                const queued = options.deployOnly === true ? deploys : options.pool === 'compute' ? checks : []
                const id = queued.shift()

                if (id === undefined) return {}
                claims.push(`${slot}:${id}`)

                return { workUnit: unit(id, slot) }
              }),
            complete: () => Effect.void
          }) satisfies RunnerReplicaControl

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.forkScoped(
              superviseReplica({
                concurrency: Effect.succeed({ io: 0, compute: slots }),
                permits: computePermits(Effect.succeed(1)),
                deploysBesideSlots: true,
                control,
                executor: {
                  execute: claimed =>
                    claimed.id === 'deploy-a'
                      ? Effect.as(Deferred.await(first), { status: 'completed' as const })
                      : Effect.never
                }
              })
            )
            yield* TestClock.testClockWith(clock => clock.adjust(5_000))
            expect(claims.toSorted()).toEqual([...held, 'deploy-1:deploy-a'])

            yield* Deferred.succeed(first, undefined)
            yield* TestClock.testClockWith(clock => clock.adjust(5_000))
            expect(claims.toSorted()).toEqual([...held, 'deploy-1:deploy-a', 'deploy-1:deploy-b'])
          })
        ).pipe(Effect.provide(TestClock.layer()))
      })
    )

    it.effect.each([
      { target: 'names its Runner', asked: 'deployOnly', slot: 'deploy-1', resourceClass: 'compute' },
      { target: 'names its Runner', asked: 'deployOnly', slot: 'deploy-1', resourceClass: 'exclusive' },
      { target: 'names no Runner', asked: 'unnamedDeployOnly', slot: 'unnamed-deploy-1', resourceClass: 'compute' },
      { target: 'names no Runner', asked: 'unnamedDeployOnly', slot: 'unnamed-deploy-1', resourceClass: 'exclusive' }
    ] as const)(
      'starts a deploy of class $resourceClass whose target $target at once while the checks of agents hold every compute permit',
      ({ asked, slot, resourceClass }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const permits = computePermits(Effect.succeed(2))
            const checking: string[] = []

            const verifications = makeLocalVerificationQueue({
              permits,
              scope: yield* Scope.Scope,
              execute: ({ input }) =>
                Effect.andThen(
                  Effect.sync(() => checking.push(input.checkout)),
                  Effect.never
                )
            })

            for (const attemptId of ['step-a', 'step-b'])
              yield* verifications.submit({ checkout: attemptId, attemptId }, attemptId)

            const started: string[] = []
            const queued = ['deploy']
            const signals = yield* makeReplicaSignals

            yield* TestClock.adjust(1_000)
            expect(checking).toEqual(['step-a', 'step-b'])

            yield* Effect.forkScoped(
              superviseReplica({
                concurrency: Effect.succeed(computeSlots(2)),
                permits,
                deploysBesideSlots: true,
                unnamedDeploysBesideSlots: Effect.succeed(2),
                control: capacitySlot => ({
                  ...idleControl([])(capacitySlot),
                  claim: (_idempotencyKey, options) =>
                    Effect.sync(() => {
                      const id = options[asked] === true ? queued.shift() : undefined

                      return id === undefined ? {} : { workUnit: verification(id, capacitySlot, resourceClass) }
                    })
                }),
                executor: {
                  execute: claimed =>
                    claimed.kind === 'verification'
                      ? runClaimedVerification(
                          permits,
                          claimed
                        )(
                          Effect.andThen(
                            Effect.sync(() => started.push(`${claimed.lease.capacitySlot}:${claimed.id}`)),
                            Effect.never
                          )
                        )
                      : Effect.die('only a deploy was queued')
                },
                signals
              })
            )
            yield* TestClock.adjust(0)

            expect(started).toEqual([`${slot}:deploy`])
          })
        ).pipe(Effect.provide(TestClock.layer()))
    )

    it.effect('starts a deploy beside exclusive work, which other compute work waits for', () =>
      Effect.gen(function* () {
        const permits = computePermits(Effect.succeed(2))
        const started: string[] = []

        const start = (id: string, slot: string, resourceClass: ResourceClass) =>
          Effect.forkScoped(
            runClaimedVerification(
              permits,
              verification(id, slot, resourceClass)
            )(
              Effect.andThen(
                Effect.sync(() => started.push(id)),
                Effect.never
              )
            )
          )

        yield* start('benchmark', 'compute-1', 'exclusive')
        yield* Effect.yieldNow
        yield* start('check', 'compute-2', 'compute')
        yield* start('named', 'deploy-1', 'compute')
        yield* start('unnamed', 'unnamed-deploy-1', 'compute')
        yield* Effect.yieldNow

        expect(started).toEqual(['benchmark', 'named', 'unnamed'])
      }).pipe(Effect.scoped)
    )

    it.effect('runs as many unnamed deploys at once as it is told, with no compute slot left', () =>
      Effect.gen(function* () {
        const claims: string[] = []
        const queued = ['deploy-a', 'deploy-b', 'deploy-c']

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.forkScoped(
              superviseReplica({
                concurrency: Effect.succeed(computeSlots(0)),
                unnamedDeploysBesideSlots: Effect.succeed(2),
                control: slot => ({
                  ...idleControl([])(slot),
                  claim: (_idempotencyKey, options) =>
                    Effect.sync(() => {
                      const id = options.unnamedDeployOnly === true ? queued.shift() : undefined

                      if (id === undefined) return {}
                      claims.push(`${slot}:${id}`)

                      return { workUnit: unit(id, slot) }
                    })
                }),
                executor: { execute: () => Effect.never }
              })
            )
            yield* TestClock.testClockWith(clock => clock.adjust(5_000))

            expect(claims).toEqual(['unnamed-deploy-1:deploy-a', 'unnamed-deploy-2:deploy-b'])
          })
        ).pipe(Effect.provide(TestClock.layer()))
      })
    )

    /** A replica whose deploy slot asks `answer`, over a test clock; `beat` answers its replica heartbeats. */
    const deploySlotAsking = (
      answer: () => Effect.Effect<WorkUnitClaimResult, ControlFault>,
      beat: () => void,
      signals: ReplicaSignals
    ) =>
      superviseReplica({
        concurrency: Effect.succeed({ io: 0, compute: 0 }),
        deploysBesideSlots: true,
        control: slot => ({
          ...idleControl([])(slot),
          heartbeatReplica: () => Effect.sync(beat),
          claim: () => Effect.suspend(answer)
        }),
        executor: { execute: () => Effect.never },
        signals
      })

    const notAccepting = () =>
      new ControlFault({ message: 'RunnerReplica cannot claim work: replica_not_accepting', status: 400 })

    it.effect('asks again as soon as the replica heartbeat ends what Kitman refused it for', () =>
      Effect.gen(function* () {
        const signals = yield* makeReplicaSignals
        let draining = true
        let drainsInKitman = true
        let refusals = 0
        let claimed = false

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.forkScoped(
              deploySlotAsking(
                () => {
                  if (drainsInKitman) return Effect.suspend(() => ((refusals += 1), Effect.fail(notAccepting())))
                  claimed = true

                  return Effect.succeed({ workUnit: unit('deploy-a', 'deploy-1') })
                },
                () => (drainsInKitman = draining),
                signals
              )
            )
            // Refused long enough that its backoff alone would have it wait 30 seconds.
            yield* TestClock.testClockWith(clock => clock.adjust(125_000))
            expect(claimed).toBe(false)
            expect(refusals).toBeLessThanOrEqual(20)

            draining = false
            yield* TestClock.testClockWith(clock => clock.adjust(10_000))
            expect(claimed).toBe(true)
          })
        ).pipe(Effect.provide(TestClock.layer()))
      })
    )

    it.effect('waits no longer after a refusal for those it had before Kitman last answered it', () =>
      Effect.gen(function* () {
        const signals = yield* makeReplicaSignals
        let refusing = true
        let asked = 0

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.forkScoped(
              deploySlotAsking(
                () => ((asked += 1), refusing ? Effect.fail(notAccepting()) : Effect.succeed({})),
                () => undefined,
                signals
              )
            )
            yield* TestClock.testClockWith(clock => clock.adjust(125_000))

            refusing = false
            yield* TestClock.testClockWith(clock => clock.adjust(11_000))

            refusing = true
            yield* signals.push(WorkAvailable.make({}))
            yield* Effect.yieldNow
            const refusedAgain = asked
            yield* TestClock.testClockWith(clock => clock.adjust(1_000))
            expect(asked).toBe(refusedAgain + 1)
          })
        ).pipe(Effect.provide(TestClock.layer()))
      })
    )

    it('tells a named deploy by the slot it was claimed for', () => {
      expect(isNamedDeploy(unit('deploy', 'deploy-1'))).toBe(true)
      expect(isNamedDeploy(unit('check', 'compute-1'))).toBe(false)
      expect(isNamedDeploy(unit('deploy', 'unnamed-deploy-1'))).toBe(false)
    })

    it('tells a deploy that takes no slot by the slot it was claimed for', () => {
      expect(isDeployBesideSlots(unit('deploy', 'deploy-1'))).toBe(true)
      expect(isDeployBesideSlots(unit('deploy', 'unnamed-deploy-2'))).toBe(true)
      expect(isDeployBesideSlots(unit('deploy', 'compute-1'))).toBe(false)
      // SAFETY: as above.
      const step = { ...unit('step', 'deploy-1'), kind: 'agent_step' } as WorkUnit

      expect(isDeployBesideSlots(step)).toBe(false)
    })
  })

  describe('resolving revisions beside its slots', () => {
    /** Kitman's claims over `queued`: a slot is never offered a resolve, and the claim beside the slots nothing else. */
    const kitman =
      (queued: WorkUnit[], claims: string[] = [], completed: string[] = []) =>
      (slot: string) =>
        ({
          ...idleControl([])(slot),
          claim: (_idempotencyKey, options) =>
            Effect.sync(() => {
              const index = queued.findIndex(unit => {
                const resolves = unit.kind === 'verification' && unit.resolve !== undefined

                return options.resolveOnly === true
                  ? resolves
                  : !resolves && options.heldOnly !== true && options.pool === 'compute'
              })

              const [workUnit] = index === -1 ? [] : queued.splice(index, 1)

              if (workUnit !== undefined) claims.push(`${slot}:${workUnit.id}`)

              return workUnit === undefined ? {} : { workUnit }
            }),
          complete: ({ workUnitId }) => Effect.sync(() => void completed.push(workUnitId))
        }) satisfies RunnerReplicaControl

    // SAFETY: partial WorkUnit fixtures, as above.
    const check = (id: string) => ({ ...work, id, kind: 'verification' }) as WorkUnit

    // SAFETY: as above.
    const resolve = (id: string) => ({ ...check(id), resolve: { revisions: ['origin/main'] } }) as WorkUnit

    /** Checks never end; a resolve does at once. */
    const execute = (unit: WorkUnit) =>
      unit.kind === 'verification' && unit.resolve !== undefined
        ? Effect.succeed({ status: 'completed' as const })
        : Effect.never

    it.effect('claims and finishes a resolve while checks hold every slot and more are queued', () =>
      Effect.gen(function* () {
        const claims: string[] = []
        const completed: string[] = []
        const queued = [check('check-a'), check('check-b'), check('check-c')]
        const signals = yield* makeReplicaSignals

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.forkScoped(
              superviseReplica({
                concurrency: Effect.succeed(computeSlots(1)),
                permits: computePermits(Effect.succeed(1)),
                resolvesBesideSlots: true,
                control: kitman(queued, claims, completed),
                executor: { execute },
                signals
              })
            )
            yield* TestClock.testClockWith(clock => clock.adjust(1_000))

            expect(claims).toEqual(['compute-1:check-a'])

            queued.push(resolve('pin-a'), resolve('pin-b'))
            yield* signals.push(WorkAvailable.make({}))
            yield* TestClock.testClockWith(clock => clock.adjust(1_000))

            expect(completed.toSorted()).toEqual(['pin-a', 'pin-b'])
            expect(claims).toEqual(['compute-1:check-a', 'resolve-1:pin-a', 'resolve-2:pin-b'])
            expect(queued.map(unit => unit.id)).toEqual(['check-b', 'check-c'])
          })
        ).pipe(Effect.provide(TestClock.layer()))
      })
    )

    it.effect.each([
      { concurrency: 1, atOnce: 4 },
      { concurrency: 6, atOnce: 6 }
    ])(
      'runs $atOnce resolves at once with $concurrency slots, so a slow one holds back no other',
      ({ concurrency, atOnce }) =>
        Effect.gen(function* () {
          const completed: string[] = []
          const slow = Array.from({ length: atOnce - 1 }, (_, index) => resolve(`slow-${index + 1}`))
          const queued = [...slow, resolve('pin-a'), resolve('pin-b')]
          let running = 0
          let peak = 0

          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* Effect.forkScoped(
                superviseReplica({
                  concurrency: Effect.succeed(computeSlots(concurrency)),
                  permits: computePermits(Effect.succeed(1)),
                  resolvesBesideSlots: true,
                  control: kitman(queued, [], completed),
                  executor: {
                    execute: unit =>
                      Effect.acquireUseRelease(
                        Effect.sync(() => {
                          running += 1
                          peak = Math.max(peak, running)
                        }),
                        () =>
                          unit.id.startsWith('slow-')
                            ? Effect.never
                            : Effect.as(Effect.sleep(100), { status: 'completed' as const }),
                        () => Effect.sync(() => void (running -= 1))
                      )
                  }
                })
              )
              yield* TestClock.testClockWith(clock => clock.adjust(10_000))

              expect(completed).toEqual(['pin-a', 'pin-b'])
              expect(peak).toBe(atOnce)
            })
          ).pipe(Effect.provide(TestClock.layer()))
        })
    )

    it.effect('resolves while the CPU gate holds checks back', () =>
      Effect.gen(function* () {
        const completed: string[] = []
        const queued = [check('check-a'), resolve('pin')]

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.forkScoped(
              superviseReplica({
                concurrency: Effect.succeed(computeSlots(4)),
                permits: computePermits(Effect.succeed(2), { throttle: Effect.succeed(0) }),
                resolvesBesideSlots: true,
                control: kitman(queued, [], completed),
                executor: { execute }
              })
            )
            yield* TestClock.testClockWith(clock => clock.adjust(1_000))

            expect(completed).toEqual(['pin'])
            expect(queued.map(unit => unit.id)).toEqual(['check-a'])
          })
        ).pipe(Effect.provide(TestClock.layer()))
      })
    )

    it.effect('leaves the slots their checks, in order, while a resolve runs', () =>
      Effect.gen(function* () {
        const claims: string[] = []
        const queued = [resolve('pin'), check('check-a'), check('check-b'), check('check-c')]

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.forkScoped(
              superviseReplica({
                concurrency: Effect.succeed(computeSlots(2)),
                permits: computePermits(Effect.succeed(2)),
                resolvesBesideSlots: true,
                control: kitman(queued, claims),
                executor: { execute: () => Effect.never }
              })
            )
            yield* TestClock.testClockWith(clock => clock.adjust(1_000))

            expect(claims.filter(claim => !claim.startsWith('resolve-'))).toEqual([
              'compute-1:check-a',
              'compute-2:check-b'
            ])
            expect(claims).toContain('resolve-1:pin')
            expect(queued.map(unit => unit.id)).toEqual(['check-c'])
          })
        ).pipe(Effect.provide(TestClock.layer()))
      })
    )

    it.effect('runs io work beside exclusive work, which does not wait for it', () =>
      Effect.gen(function* () {
        const permits = computePermits(Effect.succeed(1))
        const end = yield* Deferred.make<void>()
        const started: string[] = []

        const running = (name: string) =>
          Effect.andThen(
            Effect.sync(() => started.push(name)),
            Deferred.await(end)
          )

        const fibers = [
          yield* Effect.forkChild(runInClass(permits, 'io')(running('first resolve'))),
          yield* Effect.forkChild(runInClass(permits, 'exclusive')(running('exclusive'))),
          yield* Effect.forkChild(runInClass(permits, 'io')(running('second resolve'))),
          yield* Effect.forkChild(runInClass(permits, 'compute')(running('check')))
        ]

        yield* Effect.yieldNow

        expect(started).toEqual(['first resolve', 'exclusive', 'second resolve'])

        yield* Deferred.succeed(end, undefined)
        yield* Effect.forEach(fibers, Fiber.join)

        expect(started.at(-1)).toBe('check')
      })
    )
  })

  it.effect('starts io work and one compute Work Unit at a time while other processes contend for the host CPU', () =>
    Effect.gen(function* () {
      const claims: string[] = []
      const started: string[] = []
      const queued: WorkUnit[] = []
      const signals = yield* makeReplicaSignals
      let cpuContended = true

      const permits = computePermits(Effect.succeed(2), { throttle: Effect.sync(() => (cpuContended ? 1 : 2)) })

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            superviseReplica({
              concurrency: Effect.succeed({ io: 2, compute: 2 }),
              permits,
              control: slot => ({
                ...idleControl([])(slot),
                // Kitman's claim: the oldest work of the pool that claims.
                claim: (_idempotencyKey, options) =>
                  Effect.sync(() => {
                    const index = queued.findIndex(
                      unit => (unit.kind === 'verification' ? 'compute' : 'io') === options.pool
                    )

                    const [workUnit] = index === -1 ? [] : queued.splice(index, 1)
                    claims.push(`${slot}:${workUnit?.id ?? 'none'}`)

                    return workUnit === undefined ? {} : { workUnit }
                  })
              }),
              executor: {
                execute: unit =>
                  Effect.andThen(
                    Effect.sync(() => started.push(unit.id)),
                    Effect.never
                  )
              },
              signals
            })
          )
          yield* Effect.yieldNow
          claims.length = 0
          // SAFETY: partial WorkUnit fixtures, as above.
          queued.push(
            { ...work, id: 'step-a', kind: 'agent_step' } as WorkUnit,
            { ...work, id: 'verification-a', kind: 'verification' } as WorkUnit,
            { ...work, id: 'verification-b', kind: 'verification' } as WorkUnit
          )
          yield* signals.push(WorkAvailable.make({}))
          yield* TestClock.testClockWith(clock => clock.adjust(1_000))

          expect(started).toEqual(['step-a', 'verification-a'])

          cpuContended = false
          yield* permits.notify
          yield* TestClock.testClockWith(clock => clock.adjust(1))

          expect(started).toEqual(['step-a', 'verification-a', 'verification-b'])
        })
      ).pipe(Effect.provide(TestClock.layer()))
    })
  )

  it.effect('heartbeats the replica once for all its slots, every 10 seconds, while they wait for work', () =>
    Effect.gen(function* () {
      const heartbeats: string[] = []
      const signals = yield* makeReplicaSignals

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            superviseReplica({
              slots: ['slot-1', 'slot-2'],
              control: slot => ({
                ...idleControl([])(slot),
                heartbeatReplica: () => Effect.sync(() => void heartbeats.push(slot))
              }),
              executor: { execute: () => Effect.die('idle') },
              signals
            })
          )
          yield* Effect.yieldNow
          yield* TestClock.testClockWith(clock => clock.adjust(60_000))

          expect(heartbeats).toEqual(Array.from({ length: 7 }, () => 'slot-1'))
        })
      ).pipe(Effect.provide(TestClock.layer()))
    })
  )

  it.effect('asks again when a replica heartbeat is never answered', () =>
    Effect.gen(function* () {
      const signals = yield* makeReplicaSignals
      let heartbeats = 0

      const replica = yield* Effect.forkChild(
        superviseReplica({
          slots: ['slot-1'],
          control: slot => ({
            ...idleControl([])(slot),
            // The first heartbeat went out on a connection that died quietly.
            heartbeatReplica: () => Effect.suspend(() => (++heartbeats === 1 ? Effect.never : Effect.void))
          }),
          executor: { execute: () => Effect.die('idle') },
          signals
        })
      )

      yield* TestClock.adjust('16 seconds')
      expect(heartbeats).toBe(2)

      yield* Fiber.interrupt(replica)
    })
  )

  it.effect('stops when the control plane rejects the replica heartbeat', () =>
    Effect.gen(function* () {
      const signals = yield* makeReplicaSignals

      const exit = yield* Effect.exit(
        superviseReplica({
          slots: ['slot-1'],
          control: slot => ({
            ...idleControl([])(slot),
            heartbeatReplica: () => Effect.fail(new ControlFault({ message: 'revoked', status: 401 }))
          }),
          executor: { execute: () => Effect.die('idle') },
          signals
        })
      )

      expect(Exit.isFailure(exit)).toBe(true)
    })
  )

  it.effect('stops the execution and reports a pushed cancellation', () =>
    Effect.gen(function* () {
      const completions: string[] = []
      const signals = yield* makeReplicaSignals

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => Effect.void,
        complete: completion => Effect.sync(() => void completions.push(completion.outcome.status)),
        releaseUnstarted: () => Effect.void,
        release: () => Effect.die('a canceled Work Unit is completed, not released')
      }

      const run = yield* Effect.forkChild(runReplica(control, { execute: () => Effect.never }, signals))
      yield* Effect.yieldNow
      yield* signals.push(Canceled.make({ workUnitId: 'work-1' }))

      expect(yield* Fiber.join(run)).toEqual({ status: 'completed', workUnitId: 'work-1' })
      expect(completions).toEqual(['canceled'])
    })
  )

  it.effect('stops the execution and reports nothing when the lease is revoked', () =>
    Effect.gen(function* () {
      const calls: string[] = []
      const signals = yield* makeReplicaSignals

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => Effect.void,
        complete: () => Effect.sync(() => void calls.push('complete')),
        releaseUnstarted: () => Effect.void,
        release: () => Effect.sync(() => void calls.push('release')),
        finished: () => Effect.sync(() => void calls.push('finished'))
      }

      const run = yield* Effect.forkChild(
        runReplica(
          control,
          { execute: () => Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => void calls.push('stopped')))) },
          signals
        )
      )

      yield* Effect.yieldNow
      yield* signals.push(LeaseRevoked.make({ workUnitId: 'work-1' }))

      expect(yield* Fiber.join(run)).toEqual({ status: 'completed', workUnitId: 'work-1' })
      expect(calls).toEqual(['stopped', 'finished'])
    })
  )

  it.effect('runs a Work Unit leased again to its end, though the lease before it is reported revoked late', () =>
    Effect.gen(function* () {
      const releases: unknown[] = []
      const signals = yield* makeReplicaSignals
      const again = { ...work, lease: { ...work.lease, leaseId: 'lease-2', attempt: 2, fencingToken: 'fence-2' } }
      const crashed = { reason: 'it exited with code 1' }
      const ends = yield* Deferred.make<void>()

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: again }),
        heartbeatWork: () => Effect.void,
        complete: () => Effect.void,
        releaseUnstarted: () => Effect.void,
        release: (_workUnitId, lease, reason) => Effect.sync(() => void releases.push([lease.leaseId, reason]))
      }

      const run = yield* Effect.forkChild(
        runReplica(
          control,
          { execute: () => Effect.as(Deferred.await(ends), { status: 'deferred', crashed }) },
          signals
        )
      )

      yield* Effect.yieldNow
      yield* signals.push(LeaseRevoked.make({ workUnitId: 'work-1', leaseId: 'lease-1' }))
      yield* Effect.yieldNow
      yield* Deferred.succeed(ends, undefined)

      expect(yield* Fiber.join(run)).toEqual({ status: 'deferred' })
      expect(releases).toEqual([['lease-2', crashed]])
    })
  )

  it.effect.each([
    { ends: 'its Runner stops', left: true },
    { ends: 'its lease is revoked', left: true },
    { ends: 'Kitman refuses its lease', left: true },
    { ends: 'it is canceled', left: false }
  ])('says whether another attempt may carry on, before it interrupts the execution, when $ends', ({ ends, left }) =>
    Effect.gen(function* () {
      const calls: string[] = []
      const signals = yield* makeReplicaSignals

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => (ends === 'Kitman refuses its lease' ? Effect.fail(staleLease()) : Effect.void),
        complete: () => Effect.void,
        releaseUnstarted: () => Effect.void,
        release: () => Effect.void
      }

      const run = yield* Effect.forkChild(
        runReplica(
          control,
          {
            execute: () => Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => void calls.push('stopped')))),
            leave: workUnitId => Effect.sync(() => void calls.push(`left ${workUnitId}`))
          },
          signals
        )
      )

      yield* Effect.yieldNow

      if (ends === 'its Runner stops') yield* Fiber.interrupt(run)

      if (ends === 'its lease is revoked') yield* signals.push(LeaseRevoked.make({ workUnitId: 'work-1' }))

      if (ends === 'it is canceled') yield* signals.push(Canceled.make({ workUnitId: 'work-1' }))
      yield* TestClock.adjust('30 seconds')
      yield* Effect.exit(Fiber.join(run))

      expect(calls).toEqual(left ? ['left work-1', 'stopped'] : ['stopped'])
    })
  )

  it.effect.each([
    { ends: 'its Runner stops', execute: Effect.never },
    { ends: 'its Engine is away', execute: Effect.succeed({ status: 'deferred' as const, unstarted: true as const }) }
  ])('says that the agent of a Step works on, rather than give the Step back, when $ends', ({ execute }) =>
    Effect.gen(function* () {
      const calls: string[] = []

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => Effect.void,
        complete: () => Effect.void,
        releaseUnstarted: () => Effect.sync(() => void calls.push('gave back')),
        release: () => Effect.sync(() => void calls.push('released')),
        leave: (workUnitId, { leaseId }) => Effect.sync(() => void calls.push(`left ${workUnitId} of ${leaseId}`))
      }

      const run = yield* Effect.forkChild(
        runReplica(control, { execute: () => execute, leftAtWork: workUnitId => workUnitId === work.id })
      )

      yield* Effect.yieldNow
      yield* Fiber.interrupt(run)

      expect(calls).toEqual(['left work-1 of lease-1'])
    })
  )

  it.effect.each([
    { kind: 'agent_step', calls: ['stopped'] },
    { kind: 'verification', calls: ['left', 'stopped'] }
  ])('ends the agent of a Step that is settled, which has no later attempt, as of a $kind', ({ kind, calls }) =>
    Effect.gen(function* () {
      const said: string[] = []
      const signals = yield* makeReplicaSignals

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        // SAFETY: a partial WorkUnit fixture; runReplica reads only its id, lease and kind.
        claim: () => Effect.succeed({ workUnit: { ...work, kind, checks: [] } as WorkUnit }),
        heartbeatWork: () => Effect.void,
        complete: () => Effect.void,
        releaseUnstarted: () => Effect.void,
        release: () => Effect.void
      }

      const run = yield* Effect.forkChild(
        runReplica(
          control,
          {
            execute: () => Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => void said.push('stopped')))),
            leave: () => Effect.sync(() => void said.push('left'))
          },
          signals
        )
      )

      yield* Effect.yieldNow
      yield* signals.push(Settled.make({ workUnitId: 'work-1' }))
      yield* Fiber.join(run)

      expect(said).toEqual(calls)
    })
  )

  it.effect.each([
    { ends: 'its Runner stops', left: true, heartbeat: undefined },
    { ends: 'Kitman cannot be reached', left: true, heartbeat: new ControlFault({ message: 'unreachable' }) },
    { ends: 'its lease is revoked', left: false, heartbeat: undefined },
    { ends: 'Kitman refuses its lease', left: false, heartbeat: staleLease() }
  ])(
    'leaves the agent of a Step at work only while its Runner may take it again, when $ends',
    ({ ends, left, heartbeat }) =>
      Effect.gen(function* () {
        const calls: string[] = []
        const signals = yield* makeReplicaSignals

        const control: RunnerReplicaControl = {
          heartbeatReplica: () => Effect.void,
          // SAFETY: a partial WorkUnit fixture; runReplica reads only its id, lease and kind.
          claim: () => Effect.succeed({ workUnit: { ...work, kind: 'agent_step' } as WorkUnit }),
          heartbeatWork: () => (heartbeat === undefined ? Effect.void : Effect.fail(heartbeat)),
          complete: () => Effect.void,
          releaseUnstarted: () => Effect.void,
          release: () => Effect.void
        }

        const run = yield* Effect.forkChild(
          runReplica(
            control,
            {
              execute: () => Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => void calls.push('stopped')))),
              leave: workUnitId => Effect.sync(() => void calls.push(`left ${workUnitId}`))
            },
            signals
          )
        )

        yield* Effect.yieldNow

        if (ends === 'its Runner stops') yield* Fiber.interrupt(run)

        if (ends === 'its lease is revoked') yield* signals.push(LeaseRevoked.make({ workUnitId: 'work-1' }))
        yield* TestClock.adjust('5 minutes')
        yield* Effect.exit(Fiber.join(run))

        expect(calls).toEqual(left ? ['left work-1', 'stopped'] : ['stopped'])
      })
  )

  describe('of a check whose lease was lost', () => {
    const underLease = (leaseId: string) => ({ ...work, lease: { ...work.lease, leaseId } })

    const controlling = (leases: string[], calls: string[]): RunnerReplicaControl => ({
      heartbeatReplica: () => Effect.void,
      claim: () =>
        Effect.sync(() => {
          const leaseId = leases.shift()

          return leaseId === undefined ? {} : { workUnit: underLease(leaseId) }
        }),
      heartbeatWork: (_id, { leaseId }) => (leaseId === 'lease-1' ? Effect.fail(staleLease()) : Effect.void),
      complete: ({ lease }) => Effect.sync(() => void calls.push(`completed ${lease.leaseId}`)),
      releaseUnstarted: () => Effect.void,
      release: () => Effect.sync(() => void calls.push('released'))
    })

    const loseLease = (control: RunnerReplicaControl, signals: ReplicaSignals) =>
      Effect.gen(function* () {
        const lost = yield* Effect.forkChild(runReplica(control, { execute: () => Effect.never }, signals))

        yield* TestClock.adjust('30 seconds')
        expect(Exit.isFailure(yield* Effect.exit(Fiber.join(lost)))).toBe(true)
      })

    it.effect.each([
      { names: 'the lost lease', signal: { workUnitId: 'work-1', leaseId: 'lease-1' } },
      { names: 'no lease, as an older API sends it', signal: { workUnitId: 'work-1' } }
    ])('runs it at its next claim though the revocation arrived late and names $names', ({ signal }) =>
      Effect.gen(function* () {
        const calls: string[] = []
        const signals = yield* makeReplicaSignals
        const control = controlling(['lease-1', 'lease-2'], calls)

        yield* loseLease(control, signals)
        yield* signals.push(LeaseRevoked.make(signal))

        const again = yield* Effect.forkChild(
          runReplica(
            control,
            { execute: () => Effect.as(Effect.sleep('10 seconds'), { status: 'completed' as const }) },
            signals
          )
        )

        yield* TestClock.adjust('10 seconds')
        yield* Fiber.join(again)

        expect(calls).toEqual(['completed lease-2'])
      })
    )

    it.effect('runs it on when its new claim itself makes Kitman push that the lost lease is revoked', () =>
      Effect.gen(function* () {
        const calls: string[] = []
        const signals = yield* makeReplicaSignals
        const control = controlling(['lease-1', 'lease-2'], calls)

        yield* loseLease(control, signals)

        const again = yield* Effect.forkChild(
          runReplica(
            control,
            { execute: () => Effect.as(Effect.sleep('10 seconds'), { status: 'completed' as const }) },
            signals
          )
        )

        yield* TestClock.adjust('1 second')
        yield* signals.push(LeaseRevoked.make({ workUnitId: 'work-1', leaseId: 'lease-1' }))
        yield* TestClock.adjust('9 seconds')
        yield* Fiber.join(again)

        expect(calls).toEqual(['completed lease-2'])
      })
    )

    it.effect('still stops it for a revocation of its own lease that arrives before the slot listens', () =>
      Effect.gen(function* () {
        const calls: string[] = []
        const signals = yield* makeReplicaSignals
        yield* signals.push(LeaseRevoked.make({ workUnitId: 'work-1', leaseId: 'lease-2' }))

        yield* runReplica(controlling(['lease-2'], calls), { execute: () => Effect.never }, signals)

        expect(calls).toEqual([])
      })
    )

    it.effect.each([
      { names: 'the next claim', claims: 2 },
      { names: 'the third claim, though the second, still waiting, loses its lease too', claims: 3 }
    ])('stops and reaps the attempt under the lost lease before another slot starts $names', ({ claims }) =>
      Effect.gen(function* () {
        const calls: string[] = []
        const leases = ['lease-1']
        const last = `lease-${claims}`
        const signals = yield* makeReplicaSignals
        // A lost lease is not refused yet: its slot has not renewed it since.
        const control = { ...controlling(leases, calls), heartbeatWork: () => Effect.void }

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.forkScoped(
              superviseReplica({
                control: () => control,
                slots: ['io-1', 'io-2', 'io-3'],
                signals,
                executor: {
                  execute: ({ lease }) =>
                    Effect.gen(function* () {
                      calls.push(`started ${lease.leaseId}`)

                      if (lease.leaseId !== last) return yield* Effect.never

                      return { status: 'completed' as const }
                    }).pipe(Effect.onInterrupt(() => Effect.sleep('5 seconds'))),
                  reap: ({ lease }) => Effect.sync(() => void calls.push(`reaped ${lease.leaseId}`))
                }
              })
            )

            for (let claim = 2; claim <= claims; claim += 1) {
              yield* TestClock.adjust('1 second')
              leases.push(`lease-${claim}`)
              yield* signals.push(WorkAvailable.make({}))
            }

            yield* TestClock.adjust('1 second')
            expect({ calls: [...calls], unclaimed: leases }).toEqual({ calls: ['started lease-1'], unclaimed: [] })
            yield* TestClock.adjust('10 seconds')
          })
        )

        expect(calls).toEqual([
          'started lease-1',
          'reaped lease-1',
          `started ${last}`,
          `reaped ${last}`,
          `completed ${last}`
        ])
      })
    )

    it.effect('gives a claim back as never started when its slot stops while an earlier attempt still ends', () =>
      Effect.gen(function* () {
        const calls: string[] = []
        const holds = workHolds()
        yield* holds.hold('work-1')

        const waiting = yield* Effect.forkChild(
          runReplica(
            {
              ...controlling(['lease-2'], calls),
              releaseUnstarted: (_id, { leaseId }) => Effect.sync(() => void calls.push(`unstarted ${leaseId}`))
            },
            {
              execute: () => Effect.die('must not execute'),
              spent: () => Effect.sync(() => void calls.push('took what the earlier attempt spent')),
              reap: () => Effect.sync(() => void calls.push('reaped the earlier attempt')),
              // The earlier attempt's checks are gone, which says nothing of this one.
              checksRunning: () => Effect.succeed(false)
            },
            undefined,
            'io',
            holds
          )
        )

        yield* TestClock.adjust('2 minutes')
        expect(calls).toEqual([])
        yield* Fiber.interrupt(waiting)

        expect(calls).toEqual(['unstarted lease-2'])
      })
    )
  })

  describe('logs why its slot lets claimed work go', () => {
    const letGo = (input: {
      readonly control?: Partial<RunnerReplicaControl>
      readonly executor?: Partial<WorkExecutor>
      readonly during?: (signals: ReplicaSignals, run: Fiber.Fiber<unknown, unknown>) => Effect.Effect<unknown>
    }) =>
      Effect.gen(function* () {
        const logged: unknown[] = []

        const logger = Logger.make(({ message }) => {
          const [event, fields] = Array.isArray(message) ? message : [message]

          if (event === 'runner_work_let_go') logged.push(fields)
        })

        const signals = yield* makeReplicaSignals

        yield* Effect.gen(function* () {
          const run = yield* Effect.forkChild(
            runReplica(
              {
                heartbeatReplica: () => Effect.void,
                claim: () => Effect.succeed({ workUnit: work }),
                heartbeatWork: () => Effect.void,
                complete: () => Effect.void,
                releaseUnstarted: () => Effect.void,
                release: () => Effect.void,
                ...input.control
              },
              { execute: () => Effect.never, ...input.executor },
              signals
            )
          )

          yield* TestClock.adjust('1 second')
          yield* input.during?.(signals, run) ?? Effect.void
          yield* TestClock.adjust('2 minutes')
          yield* Effect.exit(Fiber.join(run))
        }).pipe(Effect.provide(Logger.layer([logger])))

        return logged
      })

    const named = { workUnitId: 'work-1', leaseId: 'lease-1', capacitySlot: 'slot-1' }

    it.effect.each([
      {
        reason: 'lease_lost',
        detail: 'heartbeatWork failed (stale_lease): stale',
        input: { control: { heartbeatWork: () => Effect.fail(staleLease()) } }
      },
      {
        reason: 'lease_revoked',
        input: {
          during: (signals: ReplicaSignals) =>
            signals.push(LeaseRevoked.make({ workUnitId: 'work-1', leaseId: 'lease-1' }))
        }
      },
      {
        reason: 'settled',
        input: {
          during: (signals: ReplicaSignals) => signals.push(Settled.make({ workUnitId: 'work-1', leaseId: 'lease-1' }))
        }
      },
      { reason: 'settled', input: { control: { heartbeatWork: () => Effect.succeed({ settled: true }) } } },
      { reason: 'settled', input: { executor: { execute: () => Effect.succeed({ status: 'settled' as const }) } } },
      {
        reason: 'settled',
        input: {
          control: {
            claim: () => Effect.succeed({ workUnit: deployLeasedUntil('2026-01-01T00:01:00.000Z') }),
            heartbeatWork: () => Effect.succeed({ settled: true })
          },
          executor: { execute: () => Effect.die('a settled deploy must not start') }
        }
      },
      { reason: 'checks_gone', input: { executor: { checksRunning: () => Effect.succeed(false) } } },
      {
        reason: 'runner_stopping',
        input: { during: (_: ReplicaSignals, run: Fiber.Fiber<unknown, unknown>) => Fiber.interrupt(run) }
      },
      { reason: 'deferred', input: { executor: { execute: () => Effect.succeed({ status: 'deferred' as const }) } } },
      {
        reason: 'deferred',
        detail: 'cannot lock ref',
        input: {
          executor: {
            execute: () =>
              Effect.succeed({
                status: 'deferred' as const,
                unstarted: true as const,
                crashed: { reason: 'cannot lock ref' }
              })
          }
        }
      },
      {
        reason: 'failed',
        detail: 'execute failed (rejected): executor_failed',
        input: { executor: { execute: () => Effect.fail(new TestFailure({ message: 'executor_failed' })) } }
      }
    ])('as $reason, with its Work Unit ($detail)', ({ reason, detail, input }) =>
      Effect.gen(function* () {
        expect(yield* letGo(input)).toEqual([{ ...named, reason, ...(detail === undefined ? undefined : { detail }) }])
      })
    )

    it.effect('but not work whose outcome it reported', () =>
      Effect.gen(function* () {
        expect(yield* letGo({ executor: { execute: () => Effect.succeed({ status: 'completed' as const }) } })).toEqual(
          []
        )
      })
    )
  })

  it.effect('hands each pushed steer to its Work Unit once, and keeps the rest for when the Session ends', () =>
    Effect.gen(function* () {
      const signals = yield* makeReplicaSignals

      const steer = (messageId: string, text: string) =>
        signals.push(Steer.make({ workUnitId: 'attempt-1', messageId, text }))

      yield* steer('message-1', 'Keep the API')
      yield* steer('message-1', 'Keep the API')
      yield* steer('message-2', 'Skip the docs')

      expect(yield* signals.steers('attempt-1').next).toEqual({ messageId: 'message-1', text: 'Keep the API' })
      expect(yield* signals.steers('attempt-1').undelivered).toEqual([
        { messageId: 'message-2', text: 'Skip the docs' }
      ])
      expect(yield* signals.steers('attempt-1').undelivered).toEqual([])
    })
  )
})

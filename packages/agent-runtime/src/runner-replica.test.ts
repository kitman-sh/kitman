import { TestFailure } from '@kitman/core/test-failure'
import type { WorkUnit } from '@kitman/core'
import * as Data from 'effect/Data'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import { TestClock } from 'effect/testing'
import { describe, expect, it } from '@effect/vitest'
import { Canceled, LeaseRevoked, Steer, WorkAvailable } from '@kitman/live/rpc/runner'
import {
  controlFailureKind,
  failedWhenUnrun,
  makeReplicaSignals,
  verificationPermits,
  RunnerReplicaCancellation,
  runReplica,
  superviseReplica,
  type HarnessSpend,
  type RunnerReplicaControl
} from './runner-replica'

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

  it.effect('is idle when the server has no work', () =>
    Effect.gen(function* () {
      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({}),
        heartbeatWork: () => Effect.void,
        complete: () => Effect.void,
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
        release: () => Effect.sync(() => void calls.push('release'))
      }

      expect(yield* runReplica(control, { execute: () => Effect.succeed({ status: 'deferred' as const }) })).toEqual({
        status: 'deferred'
      })
      expect(calls).toEqual(['release'])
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
        release: id => Effect.sync(() => void released.push(id))
      }

      yield* runReplica(control, { execute: () => execution.pipe(failedWhenUnrun('agent Step')) })

      expect(released).toEqual([])
      expect(completed).toEqual([{ status: 'failed', failureSummary: 'Runner agent Step failed: git clone failed' }])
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

describe('superviseReplica', () => {
  const idleControl = (claims: string[]) => (slot: string) =>
    ({
      heartbeatReplica: () => Effect.void,
      claim: () => Effect.sync(() => (claims.push(slot), {})),
      heartbeatWork: () => Effect.void,
      complete: () => Effect.void,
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

  it.effect('claims only on as many slots as its concurrency allows, following a change at once', () =>
    Effect.gen(function* () {
      const claims: string[] = []
      let concurrency = 1

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            superviseReplica({
              slots: ['slot-1', 'slot-2', 'slot-3'],
              concurrency: Effect.sync(() => concurrency),
              control: idleControl(claims),
              executor: { execute: () => Effect.die('idle') }
            })
          )
          yield* Effect.yieldNow
          yield* TestClock.testClockWith(clock => clock.adjust(10_000))

          expect(new Set(claims)).toEqual(new Set(['slot-1']))

          concurrency = 3
          claims.length = 0
          yield* TestClock.testClockWith(clock => clock.adjust(2_000))

          expect(claims).toEqual(expect.arrayContaining(['slot-2', 'slot-3']))

          concurrency = 1
          yield* TestClock.testClockWith(clock => clock.adjust(60_000))
          claims.length = 0
          yield* TestClock.testClockWith(clock => clock.adjust(120_000))

          expect(new Set(claims)).toEqual(new Set(['slot-1']))
        })
      ).pipe(Effect.provide(TestClock.layer()))
    })
  )

  it.effect(
    'runs at most its verification concurrency of Verifications at once and gives its other slots other work',
    () =>
      Effect.gen(function* () {
        const asked: (boolean | undefined)[] = []
        const running = new Map<string, WorkUnit['kind']>()
        const finishing = new Map<string, Deferred.Deferred<void>>()
        let verificationsStarted = 0
        let claimed = 0

        const control = (slot: string): RunnerReplicaControl => ({
          ...idleControl([])(slot),
          claim: (_idempotencyKey, options) =>
            Effect.sync(() => {
              asked.push(options?.takesVerifications)
              const kind = options?.takesVerifications === false ? 'agent_step' : 'verification'

              // SAFETY: a partial WorkUnit fixture, as above, of the kind the claim may take.
              return { workUnit: { ...work, id: `work-${++claimed}`, kind } as WorkUnit }
            })
        })

        const execute = (unit: WorkUnit) =>
          Effect.gen(function* () {
            running.set(unit.id, unit.kind)

            if (unit.kind !== 'verification') return yield* Effect.never
            verificationsStarted += 1
            const finished = yield* Deferred.make<void>()
            finishing.set(unit.id, finished)
            yield* Deferred.await(finished)

            return { status: 'completed' as const }
          }).pipe(Effect.ensuring(Effect.sync(() => running.delete(unit.id))))

        const verificationsRunning = () => [...running.values()].filter(kind => kind === 'verification').length

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.forkScoped(
              superviseReplica({
                slots: ['slot-1', 'slot-2', 'slot-3', 'slot-4'],
                verifications: verificationPermits(Effect.succeed(2)),
                control,
                executor: { execute }
              })
            )
            yield* TestClock.testClockWith(clock => clock.adjust(1_000))

            expect(verificationsRunning()).toBe(2)
            expect(running.size).toBe(4)
            // Below the cap a claim is unchanged; at it, the claim takes no Verifications.
            expect(asked.filter(takes => takes === undefined)).toHaveLength(2)
            expect(asked.filter(takes => takes === false)).toHaveLength(2)

            const [first] = finishing.values()

            if (first !== undefined) yield* Deferred.succeed(first, undefined)
            yield* TestClock.testClockWith(clock => clock.adjust(1_000))

            expect(verificationsStarted).toBe(3)
            expect(verificationsRunning()).toBe(2)
            expect(running.size).toBe(4)
          })
        ).pipe(Effect.provide(TestClock.layer()))
      })
  )

  it.effect('gives a permit back when a claim that may take a Verification gets other work', () =>
    Effect.gen(function* () {
      const asked: (boolean | undefined)[] = []
      const queued: WorkUnit['kind'][] = ['agent_step', 'verification']

      const control = (slot: string): RunnerReplicaControl => ({
        ...idleControl([])(slot),
        claim: (_idempotencyKey, options) =>
          Effect.sync(() => {
            asked.push(options?.takesVerifications)
            const kind = queued.find(next => options?.takesVerifications !== false || next !== 'verification')

            if (kind === undefined) return {}
            queued.splice(queued.indexOf(kind), 1)

            // SAFETY: a partial WorkUnit fixture, as above, of the kind queued.
            return { workUnit: { ...work, id: `work-${asked.length}`, kind } as WorkUnit }
          })
      })

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            superviseReplica({
              slots: ['slot-1', 'slot-2'],
              verifications: verificationPermits(Effect.succeed(1)),
              control,
              executor: { execute: () => Effect.never }
            })
          )
          yield* Effect.yieldNow

          // The agent Step holds no permit, so the next claim still takes the Verification.
          expect(asked.slice(0, 2)).toEqual([undefined, undefined])
          expect(queued).toEqual([])
        })
      ).pipe(Effect.provide(TestClock.layer()))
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

  it.effect('claims a signalled Verification once below the cap, though a claim at the cap found nothing', () =>
    Effect.gen(function* () {
      const claims: string[] = []
      const queued: WorkUnit[] = []
      const signals = yield* makeReplicaSignals
      const deferFirst = yield* Deferred.make<void>()

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            superviseReplica({
              slots: ['slot-1', 'slot-2'],
              verifications: verificationPermits(Effect.succeed(1)),
              control: slot => ({
                ...idleControl([])(slot),
                claim: (_idempotencyKey, options) =>
                  Effect.sync(() => {
                    const takes = options?.takesVerifications !== false
                    const index = queued.findIndex(unit => takes || unit.kind !== 'verification')
                    const [workUnit] = index === -1 ? [] : queued.splice(index, 1)
                    claims.push(`${slot}:${takes ? 'any' : 'no-verification'}:${workUnit?.id ?? 'none'}`)

                    return workUnit === undefined ? {} : { workUnit }
                  })
              }),
              executor: {
                execute: unit =>
                  unit.id === 'verification-a'
                    ? Effect.as(Deferred.await(deferFirst), { status: 'deferred' as const })
                    : Effect.never
              },
              signals
            })
          )
          yield* Effect.yieldNow
          claims.length = 0
          // SAFETY: partial WorkUnit fixtures, as above.
          queued.push(
            { ...work, id: 'verification-a', kind: 'verification' } as WorkUnit,
            { ...work, id: 'verification-b', kind: 'verification' } as WorkUnit
          )
          yield* signals.push(WorkAvailable.make({}))
          yield* Effect.yieldNow

          expect(claims).toEqual(['slot-1:any:verification-a', 'slot-2:no-verification:none'])

          yield* Deferred.succeed(deferFirst, undefined)
          yield* TestClock.testClockWith(clock => clock.adjust(2_000))

          expect(claims).toContain('slot-1:any:verification-b')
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

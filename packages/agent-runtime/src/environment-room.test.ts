import { describe, expect, it } from '@effect/vitest'
import type { HeldBackWork, VerificationWorkUnit, WorkUnitClaimResult } from '@kitman/core'
import type { WorkToExpect } from '@kitman/core/runner-size'
import * as Context from 'effect/Context'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Scope from 'effect/Scope'
import * as TestClock from 'effect/testing/TestClock'
import { makeCheckEnvironments } from './check-environments'
import {
  Engine,
  EngineRefused,
  EngineUnavailable,
  EnvironmentImage,
  type Environment,
  type EnvironmentWork,
  GiB
} from './environment/engine'
import { makeInMemoryEngine } from './environment/in-memory-engine.test-support'
import { type EnvironmentRoom, makeEnvironmentRoom } from './environment-room'

const gib = 1024 ** 3

const sized = (memoryMib: number) => ({ memoryMib, cores: 1, durationMillis: 60_000 })

const unit = (id: string): VerificationWorkUnit => ({
  kind: 'verification',
  workspaceId: 'workspace-1',
  id,
  runId: `run-${id}`,
  stepKey: 'checks',
  resourceClass: 'compute',
  lease: {
    leaseOwnerId: 'runner-1',
    runnerReplicaId: 'replica-1',
    leaseId: `lease-${id}`,
    attempt: 1,
    fencingToken: '1',
    capacitySlot: 'compute-1',
    leaseExpiresAt: '2026-12-01T00:01:00.000Z',
    lastHeartbeatAt: '2026-12-01T00:00:00.000Z'
  },
  repoBinding: {
    id: 'repo-1',
    provider: 'gitlab',
    host: 'gitlab.test',
    owner: 'team',
    name: 'platform',
    defaultTargetBranch: 'main'
  },
  revision: 'main',
  checks: []
})

const large: HeldBackWork = {
  workUnitId: 'large',
  runId: 'run-large',
  step: 'checks',
  neededMemoryMib: 9216,
  freeMemoryMib: 4096
}

const preparation = { kind: 'preparation', repoBindingId: 'repo-1' } as const

const checks = (workUnitId: string): EnvironmentWork => ({
  kind: 'check',
  runId: 'run-1',
  workUnitId,
  repoBindingId: 'repo-1'
})

/** The room of a Runner on a machine with 32 GiB, whose Environments, memory and Kitman a test sets. */
const machine = Effect.gen(function* () {
  const environments = new Map<string, Environment & { readonly usedMib: number }>()
  const asked: WorkToExpect[] = []

  const host = {
    totalBytes: 32 * gib,
    availableBytes: 20 * gib,
    pressure: { memorySaturated: false, memoryThrottled: false, cpuSaturated: false },
    engineAnswers: true,
    expectedMib: 6144,
    woken: 0
  }

  const room = yield* makeEnvironmentRoom({
    engine: {
      list: () =>
        Effect.suspend(() =>
          host.engineAnswers
            ? Effect.succeed([...environments.values()])
            : Effect.fail(new EngineUnavailable({ reason: 'it restarts' }))
        ),
      sample: id =>
        Effect.sync(() => ({ cpuMillis: 0, pausedCpuMillis: 0, memoryMib: environments.get(id)?.usedMib ?? 0 }))
    },
    runnerId: 'runner-1',
    readMemory: () => ({
      totalBytes: host.totalBytes,
      availableBytes: host.availableBytes,
      swapTotalBytes: 0,
      swapFreeBytes: 0
    }),
    pressure: () => host.pressure,
    expectedSize: ({ work }) =>
      Effect.sync(() => {
        asked.push(work)

        return sized(host.expectedMib)
      }),
    claimAgain: Effect.sync(() => void (host.woken += 1)),
    withdrawSpare: Effect.sync(() => {
      const spare = environments.get('spare')

      if (spare === undefined) return false
      environments.delete('spare')
      host.availableBytes += spare.usedMib * 1024 ** 2

      return true
    })
  })

  let claims = 0

  /** The limit a claim gives, which `answer` answers. */
  const claimed = (
    answer: WorkUnitClaimResult = {},
    asker: { readonly idempotencyKey?: string; readonly heldOnly?: boolean; readonly sought?: boolean } = {}
  ) =>
    Effect.gen(function* () {
      let gave: number | undefined
      claims += 1
      yield* room.claiming(
        { pool: 'compute', idempotencyKey: asker.idempotencyKey ?? `claim-${claims}`, heldOnly: asker.heldOnly },
        ({ freeMemoryMib }) =>
          Effect.sync(() => {
            gave = freeMemoryMib

            return { answer, sought: asker.sought ?? true }
          })
      )

      return gave
    })

  const run = (id: string, work: EnvironmentWork, usedMib = 0, state: Environment['state'] = 'running') =>
    environments.set(id, { id, runnerId: 'runner-1', work, state, usedMib })

  return { room, host, environments, asked, claimed, run }
})

const inScope = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.scoped(effect)

const settled = Effect.forEach([1, 2, 3, 4, 5], () => Effect.yieldNow, { discard: true })

describe('The memory a claim gives for one more Environment', () => {
  it.effect('is no limit while none runs, so one starts on a machine too small for what it is expected to need', () =>
    inScope(
      Effect.gen(function* () {
        const { host, claimed } = yield* machine
        host.totalBytes = 4 * gib
        host.availableBytes = 3 * gib

        expect(yield* claimed({ workUnit: unit('first'), expected: sized(6144) })).toBeUndefined()
        // The second would make two.
        expect(yield* claimed()).toBe(0)
      })
    )
  )

  it.effect('is what is free, less what each Environment is still expected to take, less a tenth of memory', () =>
    inScope(
      Effect.gen(function* () {
        const { host, claimed, run, room } = yield* machine
        yield* claimed({ workUnit: unit('first'), expected: sized(6144) })

        // 20 GiB, less 3.2 for the rest of the machine, less 6 it is about to take.
        expect(yield* claimed()).toBe(Math.floor((20 - 3.2 - 6) * 1024))

        run('environment-1', checks('first'), 4096)
        host.availableBytes = 16 * gib
        expect(yield* claimed()).toBe(Math.floor((16 - 3.2 - 2) * 1024))

        // One that uses more than expected leaves no more free for it.
        run('environment-1', checks('first'), 8192)
        host.availableBytes = 12 * gib
        expect(yield* claimed()).toBe(Math.floor((12 - 3.2) * 1024))

        yield* room.finished('lease-first')
        expect(yield* claimed()).toBe(Math.floor((12 - 3.2) * 1024))
      })
    )
  )

  it.effect('leaves 2 GiB of a machine of which a tenth is less', () =>
    inScope(
      Effect.gen(function* () {
        const { host, claimed } = yield* machine
        host.totalBytes = 16 * gib
        host.availableBytes = 12 * gib
        yield* claimed({ workUnit: unit('first'), expected: sized(4096) })

        expect(yield* claimed()).toBe((12 - 2 - 4) * 1024)
      })
    )
  )

  it.effect('counts an Environment an earlier process left by what Kitman expects of it, and a paused one not', () =>
    inScope(
      Effect.gen(function* () {
        const { host, claimed, run, asked, environments } = yield* machine
        run('paused', checks('paused'), 0, 'paused')
        expect(yield* claimed()).toBeUndefined()

        run('left', checks('left'), 1024)
        host.expectedMib = 5120
        expect(yield* claimed()).toBe(Math.floor((20 - 3.2 - 4) * 1024))
        yield* claimed()
        expect(asked).toEqual([{ kind: 'verification' }])

        environments.clear()
        expect(yield* claimed()).toBeUndefined()
      })
    )
  )

  it.effect('is a limit while the Engine does not say what runs, and nothing under memory pressure', () =>
    inScope(
      Effect.gen(function* () {
        const { host, claimed, run } = yield* machine
        host.engineAnswers = false
        expect(yield* claimed()).toBe(Math.floor((20 - 3.2) * 1024))

        host.engineAnswers = true
        run('left', checks('left'))
        host.pressure.memoryThrottled = true
        expect(yield* claimed()).toBe(0)
      })
    )
  )

  it.effect('is given by one claim at a time, and by overlapping requests of one claim at once', () =>
    inScope(
      Effect.gen(function* () {
        const { room, claimed } = yield* machine
        const answered = yield* Deferred.make<WorkUnitClaimResult>()

        const first = yield* Effect.forkChild(
          room.claiming({ pool: 'compute', idempotencyKey: 'first', heldOnly: undefined }, () =>
            Effect.map(Deferred.await(answered), answer => ({ answer, sought: true }))
          )
        )

        yield* settled
        let limit: number | 'waits' | undefined = 'waits'
        const second = yield* Effect.forkChild(Effect.tap(claimed(), given => Effect.sync(() => (limit = given))))
        yield* settled

        expect(limit).toBe('waits')
        // Its own retry, and a request for a lease it may hold.
        expect(yield* claimed({}, { idempotencyKey: 'first' })).toBeUndefined()

        yield* Deferred.succeed(answered, { workUnit: unit('first'), expected: sized(6144) })
        yield* Fiber.join(first)
        yield* Fiber.join(second)
      })
    )
  )
})

describe('A claim that Kitman does not answer', () => {
  it.effect('has the next one go on after 2 seconds, with no memory, as it may still bring work for all of it', () =>
    inScope(
      Effect.gen(function* () {
        const { room, claimed } = yield* machine

        const lost = yield* Effect.forkChild(
          room.claiming({ pool: 'io', idempotencyKey: 'lost', heldOnly: undefined }, () => Effect.never)
        )

        yield* settled

        const next = yield* Effect.forkChild(claimed())
        yield* settled
        yield* TestClock.adjust('2 seconds')
        expect(yield* Fiber.join(next)).toBe(0)

        // Kitman may never answer it.
        yield* TestClock.adjust('8 seconds')
        const later = yield* Effect.forkChild(claimed())
        yield* settled
        yield* TestClock.adjust('2 seconds')
        expect(yield* Fiber.join(later)).toBe(Math.floor((20 - 3.2) * 1024))
        yield* Fiber.interrupt(lost)
        expect(yield* claimed()).toBeUndefined()
      })
    )
  )
})

describe('Work held back for memory', () => {
  it.effect('is named in a Problem with what it needs and what is free, until a claim holds nothing back', () =>
    inScope(
      Effect.gen(function* () {
        const { room, claimed, run } = yield* machine
        run('left', checks('left'))
        yield* claimed({ heldBack: large })

        expect(yield* room.problems).toEqual([
          {
            code: 'memory_short',
            message:
              'Step "checks" of Run run-large is first in line and is expected to need 9 GiB of memory, and 4 GiB is free for it; until it fits, the Runner starts no work that needs an Environment.',
            fix: 'Wait for running work to finish, or free memory on the host.',
            reading: '9 GiB needed, 4 GiB free'
          }
        ])

        yield* claimed()
        expect(yield* room.problems).toEqual([])
      })
    )
  )

  it.effect('stays held back by an answer that does not say it was looked at', () =>
    inScope(
      Effect.gen(function* () {
        const { room, claimed } = yield* machine
        yield* claimed({ heldBack: large })

        yield* claimed({}, { sought: false })
        yield* claimed({ replicaFull: true })
        yield* claimed({ workUnit: unit('ahead') })
        yield* claimed({ workUnit: unit('replayed'), expected: sized(1024) })
        expect(yield* room.problems).toHaveLength(1)

        yield* claimed({ workUnit: { ...unit('next-attempt'), runId: large.runId }, expected: sized(1024) })
        expect(yield* room.problems).toEqual([])
      })
    )
  )

  it.effect('is asked for again after 10 seconds, and at once when an Environment ends', () =>
    inScope(
      Effect.gen(function* () {
        const { room, claimed, host } = yield* machine
        yield* claimed({ workUnit: unit('first'), expected: sized(6144) })
        yield* claimed({ heldBack: large })
        yield* TestClock.adjust('9 seconds')
        expect(host.woken).toBe(0)
        yield* TestClock.adjust('1 second')
        expect(host.woken).toBe(1)

        yield* room.finished('lease-first')
        expect(host.woken).toBe(2)
        yield* room.finished('lease-first')
        expect(host.woken).toBe(2)
      })
    )
  )

  it.effect('counts no more once no claim asked for it in half a minute', () =>
    inScope(
      Effect.gen(function* () {
        const { room, claimed } = yield* machine
        yield* claimed({ heldBack: large })
        yield* TestClock.adjust('30 seconds')

        expect(yield* room.problems).toEqual([])
      })
    )
  )
})

describe('Work held back in one pool', () => {
  const heldProgram: HeldBackWork = {
    workUnitId: 'program',
    runId: 'run-program',
    neededMemoryMib: 1024,
    freeMemoryMib: 0
  }

  const asked = (pool: 'io' | 'compute', answer: WorkUnitClaimResult) => {
    const limits: (number | undefined)[] = []

    return {
      limits,
      asker: { pool, idempotencyKey: pool, heldOnly: undefined },
      claim: ({ freeMemoryMib }: { readonly freeMemoryMib?: number }) =>
        Effect.sync(() => {
          limits.push(freeMemoryMib)

          return { answer, sought: true }
        })
    }
  }

  it.effect('is passed by none of the other, whose first in line waits without holding it back in turn', () =>
    inScope(
      Effect.gen(function* () {
        const { room, run, host } = yield* machine
        run('left', checks('left'), 6144)

        const check = asked('compute', { heldBack: large })
        yield* room.claiming(check.asker, check.claim)
        const free = check.limits[0]
        expect(free).toBeGreaterThan(1024)

        const program = asked('io', { heldBack: heldProgram })
        yield* TestClock.adjust('1 second')
        yield* room.claiming(program.asker, program.claim)
        yield* room.claiming(check.asker, check.claim)
        expect(program.limits).toEqual([0])
        expect(check.limits).toEqual([free, free])
        expect((yield* room.problems)[0]?.message).toContain('Step "checks" of Run run-large')

        const started = asked('compute', { workUnit: { ...unit('large'), runId: large.runId }, expected: sized(1024) })
        const woken = host.woken
        yield* room.claiming(started.asker, started.claim)
        expect(host.woken).toBe(woken + 1)
        expect((yield* room.problems)[0]?.message).toContain('The program of Run run-program')

        yield* room.claiming(program.asker, program.claim)
        expect(program.limits[1]).toBeGreaterThan(0)
      })
    )
  )

  it.effect('holds the other back no more once no claim asked for it in half a minute', () =>
    inScope(
      Effect.gen(function* () {
        const { room, run } = yield* machine
        run('left', checks('left'), 6144)
        const check = asked('compute', { heldBack: large })
        yield* room.claiming(check.asker, check.claim)
        yield* TestClock.adjust('30 seconds')

        const program = asked('io', {})
        yield* room.claiming(program.asker, program.claim)
        expect(program.limits[0]).toBeGreaterThan(0)
      })
    )
  )
})

describe('The spare Environment', () => {
  const spare = { kind: 'spare' } as const

  /** Kitman's answer to a claim when the first work in line is expected to need `neededMemoryMib`. */
  const kitmanWith = (neededMemoryMib: number) => {
    const limits: (number | undefined)[] = []

    const claim = ({ freeMemoryMib }: { readonly freeMemoryMib?: number }) =>
      Effect.sync(() => {
        limits.push(freeMemoryMib)

        return {
          answer:
            freeMemoryMib === undefined || neededMemoryMib <= freeMemoryMib
              ? { workUnit: unit('next'), expected: sized(neededMemoryMib) }
              : { heldBack: { ...large, neededMemoryMib, freeMemoryMib } },
          sought: true
        }
      })

    return { limits, claim }
  }

  const asker = { pool: 'compute', idempotencyKey: 'next', heldOnly: undefined } as const

  it.effect('is no Environment that runs, so one starts on a machine too small for its expected size', () =>
    inScope(
      Effect.gen(function* () {
        const { room, host, run, environments } = yield* machine
        host.totalBytes = 4 * gib
        host.availableBytes = 3 * gib
        run('spare', spare, 200)
        const { claim, limits } = kitmanWith(8192)

        expect(yield* room.claiming(asker, claim)).toMatchObject({ workUnit: { id: 'next' } })
        expect(limits).toEqual([undefined])
        expect(environments.has('spare')).toBe(true)
      })
    )
  )

  it.effect('is deleted for a check that fits only without it, which then starts and is not held back', () =>
    inScope(
      Effect.gen(function* () {
        const { room, host, run, environments, claimed } = yield* machine
        yield* claimed({ workUnit: unit('first'), expected: sized(6144) })
        // 9.8 GiB is left beside the first check, of which the spare may take what it has not used of its 1 GiB.
        host.availableBytes = 19 * gib - 200 * 1024 ** 2
        run('spare', spare, 200)
        const needed = Math.floor((19 - 3.2 - 6) * 1024)
        const { claim, limits } = kitmanWith(needed)

        expect(yield* room.claiming(asker, claim)).toMatchObject({ workUnit: { id: 'next' } })
        expect(limits).toEqual([needed - 1024, needed])
        expect(environments.has('spare')).toBe(false)
        expect(yield* room.problems).toEqual([])
      })
    )
  )

  it.effect('is deleted before work is held back all the same, which is asked for once more', () =>
    inScope(
      Effect.gen(function* () {
        const { room, run, environments, claimed } = yield* machine
        yield* claimed({ workUnit: unit('first'), expected: sized(6144) })
        run('spare', spare, 200)
        const { claim, limits } = kitmanWith(40 * 1024)

        expect(yield* room.claiming(asker, claim)).toMatchObject({ heldBack: { neededMemoryMib: 40 * 1024 } })
        expect(limits).toHaveLength(2)
        expect(environments.has('spare')).toBe(false)
        expect(yield* room.problems).toHaveLength(1)
        expect(yield* room.fitsSpare).toBe(false)
      })
    )
  )

  it.effect('has another slot ask when the claim that held work back brought other work', () =>
    inScope(
      Effect.gen(function* () {
        const { run, host, claimed, environments } = yield* machine
        run('left', checks('left'), 6144)
        run('spare', spare, 200)
        yield* claimed({ workUnit: unit('other'), heldBack: large })

        expect(environments.has('spare')).toBe(false)
        expect(host.woken).toBe(1)
      })
    )
  )

  it.effect('is deleted for an Environment without a claim that fits only without it', () =>
    inScope(
      Effect.gen(function* () {
        const { room, host, run, environments, claimed } = yield* machine
        yield* claimed({ workUnit: unit('first'), expected: sized(6144) })
        host.availableBytes = 16 * gib
        run('spare', spare, 200)
        host.expectedMib = 6 * 1024 + 700
        yield* Effect.timeout(room.reserve(preparation), '1 second')

        expect(environments.has('spare')).toBe(false)
      })
    )
  )

  it.effect('fits only beside what is kept free and what runs, with nothing held back and no memory pressure', () =>
    inScope(
      Effect.gen(function* () {
        const { room, host, claimed } = yield* machine
        expect(yield* room.fitsSpare).toBe(true)

        host.availableBytes = 4.2 * gib
        expect(yield* room.fitsSpare).toBe(true)
        host.availableBytes = 4.1 * gib
        expect(yield* room.fitsSpare).toBe(false)

        host.availableBytes = 10 * gib
        yield* claimed({ workUnit: unit('first'), expected: sized(6144) })
        expect(yield* room.fitsSpare).toBe(false)
        yield* room.finished('lease-first')
        expect(yield* room.fitsSpare).toBe(true)

        host.pressure.memoryThrottled = true
        expect(yield* room.fitsSpare).toBe(false)
        host.pressure.memoryThrottled = false

        yield* claimed({ heldBack: large })
        expect(yield* room.fitsSpare).toBe(false)
        yield* claimed()
        expect(yield* room.fitsSpare).toBe(true)
      })
    )
  )
})

describe('An Environment that starts without a claim', () => {
  /** Whether `work` has its room by now, and a way to end it. */
  const reserving = (
    room: Effect.Success<typeof machine>['room'],
    work: Parameters<Effect.Success<typeof machine>['room']['reserve']>[0]
  ) =>
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      let started = false

      const fiber = yield* Effect.forkChild(
        room.reserve(work).pipe(Effect.andThen(Effect.sync(() => (started = true))), Scope.provide(scope))
      )

      yield* settled

      return {
        started: () => started,
        end: Effect.andThen(Fiber.interrupt(fiber), Scope.close(scope, Exit.void))
      }
    })

  const mergingOf = (workUnitId: string, memoryGib: number) =>
    ({ kind: 'after_merge', workUnitId, repoBindingId: 'repo-1', memoryMib: memoryGib * 1024 }) as const

  it.effect('waits as a preparation while a claim is held back, and starts after it', () =>
    inScope(
      Effect.gen(function* () {
        const { room, claimed } = yield* machine
        yield* claimed({ heldBack: large })
        const waiting = yield* reserving(room, preparation)
        yield* TestClock.adjust('20 seconds')
        yield* settled

        expect(waiting.started()).toBe(false)

        yield* claimed({ workUnit: unit('ahead') })
        yield* settled
        expect(waiting.started()).toBe(false)

        yield* claimed({ workUnit: unit('large'), expected: sized(1024) })
        yield* settled
        expect(waiting.started()).toBe(true)
      })
    )
  )

  it.effect('waits until what Kitman expects it to need fits, and is counted until it ends', () =>
    inScope(
      Effect.gen(function* () {
        const { room, claimed, host, asked } = yield* machine
        host.expectedMib = 12 * 1024
        yield* claimed({ workUnit: unit('first'), expected: sized(6144) })
        const merging = yield* reserving(room, { kind: 'after_merge', workUnitId: 'merged', repoBindingId: 'repo-1' })

        expect(asked).toEqual([{ kind: 'after_merge' }])
        expect(merging.started()).toBe(false)

        yield* room.finished('lease-first')
        yield* settled
        expect(merging.started()).toBe(true)
        expect(yield* claimed()).toBe(Math.floor((20 - 3.2 - 12) * 1024))

        yield* merging.end
        expect(yield* claimed()).toBeUndefined()
      })
    )
  )

  it.effect("counts what an Environment of a claim is given beyond the claim's room, and waits until that fits", () =>
    inScope(
      Effect.gen(function* () {
        const { room, claimed } = yield* machine
        yield* claimed({ workUnit: unit('merged'), expected: sized(6144) })
        const merged = { kind: 'after_merge', workUnitId: 'merged', repoBindingId: 'repo-1' } as const

        const within = yield* reserving(room, { ...merged, memoryMib: 4096 })
        expect(within.started()).toBe(true)
        expect(yield* claimed()).toBe(Math.floor((20 - 3.2 - 6) * 1024))
        yield* within.end

        const doubled = yield* reserving(room, { ...merged, memoryMib: 12 * 1024 })
        expect(doubled.started()).toBe(true)
        expect(yield* claimed()).toBe(Math.floor((20 - 3.2 - 12) * 1024))
        yield* doubled.end

        yield* claimed({ workUnit: unit('other'), expected: sized(1024) })
        const beyond = yield* reserving(room, { ...merged, memoryMib: 18 * 1024 })
        expect(beyond.started()).toBe(false)

        yield* room.finished('lease-other')
        yield* settled
        expect(beyond.started()).toBe(true)
        yield* beyond.end
      })
    )
  )

  it.effect("starts beyond its claim's room, whatever is free, when only its own work runs", () =>
    inScope(
      Effect.gen(function* () {
        const { room, claimed, run } = yield* machine
        yield* claimed({ workUnit: unit('merged'), expected: sized(6144) })
        run('agent', { kind: 'agent', runId: 'run-1', workUnitId: 'merged', repoBindingId: 'repo-1' }, 6144)

        const alone = yield* reserving(room, mergingOf('merged', 28))
        expect(alone.started()).toBe(true)
        expect(yield* claimed()).toBe(0)
      })
    )
  )

  it.effect('starts one after the other when all that hold room wait for more', () =>
    inScope(
      Effect.gen(function* () {
        const { room, claimed, host } = yield* machine
        host.availableBytes = 14 * gib
        yield* claimed({ workUnit: unit('first'), expected: sized(4096) })
        yield* claimed({ workUnit: unit('second'), expected: sized(4096) })

        const first = yield* reserving(room, mergingOf('first', 12))
        expect(first.started()).toBe(false)
        const second = yield* reserving(room, mergingOf('second', 12))
        yield* TestClock.adjust('10 seconds')
        yield* settled
        expect([first.started(), second.started()].filter(Boolean)).toHaveLength(1)

        const [running, waiting, lease] = first.started()
          ? [first, second, 'lease-first']
          : [second, first, 'lease-second']

        yield* TestClock.adjust('30 seconds')
        yield* settled
        expect(waiting.started()).toBe(false)

        yield* running.end
        yield* room.finished(lease)
        yield* settled
        expect(waiting.started()).toBe(true)
      })
    )
  )

  it.effect('does not let unclaimed work bypass memory when all running work waits for more', () =>
    inScope(
      Effect.gen(function* () {
        const { room, claimed, run, environments, host } = yield* machine
        host.totalBytes = 16 * gib
        host.availableBytes = 4 * gib
        host.expectedMib = 12 * 1024
        yield* claimed({ workUnit: unit('first'), expected: sized(4096) })
        run('agent-1', { kind: 'agent', runId: 'run-1', workUnitId: 'first', repoBindingId: 'repo-1' }, 4096)
        run('left', checks('left'), 4096)

        // `first` waits for a larger after-merge while `left` still runs.
        const firstMerge = yield* reserving(room, mergingOf('first', 12))
        expect(firstMerge.started()).toBe(false)

        // `left` exits before `first`'s recheck: now only waiting `first` runs, with 2 GiB free after reserve.
        environments.delete('left')

        // Unclaimed work (preparation, after_merge, command without a claim) must NOT bypass the limit.
        const prep = yield* reserving(room, preparation)
        const unclaimedMerge = yield* reserving(room, mergingOf('unclaimed', 12))

        const unclaimedCommand = yield* reserving(room, {
          kind: 'command',
          workUnitId: 'unclaimed-cmd',
          repoBindingId: 'repo-1',
          memoryMib: 12 * 1024
        })

        expect([prep.started(), unclaimedMerge.started(), unclaimedCommand.started()]).toEqual([false, false, false])

        // Even once `first`'s own after-merge rechecks (or unclaimed work retries), unclaimed work stays blocked.
        yield* TestClock.adjust('10 seconds')
        yield* settled
        expect(firstMerge.started()).toBe(true)
        expect([prep.started(), unclaimedMerge.started(), unclaimedCommand.started()]).toEqual([false, false, false])
      })
    )
  )

  it.effect('waits for another preparation of its repository that runs', () =>
    inScope(
      Effect.gen(function* () {
        const { room, host } = yield* machine
        host.expectedMib = 12 * 1024
        const running = yield* reserving(room, preparation)
        const waiting = yield* reserving(room, preparation)
        yield* TestClock.adjust('10 seconds')
        yield* settled
        expect([running.started(), waiting.started()]).toEqual([true, false])
      })
    )
  )

  it.effect('looks again after 10 seconds, for memory that something else gave back', () =>
    inScope(
      Effect.gen(function* () {
        const { room, run, host } = yield* machine
        run('left', checks('left'), 6144)
        host.availableBytes = 6 * gib
        const waiting = yield* reserving(room, preparation)
        host.availableBytes = 20 * gib
        yield* settled
        expect(waiting.started()).toBe(false)

        yield* TestClock.adjust('10 seconds')
        yield* settled
        expect(waiting.started()).toBe(true)
      })
    )
  )

  it.effect('starts not at all while the host is short of memory, even alone', () =>
    inScope(
      Effect.gen(function* () {
        const { room, host } = yield* machine
        host.pressure.memorySaturated = true
        const waiting = yield* reserving(room, preparation)
        yield* TestClock.adjust('10 seconds')
        yield* settled

        expect(waiting.started()).toBe(false)
      })
    )
  )

  it.effect('gives its room back when it is interrupted while it waits or once it has it', () =>
    inScope(
      Effect.gen(function* () {
        const { room, claimed } = yield* machine
        const first = yield* reserving(room, preparation)
        const second = yield* reserving(room, preparation)
        const third = yield* reserving(room, { ...preparation, repoBindingId: 'repo-2' })

        expect([first.started(), second.started(), third.started()]).toEqual([true, true, false])
        // Two of 6 GiB, though of one repository.
        expect(yield* claimed()).toBe(Math.floor((20 - 3.2 - 12) * 1024))

        for (const { end } of [third, second, first]) yield* end
        expect(yield* claimed()).toBeUndefined()
      })
    )
  )

  it.effect('has the memory of claimed work that turns out to run outside Environments', () =>
    inScope(
      Effect.gen(function* () {
        const { room, claimed, host } = yield* machine
        yield* claimed({ workUnit: unit('first'), expected: sized(16 * 1024) })
        const waiting = yield* reserving(room, preparation)
        expect(waiting.started()).toBe(false)

        yield* room.startsNone('first')
        yield* settled
        expect(waiting.started()).toBe(true)

        yield* room.finished('lease-first')
        expect(host.woken).toBe(0)
      })
    )
  )

  it.effect('has room already when it is part of work that was claimed with some', () =>
    inScope(
      Effect.gen(function* () {
        const { room, claimed, host } = yield* machine
        yield* claimed({ workUnit: unit('first'), expected: sized(16 * 1024) })
        host.expectedMib = 16 * 1024

        const own = yield* reserving(room, { ...preparation, workUnitId: 'first' })
        const other = yield* reserving(room, preparation)
        expect([own.started(), other.started()]).toEqual([true, false])
      })
    )
  )
})

describe('Idle and paused Environments giving way for memory', () => {
  const image = EnvironmentImage.make(`registry.test/environment@sha256:${'0'.repeat(64)}`)

  const setup = Effect.gen(function* () {
    const fake = makeInMemoryEngine()
    const baseEngine = Context.get(yield* Layer.build(fake.layer), Engine)
    const pausedCalls: string[] = []
    const resumedCalls: string[] = []
    const failPause = new Set<string>()
    let beforePause: (id: string) => Effect.Effect<void> = () => Effect.void

    const host = {
      totalBytes: 16 * gib,
      availableBytes: 10 * gib,
      pressure: { memorySaturated: false, memoryThrottled: false, cpuSaturated: false },
      expectedMib: 6144
    }

    const engine = {
      ...baseEngine,
      sample: (id: string) =>
        Effect.gen(function* () {
          const usage = yield* baseEngine.sample(id)
          const env = (yield* baseEngine.list({ runnerId: 'runner-1' })).find(item => item.id === id)

          return env?.state === 'running' ? { ...usage, memoryMib: env.memoryMib ?? usage.memoryMib } : usage
        }),
      pause: (id: string) =>
        Effect.gen(function* () {
          yield* beforePause(id)

          if (failPause.has(id))
            return yield* new EngineRefused({ operation: 'pause an Environment', reason: 'pause failed' })
          const before = (yield* baseEngine.list({ runnerId: 'runner-1' })).find(item => item.id === id)
          yield* baseEngine.pause(id)

          if (before?.state === 'running') {
            pausedCalls.push(id)
            host.availableBytes += (before.memoryMib ?? 0) * 1024 ** 2
          }
        }),
      resume: (id: string) =>
        Effect.gen(function* () {
          const before = (yield* baseEngine.list({ runnerId: 'runner-1' })).find(item => item.id === id)
          yield* baseEngine.resume(id)

          if (before?.state === 'paused') {
            resumedCalls.push(id)
            host.availableBytes = Math.max(0, host.availableBytes - (before.memoryMib ?? 0) * 1024 ** 2)
          }
        })
    }

    let roomRef: EnvironmentRoom | undefined

    const environments = makeCheckEnvironments({
      engine,
      runnerId: 'runner-1',
      noteKey: 'note-key',
      reserve: work => (roomRef === undefined ? Effect.void : roomRef.reserve(work))
    })

    const room = yield* makeEnvironmentRoom({
      engine,
      runnerId: 'runner-1',
      readMemory: () => ({
        totalBytes: host.totalBytes,
        availableBytes: host.availableBytes,
        swapTotalBytes: 0,
        swapFreeBytes: 0
      }),
      pressure: () => host.pressure,
      expectedSize: () => Effect.succeed(sized(host.expectedMib)),
      claimAgain: Effect.void,
      pauseIdle: environments.pauseNextIdle
    })

    roomRef = room

    const startAgent = (workUnitId: string, runId: string, memoryGib = 4) =>
      Effect.gen(function* () {
        const created = yield* engine.create({
          runnerId: 'runner-1',
          work: { kind: 'agent', runId, workUnitId, repoBindingId: 'repo-1' },
          image,
          cpus: 1,
          memory: GiB.make(memoryGib)
        })

        yield* engine.start(created.id)
        host.availableBytes = Math.max(0, host.availableBytes - memoryGib * gib)

        return created.id
      })

    const makeIdle = (workUnitId: string, runId: string, memoryGib = 4) =>
      Effect.scoped(
        Effect.gen(function* () {
          const id = yield* environments.using({ workUnitId, kind: 'agent' }, startAgent(workUnitId, runId, memoryGib))
          yield* environments.tryClaimForRun(runId, id)
          yield* environments.idleForRun(id, { runId, repoBindingId: 'repo-1', hasLogin: false })

          return id
        })
      )

    const makeParked = (workUnitId: string, runId: string, memoryGib = 4) =>
      Effect.scoped(
        Effect.gen(function* () {
          const id = yield* environments.using({ workUnitId, kind: 'agent' }, startAgent(workUnitId, runId, memoryGib))
          yield* environments.park(id)

          return id
        })
      )

    const claimWith = (neededMemoryMib: number, workUnitId = 'next') => {
      const limits: (number | undefined)[] = []

      const answer = room.claiming(
        { pool: 'compute', idempotencyKey: `claim-${workUnitId}`, heldOnly: undefined },
        ({ freeMemoryMib }) =>
          Effect.sync(() => {
            limits.push(freeMemoryMib)

            return {
              answer:
                freeMemoryMib === undefined || neededMemoryMib <= freeMemoryMib
                  ? { workUnit: unit(workUnitId), expected: sized(neededMemoryMib) }
                  : { heldBack: { ...large, workUnitId, neededMemoryMib, freeMemoryMib } },
              sought: true
            }
          })
      )

      return Effect.map(answer, result => ({ result, limits }))
    }

    return {
      engine,
      environments,
      room,
      host,
      pausedCalls,
      resumedCalls,
      failPause,
      setBeforePause: (fn: (id: string) => Effect.Effect<void>) => {
        beforePause = fn
      },
      startAgent,
      makeIdle,
      makeParked,
      claimWith
    }
  })

  it.effect('pauses an idle Environment at once without waiting 2 minutes so a new start fits', () =>
    inScope(
      Effect.gen(function* () {
        const { engine, host, pausedCalls, makeIdle, claimWith } = yield* setup
        // 16 GiB total, 2 GiB kept free. Idle takes 4 GiB, leaving 10 GiB free, wait: set available to 6 GiB before idle.
        host.availableBytes = 6 * gib
        const idle = yield* makeIdle('step-1', 'run-1', 4)
        // Only 2 GiB left (0 GiB above reserve). Pausing idle frees 4 GiB -> 4 GiB free above reserve.
        const { result, limits } = yield* claimWith(4 * 1024, 'step-new')

        expect(result).toMatchObject({ workUnit: { id: 'step-new' } })
        expect(limits).toEqual([0, undefined])
        expect(pausedCalls).toEqual([idle])
        expect(yield* engine.list({ runnerId: 'runner-1' })).toMatchObject([{ id: idle, state: 'paused' }])
      })
    )
  )

  it.effect('pauses the longest-idle Environments first and stops once the start fits', () =>
    inScope(
      Effect.gen(function* () {
        const { engine, host, pausedCalls, makeIdle, claimWith } = yield* setup
        host.availableBytes = 14 * gib
        const oldest = yield* makeIdle('step-1', 'run-1', 4)
        yield* TestClock.adjust('30 seconds')
        const middle = yield* makeIdle('step-2', 'run-2', 4)
        yield* TestClock.adjust('30 seconds')
        const newest = yield* makeIdle('step-3', 'run-3', 4)
        // 2 GiB raw available (0 free above 2 GiB reserve). Pausing oldest gives 4 GiB; middle and newest stay running.
        host.expectedMib = 4 * 1024
        const { result } = yield* claimWith(4 * 1024, 'step-new')

        expect(result).toMatchObject({ workUnit: { id: 'step-new' } })
        expect(pausedCalls).toEqual([oldest])
        const listed = yield* engine.list({ runnerId: 'runner-1' })

        expect(listed.find(item => item.id === oldest)?.state).toBe('paused')
        expect(listed.find(item => item.id === middle)?.state).toBe('running')
        expect(listed.find(item => item.id === newest)?.state).toBe('running')
      })
    )
  )

  it.effect('never pauses an Environment in which a Step works and holds the start back', () =>
    inScope(
      Effect.gen(function* () {
        const { engine, environments, host, pausedCalls, startAgent, claimWith } = yield* setup
        host.availableBytes = 6 * gib
        host.expectedMib = 4 * 1024

        const working = yield* environments.using(
          { workUnitId: 'working', kind: 'agent' },
          startAgent('working', 'run-1', 4)
        )

        const { result } = yield* claimWith(4 * 1024, 'step-new')

        expect(result).toMatchObject({ heldBack: { workUnitId: 'step-new' } })
        expect(pausedCalls).toEqual([])
        expect(yield* engine.list({ runnerId: 'runner-1' })).toMatchObject([{ id: working, state: 'running' }])
      })
    )
  )

  it.effect('tries the next idle Environment when a pause fails, and holds back when none is left', () =>
    inScope(
      Effect.gen(function* () {
        const { engine, host, pausedCalls, failPause, makeIdle, claimWith } = yield* setup
        host.availableBytes = 10 * gib
        host.expectedMib = 4 * 1024
        const first = yield* makeIdle('step-1', 'run-1', 4)
        yield* TestClock.adjust('10 seconds')
        const second = yield* makeIdle('step-2', 'run-2', 4)
        failPause.add(first)

        const { result } = yield* claimWith(4 * 1024, 'step-new')

        expect(result).toMatchObject({ workUnit: { id: 'step-new' } })
        expect(pausedCalls).toEqual([second])

        const listed = yield* engine.list({ runnerId: 'runner-1' })

        expect(listed.find(item => item.id === first)?.state).toBe('running')
        expect(listed.find(item => item.id === second)?.state).toBe('paused')

        // Now only `first` remains running and its pause fails, so the next start is held back.
        host.availableBytes = 2 * gib
        const blocked = yield* claimWith(4 * 1024, 'step-blocked')
        expect(blocked.result).toMatchObject({ heldBack: { workUnitId: 'step-blocked' } })
      })
    )
  )

  it.effect('resumes an idle Environment when a Step is claimed for it while it is being paused', () =>
    inScope(
      Effect.gen(function* () {
        const { engine, environments, host, pausedCalls, resumedCalls, setBeforePause, makeIdle } = yield* setup
        host.availableBytes = 10 * gib
        const idle = yield* makeIdle('step-1', 'run-1', 4)

        const pauseStarted = yield* Deferred.make<void>()
        const allowPause = yield* Deferred.make<void>()
        setBeforePause(id =>
          id === idle
            ? Effect.andThen(Deferred.succeed(pauseStarted, undefined), Deferred.await(allowPause))
            : Effect.void
        )

        const pausing = yield* Effect.forkChild(environments.pauseNextIdle(new Set()))
        yield* Deferred.await(pauseStarted)

        // Claim Step 2 for the same Run while its idle Environment is mid-pause.
        const taking = yield* Effect.forkChild(
          environments.takeForRun({
            runId: 'run-1',
            workUnitId: 'step-2',
            repoBindingId: 'repo-1',
            hasLogin: false
          })
        )

        yield* settled
        yield* Deferred.succeed(allowPause, undefined)

        expect(yield* Fiber.join(pausing)).toBe(idle)
        const taken = yield* Fiber.join(taking)
        expect(taken).toEqual({ id: idle, wasPaused: true })
        expect(pausedCalls).toEqual([idle])
        expect(resumedCalls).toEqual([idle])
        expect(yield* engine.list({ runnerId: 'runner-1' })).toMatchObject([
          { id: idle, state: 'running', work: { workUnitId: 'step-2' } }
        ])
      })
    )
  )

  it.effect('holds back resuming a parked Step without memory until another Environment ends', () =>
    inScope(
      Effect.gen(function* () {
        const { engine, environments, room, host, resumedCalls, startAgent, makeParked } = yield* setup
        host.availableBytes = 8 * gib
        host.expectedMib = 4 * 1024

        // Parked Step takes 4 GiB when resumed; pausing already returned its 4 GiB to availableBytes.
        const parked = yield* makeParked('parked', 'run-parked', 4)

        // Claim `parked` (as carriesOn does) so claimed has its expected memory too.
        yield* room.claiming({ pool: 'compute', idempotencyKey: 'claim-parked', heldOnly: true }, () =>
          Effect.succeed({ answer: { workUnit: unit('parked'), expected: sized(4 * 1024) }, sought: true })
        )

        // Another running Environment uses 4 GiB, leaving only 2 GiB free above the 2 GiB reserve.
        const other = yield* environments.using(
          { workUnitId: 'other', kind: 'agent' },
          startAgent('other', 'run-other', 4)
        )

        yield* room.claiming({ pool: 'compute', idempotencyKey: 'claim-other', heldOnly: true }, () =>
          Effect.succeed({ answer: { workUnit: unit('other'), expected: sized(4 * 1024) }, sought: true })
        )

        const resuming = yield* Effect.forkChild(environments.resumed('parked'))
        yield* settled
        yield* TestClock.adjust('10 seconds')
        yield* settled

        // Still held back and paused while `other` runs.
        expect(resumedCalls).toEqual([])
        expect((yield* engine.list({ runnerId: 'runner-1' })).find(item => item.id === parked)?.state).toBe('paused')

        // Once `other` ends, the parked Step resumes immediately.
        yield* engine.remove(other)
        host.availableBytes += 4 * gib
        yield* room.finished('lease-other')
        yield* settled

        expect(yield* Fiber.join(resuming)).toEqual({ id: parked, isWorking: false })
        expect(resumedCalls).toEqual([parked])
        expect((yield* engine.list({ runnerId: 'runner-1' })).find(item => item.id === parked)?.state).toBe('running')
      })
    )
  )

  it.effect(
    'holds back takeForRun when Step 2 is already in claimed and memory is short, and resumes once memory frees',
    () =>
      inScope(
        Effect.gen(function* () {
          const { engine, environments, room, host, pausedCalls, resumedCalls, startAgent, makeIdle } = yield* setup
          // 16 GiB total, 2 GiB kept free. `idle` (4 GiB, step-1) is paused first, returning its 4 GiB.
          host.availableBytes = 10 * gib
          host.expectedMib = 4 * 1024
          const idle = yield* makeIdle('step-1', 'run-1', 4)
          yield* environments.pauseNextIdle(new Set())
          expect(pausedCalls).toEqual([idle])

          // Step 2 is already recorded in `claimed` (4 GiB).
          yield* room.claiming({ pool: 'compute', idempotencyKey: 'claim-step-2', heldOnly: true }, () =>
            Effect.succeed({ answer: { workUnit: unit('step-2'), expected: sized(4 * 1024) }, sought: true })
          )

          // `other` (working, 5 GiB) leaves only 3 GiB free above the 2 GiB reserve; no idle VM can be paused.
          const other = yield* environments.using(
            { workUnitId: 'other', kind: 'agent' },
            startAgent('other', 'run-other', 5)
          )

          yield* room.claiming({ pool: 'compute', idempotencyKey: 'claim-other', heldOnly: true }, () =>
            Effect.succeed({ answer: { workUnit: unit('other'), expected: sized(5 * 1024) }, sought: true })
          )

          const taking = yield* Effect.forkChild(
            environments.takeForRun({
              runId: 'run-1',
              workUnitId: 'step-2',
              repoBindingId: 'repo-1',
              hasLogin: false
            })
          )

          yield* settled
          yield* TestClock.adjust('10 seconds')
          yield* settled

          // Still held back and paused while `other` holds memory.
          expect(resumedCalls).toEqual([])
          expect((yield* engine.list({ runnerId: 'runner-1' })).find(item => item.id === idle)?.state).toBe('paused')

          // Once `other` ends, Step 2 resumes cleanly without deadlocking against its own claim.
          yield* engine.remove(other)
          host.availableBytes += 5 * gib
          yield* room.finished('lease-other')
          yield* settled

          expect(yield* Fiber.join(taking)).toEqual({ id: idle, wasPaused: true })
          expect(resumedCalls).toEqual([idle])
          expect(yield* engine.list({ runnerId: 'runner-1' })).toMatchObject([
            { id: idle, state: 'running', work: { workUnitId: 'step-2' } }
          ])
        })
      )
  )

  it.effect('resumes takeForRun without double-counting Step 2 against its own claim after an idle VM pauses', () =>
    inScope(
      Effect.gen(function* () {
        const { engine, environments, room, host, pausedCalls, resumedCalls, startAgent, makeIdle } = yield* setup
        // 16 GiB total, 2 GiB kept free. `idle` (4 GiB, step-1) is paused, returning its 4 GiB.
        host.availableBytes = 10 * gib
        host.expectedMib = 4 * 1024
        const idle = yield* makeIdle('step-1', 'run-1', 4)
        yield* environments.pauseNextIdle(new Set())

        // Step 2 is already in `claimed` (4 GiB).
        yield* room.claiming({ pool: 'compute', idempotencyKey: 'claim-step-2', heldOnly: true }, () =>
          Effect.succeed({ answer: { workUnit: unit('step-2'), expected: sized(4 * 1024) }, sought: true })
        )

        // `other` (working, 4 GiB) + `bystander` (idle, 4 GiB) leave 0 GiB free above the 2 GiB reserve.
        // Pausing `bystander` frees 4 GiB — exact fit for Step 2, which would deadlock if Step 2 double-counted.
        yield* environments.using({ workUnitId: 'other', kind: 'agent' }, startAgent('other', 'run-other', 4))
        yield* room.claiming({ pool: 'compute', idempotencyKey: 'claim-other', heldOnly: true }, () =>
          Effect.succeed({ answer: { workUnit: unit('other'), expected: sized(4 * 1024) }, sought: true })
        )
        const bystander = yield* makeIdle('step-bystander', 'run-bystander', 4)

        const taken = yield* environments.takeForRun({
          runId: 'run-1',
          workUnitId: 'step-2',
          repoBindingId: 'repo-1',
          hasLogin: false
        })

        expect(taken).toEqual({ id: idle, wasPaused: true })
        expect(pausedCalls).toEqual([idle, bystander])
        expect(resumedCalls).toEqual([idle])
        const listed = yield* engine.list({ runnerId: 'runner-1' })

        expect(listed.find(item => item.id === idle)).toMatchObject({
          state: 'running',
          work: { workUnitId: 'step-2' }
        })
        expect(listed.find(item => item.id === bystander)?.state).toBe('paused')
      })
    )
  )

  it.effect('resumes takeForRun when Step 2 is already in claimed and is the only work on the host', () =>
    inScope(
      Effect.gen(function* () {
        const { engine, environments, room, host, resumedCalls, makeIdle } = yield* setup
        // 16 GiB total, 2 GiB kept free. `idle` (4 GiB, step-1) is paused, leaving 4 GiB free above reserve.
        host.availableBytes = 6 * gib
        host.expectedMib = 4 * 1024
        const idle = yield* makeIdle('step-1', 'run-1', 4)
        yield* environments.pauseNextIdle(new Set())

        yield* room.claiming({ pool: 'compute', idempotencyKey: 'claim-step-2', heldOnly: true }, () =>
          Effect.succeed({ answer: { workUnit: unit('step-2'), expected: sized(4 * 1024) }, sought: true })
        )

        const taken = yield* environments.takeForRun({
          runId: 'run-1',
          workUnitId: 'step-2',
          repoBindingId: 'repo-1',
          hasLogin: false
        })

        expect(taken).toEqual({ id: idle, wasPaused: true })
        expect(resumedCalls).toEqual([idle])
        expect(yield* engine.list({ runnerId: 'runner-1' })).toMatchObject([
          { id: idle, state: 'running', work: { workUnitId: 'step-2' } }
        ])
      })
    )
  )
})

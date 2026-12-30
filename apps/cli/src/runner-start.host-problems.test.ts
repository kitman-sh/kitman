import { describe, expect, it, vi } from '@effect/vitest'
import { engineRunningHere } from '@kitman/agent-runtime/check-engine.test-support'
import { EngineUnavailable, type EngineValue, EnvironmentImage, GiB } from '@kitman/agent-runtime/environment/engine'
import { EnvironmentImageRelease } from '@kitman/agent-runtime/environment/environment-image'
import type { KvmAccess } from '@kitman/agent-runtime/kvm-host'
import { makeFakeHerdrCore } from '@kitman/agent-runtime/herdr-core-connection.test-support'
import { type RunnerProblemReport } from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'
import * as TestClock from 'effect/testing/TestClock'
import { type OpenRunnerRpc, RunnerDiskSpaceMeter, RunnerHostPressureReader, RunnerKvmDevice } from './commands'
import { RunnerEgressProblem } from './runner-egress'
import { OpenRunnerEngine } from './runner-engine'
import { CliError } from './errors'
import {
  defaultSettings,
  fakeKitman,
  storeRunnerCredential,
  withSettings,
  createRunnerStartWork,
  onCore,
  fakeRunnerRpc,
  heartbeatProblems,
  idleHost,
  personalRunner
} from './runner-start.test-support'
import { cliTest, makeDir, writeText } from './test-support'

const environmentImage = EnvironmentImage.make(`registry.test/environment@sha256:${'0'.repeat(64)}`)

const { work, start, settle } = createRunnerStartWork()

const importKey = crypto.subtle.importKey.bind(crypto.subtle)

const sign = crypto.subtle.sign.bind(crypto.subtle)

vi.spyOn(crypto.subtle, 'importKey').mockImplementation((...args: Parameters<typeof importKey>) =>
  work.during(importKey(...args))
)

vi.spyOn(crypto.subtle, 'sign').mockImplementation((...args) => work.during(sign(...args)))

describe('a Runner whose access to KVM changes while it runs', () => {
  const NamedProblem = Schema.Struct({ code: Schema.String, message: Schema.String })

  const kvmProblems = (problems: readonly unknown[]) =>
    problems.filter(Schema.is(NamedProblem)).filter(problem => problem.code === 'no_kvm')

  for (const { set, settings, usesVm } of [
    { set: 'its sandbox set to vm', settings: { sandbox: 'vm' }, usesVm: true },
    { set: 'its checks alone set to vm', settings: { checkSandbox: 'vm' }, usesVm: true },
    { set: 'neither set to vm', settings: {}, usesVm: false }
  ] as const)
    it.effect(
      usesVm
        ? `with ${set}, reports no_kvm at the next heartbeat after access is lost, and no more once it returns`
        : `with ${set}, reports nothing`,
      () =>
        cliTest(() =>
          Effect.gen(function* () {
            let access: KvmAccess = { kind: 'open' }
            const kitman = fakeKitman(withSettings(() => settings))
            yield* storeRunnerCredential
            const rpc = yield* fakeRunnerRpc(undefined)

            const runner = yield* Effect.forkChild(
              start(kitman.fetch, rpc.open).pipe(
                onCore(makeFakeHerdrCore()),
                // The Runner starts all the same, and still opens the device.
                Effect.provideService(OpenRunnerEngine, () =>
                  Effect.fail(new CliError({ message: 'its files are unreadable' }))
                ),
                Effect.provideService(RunnerKvmDevice, Effect.succeed({ open: Effect.sync(() => access) }))
              )
            )

            /** The no_kvm Problems of the next heartbeat; none is under way once the Runner settled. */
            const next = Effect.gen(function* () {
              const seen = heartbeatProblems(kitman.calls).length

              for (let seconds = 0; seconds <= 60; seconds += 1) {
                yield* settle
                const reported = heartbeatProblems(kitman.calls)[seen]

                if (reported !== undefined) return kvmProblems(reported)
                yield* TestClock.adjust('1 second')
              }

              return yield* Effect.die('no heartbeat came')
            })

            // The one it starts with, then one of its replica's.
            yield* next
            yield* next
            yield* settle
            const before = heartbeatProblems(kitman.calls).flatMap(kvmProblems)
            access = { kind: 'refused', holder: { owner: 'root', group: 'kvm', mode: '0660' } }
            const lost = yield* next
            yield* settle
            access = { kind: 'open' }
            const returned = yield* next
            yield* Fiber.interrupt(runner)

            expect(before).toEqual([])
            expect(lost).toEqual(
              usesVm ? [expect.objectContaining({ message: expect.stringContaining('no longer') })] : []
            )
            expect(returned).toEqual([])
          })
        )
    )
})

describe('a Runner whose Egress stops', () => {
  it.effect('reports egress_down and its fix, starts no Environment, and goes on once it is back', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const egressDown: RunnerProblemReport = {
          code: 'egress_down',
          message: 'Egress does not run.',
          fix: 'Restart it with `systemctl --user restart kitman-egress-runner-1.service`.'
        }

        let problem: RunnerProblemReport | undefined = egressDown
        const kitman = fakeKitman(withSettings(() => ({ checkSandbox: 'vm' })))
        yield* storeRunnerCredential
        const rpc = yield* fakeRunnerRpc(undefined)
        const here = yield* engineRunningHere()
        const claimed: { readonly pool: string; readonly checks: boolean }[] = []
        let created = 0
        let forgot = 0

        const open: (typeof OpenRunnerRpc)['Service'] = () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            claim: ({ pool, withoutChecks }) =>
              Effect.as(
                Effect.sync(() => claimed.push({ pool, checks: withoutChecks !== true })),
                {}
              )
          }))

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, open).pipe(
            onCore(makeFakeHerdrCore()),
            Effect.provideService(RunnerHostPressureReader, idleHost),
            Effect.provideService(OpenRunnerEngine, () =>
              Effect.succeed({
                ...here.engine,
                forgetLeftPolicies: Effect.sync(() => void (forgot += 1)),
                create: spec =>
                  Effect.suspend(() => {
                    created += 1

                    return here.engine.create(spec)
                  })
              })
            ),
            Effect.provideService(RunnerEgressProblem, () => Effect.sync(() => problem)),
            Effect.provideService(EnvironmentImageRelease, environmentImage),
            Effect.provideService(
              RunnerKvmDevice,
              Effect.succeed({ open: Effect.succeed<KvmAccess>({ kind: 'open' }) })
            )
          )
        )

        const ProblemOf = Schema.Struct({ code: Schema.String, message: Schema.String, fix: Schema.String })

        /** Its last heartbeat after two minutes, and the claims it sent and the Environments made in the last. */
        const later = Effect.gen(function* () {
          for (let seconds = 0; seconds < 120; seconds += 1) {
            if (seconds === 60) {
              claimed.length = 0
              created = 0
            }

            yield* settle
            yield* TestClock.adjust('1 second')
          }

          const beat = kitman.calls.findLast(({ route }) => route === 'POST /v1/runners/runner-1/heartbeat')?.body
          const problems = heartbeatProblems(kitman.calls).at(-1) ?? []

          return { beat, problems: problems.filter(Schema.is(ProblemOf)), claims: claimed.slice(), created }
        })

        const down = yield* later
        const forgotWhileDown = forgot
        problem = undefined
        const back = yield* later
        problem = egressDown
        const downAgain = yield* later
        yield* Fiber.interrupt(runner)

        for (const { beat, problems, claims, created: environments } of [down, downAgain]) {
          expect(problems).toEqual([egressDown])
          // Steps and deploys go on; a claim that takes checks, measures or other commands is never sent.
          expect(new Set(claims.map(({ pool }) => pool))).toEqual(new Set(['io', 'compute']))
          expect(claims.filter(({ checks }) => checks)).toEqual([])
          expect(environments).toBe(0)
          // Its checks wait, rather than run in another sandbox.
          expect(beat).toMatchObject({ appliedSettings: { checkSandbox: 'vm' } })
        }

        expect(back.problems).toEqual([])
        expect(back.claims).toContainEqual({ pool: 'compute', checks: true })
        expect(back.claims.filter(({ checks }) => !checks)).toEqual([])
        expect(forgot).toBe(forgotWhileDown + 1)
        // The Environment every start tries.
        expect(here.removed).toHaveLength(1)
      })
    )
  )
})

describe('a Runner set to vm whose test VM does not start', () => {
  const egressDown: RunnerProblemReport = { code: 'egress_down', message: 'Egress does not run.', fix: 'Restart it.' }

  /** Starts one with `create` in place of its Engine's own. */
  const starting = Effect.fnUntraced(function* (
    create: EngineValue['create'],
    egress: () => RunnerProblemReport | undefined = () => undefined
  ) {
    const kitman = fakeKitman(withSettings(() => ({ checkSandbox: 'vm' })))
    yield* storeRunnerCredential
    const rpc = yield* fakeRunnerRpc(undefined)
    const here = yield* engineRunningHere()
    const claims = { withChecks: 0 }

    const open: (typeof OpenRunnerRpc)['Service'] = () =>
      Effect.map(rpc.open(), client => ({
        ...client,
        claim: ({ pool, withoutChecks }) =>
          Effect.sync(() => {
            if (pool === 'compute' && withoutChecks !== true) claims.withChecks += 1

            return {}
          })
      }))

    const runner = yield* Effect.forkChild(
      start(kitman.fetch, open).pipe(
        onCore(makeFakeHerdrCore()),
        Effect.provideService(RunnerHostPressureReader, idleHost),
        Effect.provideService(OpenRunnerEngine, () => Effect.succeed({ ...here.engine, create })),
        Effect.provideService(RunnerEgressProblem, () => Effect.sync(egress)),
        Effect.provideService(EnvironmentImageRelease, environmentImage),
        Effect.provideService(RunnerKvmDevice, Effect.succeed({ open: Effect.succeed<KvmAccess>({ kind: 'open' }) }))
      )
    )

    return { kitman, claims, runner }
  })

  const wait = (seconds: number) =>
    Effect.gen(function* () {
      for (let passed = 0; passed < seconds; passed += 1) {
        yield* settle
        yield* TestClock.adjust('1 second')
      }

      yield* settle
    })

  it.effect('tries it once as it starts, and reports no_kvm at every heartbeat', () =>
    cliTest(() =>
      Effect.gen(function* () {
        let tried = 0

        const { kitman, runner } = yield* starting(() =>
          Effect.suspend(() => {
            tried += 1

            return Effect.fail(new EngineUnavailable({ reason: 'it is stopped' }))
          })
        )

        yield* wait(120)
        yield* Fiber.interrupt(runner)

        const codes = heartbeatProblems(kitman.calls).map(problems =>
          problems.filter(Schema.is(Schema.Struct({ code: Schema.String }))).map(({ code }) => code)
        )

        expect(tried).toBe(1)
        expect(codes.length).toBeGreaterThan(1)
        expect(codes.filter(reported => !reported.includes('no_kvm'))).toEqual([])
      })
    )
  )

  it.effect('claims checks for its other sandbox at once when the VM it tries after Egress returns fails', () =>
    cliTest(() =>
      Effect.gen(function* () {
        let egress: RunnerProblemReport | undefined = egressDown
        const trying = yield* Deferred.make<void>()
        const fails = yield* Deferred.make<void>()

        const { claims, runner } = yield* starting(
          () =>
            Deferred.succeed(trying, undefined).pipe(
              Effect.andThen(Deferred.await(fails)),
              Effect.andThen(Effect.fail(new EngineUnavailable({ reason: 'it is stopped' })))
            ),
          () => egress
        )

        yield* wait(60)
        egress = undefined

        for (let seconds = 0; seconds < 120 && !(yield* Deferred.isDone(trying)); seconds += 1) yield* wait(1)
        expect(yield* Deferred.isDone(trying)).toBe(true)
        expect(claims.withChecks).toBe(0)

        yield* Deferred.succeed(fails, undefined)
        // It opens the KVM device for two seconds more; no other claim is due that soon.
        yield* wait(3)
        yield* Fiber.interrupt(runner)

        expect(claims.withChecks).toBeGreaterThan(0)
      })
    )
  )
})

describe('a Runner with too little memory for the first check in line', () => {
  it.effect('names in its heartbeat the work held back, what it needs and what is free, until it fits', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const kitman = fakeKitman(withSettings(() => ({ checkSandbox: 'vm' })))
        yield* storeRunnerCredential
        const rpc = yield* fakeRunnerRpc(undefined)
        const here = yield* engineRunningHere()

        const { id } = yield* here.engine.create({
          runnerId: 'runner-1',
          work: { kind: 'check', runId: 'run-1', workUnitId: 'unit-1', repoBindingId: undefined },
          image: environmentImage,
          cpus: 1,
          memory: GiB.make(1)
        })

        yield* here.engine.start(id)

        const limits: (number | undefined)[] = []
        const carriedOn: (readonly string[] | undefined)[] = []

        const open: (typeof OpenRunnerRpc)['Service'] = () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            claim: ({ pool, freeMemoryMib, carriesOn }) =>
              Effect.sync(() => {
                if (pool !== 'compute') return {}
                limits.push(freeMemoryMib)
                carriedOn.push(carriesOn)

                return freeMemoryMib === undefined || freeMemoryMib >= 40 * 1024
                  ? {}
                  : {
                      heldBack: {
                        workUnitId: 'unit-2',
                        runId: 'run-2',
                        step: 'verify',
                        neededMemoryMib: 40 * 1024,
                        freeMemoryMib
                      }
                    }
              }),
            expectedSize: () => Effect.succeed({ memoryMib: 6144, cores: 3, durationMillis: 60_000 }),
            workUnitHolds: ids => Effect.succeed(ids.map(workUnitId => ({ workUnitId, state: 'held' as const })))
          }))

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, open).pipe(
            onCore(makeFakeHerdrCore()),
            Effect.provideService(RunnerHostPressureReader, idleHost),
            Effect.provideService(OpenRunnerEngine, () => Effect.succeed(here.engine)),
            Effect.provideService(RunnerEgressProblem, () => Effect.undefined),
            Effect.provideService(EnvironmentImageRelease, environmentImage),
            Effect.provideService(
              RunnerKvmDevice,
              Effect.succeed({ open: Effect.succeed<KvmAccess>({ kind: 'open' }) })
            )
          )
        )

        const Short = Schema.Struct({
          code: Schema.Literal('memory_short'),
          message: Schema.String,
          reading: Schema.String
        })

        /** What its last heartbeat after a minute says is short. */
        const later = Effect.gen(function* () {
          for (let seconds = 0; seconds < 60; seconds += 1) {
            yield* settle
            yield* TestClock.adjust('1 second')
          }

          return (heartbeatProblems(kitman.calls).at(-1) ?? []).filter(Schema.is(Short))
        })

        const short = yield* later
        const limited = limits.at(-1)
        const carries = carriedOn.at(-1)
        yield* here.engine.remove(id)
        const over = yield* later
        yield* Fiber.interrupt(runner)

        // 40 GiB available, less the 6.4 kept free of 64, less the 6 the check that runs may still take.
        expect(limited).toBeGreaterThanOrEqual(27.6 * 1024 - 1)
        expect(limited).toBeLessThan(33.6 * 1024)
        // An earlier process left its Environment, so claiming its check again starts none.
        expect(carries).toEqual(['unit-1'])
        expect(carriedOn.at(-1)).toBeUndefined()
        expect(short).toMatchObject([
          {
            message: expect.stringMatching(
              /Step "verify" of Run run-2 .*need 40 GiB of memory, and [\d.]+ GiB is free/u
            ),
            reading: expect.stringMatching(/^40 GiB needed, [\d.]+ GiB free$/u)
          }
        ])
        expect(limits.at(-1)).toBeUndefined()
        expect(over).toEqual([])
      })
    )
  )
})

describe('a Runner whose disk Environments fill', () => {
  const gib = 1024 ** 3

  const onDisk = (
    kitman: ReturnType<typeof fakeKitman>,
    disk: { availableGib: number },
    open: (typeof OpenRunnerRpc)['Service'],
    engine: EngineValue
  ) =>
    start(kitman.fetch, open).pipe(
      onCore(makeFakeHerdrCore()),
      Effect.provideService(RunnerHostPressureReader, idleHost),
      Effect.provideService(OpenRunnerEngine, () => Effect.succeed(engine)),
      Effect.provideService(RunnerEgressProblem, () => Effect.undefined),
      Effect.provideService(EnvironmentImageRelease, environmentImage),
      Effect.provideService(RunnerKvmDevice, Effect.succeed({ open: Effect.succeed<KvmAccess>({ kind: 'open' }) })),
      Effect.provideService(
        RunnerDiskSpaceMeter,
        // Only the Engine's own directory is on this disk.
        Effect.succeed(paths =>
          Effect.sync(() =>
            paths.some(path => path.endsWith('/engines/runner-1'))
              ? [{ paths, size: 100 * gib, available: disk.availableGib * gib }]
              : []
          )
        )
      )
    )

  const lastBeat = (kitman: ReturnType<typeof fakeKitman>) =>
    kitman.calls.findLast(({ route }) => route === 'POST /v1/runners/runner-1/heartbeat')?.body

  const pass = (seconds: number) =>
    Effect.gen(function* () {
      for (let passed = 0; passed < seconds; passed += 1) {
        yield* settle
        yield* TestClock.adjust('1 second')
      }
    })

  it.effect('claims nothing for an Environment and reports disk_nearly_full until room returns', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const snapshots = `${home}/.kitman/runner/data/engines/runner-1/snapshots/workspace-1`
        yield* makeDir(`${snapshots}/repo-1/snapshot-1`, { recursive: true })
        yield* writeText(`${snapshots}/repo-1/snapshot-1/about.json`, '{}')
        yield* fs.utimes(`${snapshots}/repo-1/snapshot-1`, 0, 0)
        yield* TestClock.setTime(60 * 60 * 1000)

        const kitman = fakeKitman(withSettings(() => ({ checkSandbox: 'vm' })))
        yield* storeRunnerCredential
        const rpc = yield* fakeRunnerRpc(undefined)
        const here = yield* engineRunningHere()
        const disk = { availableGib: 12 }
        const claims: { readonly checks: boolean }[] = []

        const open: (typeof OpenRunnerRpc)['Service'] = () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            claim: ({ withoutChecks }) =>
              Effect.as(
                Effect.sync(() => void claims.push({ checks: withoutChecks !== true })),
                {}
              )
          }))

        const runner = yield* Effect.forkChild(onDisk(kitman, disk, open, here.engine))

        /** What its last heartbeat reported of the disk, and whether it claimed checks in the last minute. */
        const later = Effect.gen(function* () {
          yield* pass(60)
          claims.length = 0
          yield* pass(60)

          return {
            problems: (heartbeatProblems(kitman.calls).at(-1) ?? []).filter(
              Schema.is(Schema.Struct({ code: Schema.Literal('disk_nearly_full'), message: Schema.String }))
            ),
            claims: claims.length,
            claimsChecks: claims.some(({ checks }) => checks)
          }
        })

        yield* pass(60)
        // Not even before its first look at the disk.
        expect(claims.filter(({ checks }) => checks)).toEqual([])

        const full = yield* later
        const deleted = !(yield* fs.exists(`${snapshots}/repo-1/snapshot-1`))
        disk.availableGib = 60
        const roomy = yield* later
        disk.availableGib = 12
        const fullAgain = yield* later
        yield* Fiber.interrupt(runner)

        expect(deleted).toBe(true)
        expect(full.problems).toEqual([
          expect.objectContaining({ message: expect.stringContaining('It deleted 1 snapshot.') })
        ])
        expect(full.claims).toBeGreaterThan(0)
        expect(full.claimsChecks).toBe(false)
        expect(roomy).toMatchObject({ problems: [], claimsChecks: true })
        expect(fullAgain).toMatchObject({
          problems: [expect.objectContaining({ message: expect.stringContaining('12.0 GiB free of 100.0 GiB') })],
          claimsChecks: false
        })
      })
    )
  )

  it.effect('reports its budget, and another in the heartbeat after environmentDiskGib is set', () =>
    cliTest(() =>
      Effect.gen(function* () {
        let settings: Partial<typeof defaultSettings> = {}
        const kitman = fakeKitman((route, nth) => withSettings(() => settings)(route, nth))
        yield* storeRunnerCredential
        const rpc = yield* fakeRunnerRpc(undefined)
        const here = yield* engineRunningHere()
        const runner = yield* Effect.forkChild(onDisk(kitman, { availableGib: 60 }, rpc.open, here.engine))

        /** The heartbeat after `count` more. */
        const beatAfter = (count: number) =>
          Effect.gen(function* () {
            const seen = heartbeatProblems(kitman.calls).length

            while (heartbeatProblems(kitman.calls).length < seen + count) yield* pass(1)
            yield* settle

            return lastBeat(kitman)
          })

        yield* beatAfter(3)
        expect(lastBeat(kitman)).toMatchObject({ appliedSettings: { environmentDiskGib: 33.33 } })

        settings = { environmentDiskGib: 50 }
        // The first hears of it, and the next applies it.
        expect(yield* beatAfter(2)).toMatchObject({ appliedSettings: { environmentDiskGib: 50 } })

        settings = { environmentDiskGib: 4000 }
        expect(yield* beatAfter(2)).toMatchObject({ appliedSettings: { environmentDiskGib: 100 } })
        yield* Fiber.interrupt(runner)
      })
    )
  )

  it.effect('reports no budget to a control plane from before the setting, which would refuse it', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const { environmentDiskGib: _, ...before } = defaultSettings

        const kitman = fakeKitman(route =>
          route === 'POST /v1/runners/runner-1/heartbeat'
            ? Response.json({ ...personalRunner, settings: before })
            : undefined
        )

        yield* storeRunnerCredential
        const rpc = yield* fakeRunnerRpc(undefined)
        const here = yield* engineRunningHere()
        const runner = yield* Effect.forkChild(onDisk(kitman, { availableGib: 60 }, rpc.open, here.engine))
        yield* pass(60)
        yield* Fiber.interrupt(runner)

        expect(heartbeatProblems(kitman.calls).length).toBeGreaterThan(2)
        expect(kitman.calls.map(({ body }) => encodeUnknownJsonStringSync(body ?? {})).join('')).not.toContain(
          'environmentDiskGib'
        )
      })
    )
  )
})

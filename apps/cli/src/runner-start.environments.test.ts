import { describe, expect, it, vi } from '@effect/vitest'
import { makeCheckEnvironments } from '@kitman/agent-runtime/check-environments'
import { engineRunningHere } from '@kitman/agent-runtime/check-engine.test-support'
import {
  checkedOrigin,
  checkedWork,
  declaringCommands,
  syncWork
} from '@kitman/agent-runtime/checked-origin.test-support'
import { runCommand } from '@kitman/agent-runtime/command'
import { type EngineValue, EnvironmentImage, GiB } from '@kitman/agent-runtime/environment/engine'
import { engineFiles } from '@kitman/agent-runtime/environment/engine-files'
import { EngineRelease } from '@kitman/agent-runtime/environment/engine-release'
import { EnvironmentImageRelease } from '@kitman/agent-runtime/environment/environment-image'
import { KitmanProgram } from '@kitman/agent-runtime/environment/harnesses'
import type { KvmAccess } from '@kitman/agent-runtime/kvm-host'
import { makeFakeHerdrCore } from '@kitman/agent-runtime/herdr-core-connection.test-support'
import { programEngine } from '@kitman/agent-runtime/program-environments.test-support'
import type { KitWorkUnit } from '@kitman/agent-runtime/program-process'
import { verificationExecutor } from '@kitman/agent-runtime/verification-executor'
import { type ReportedEnvironmentEnd, type RunnerProblemReport, type WorkUnit } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { type RunnerRpcClient } from '@kitman/live/rpc/runner-client'
import * as DateTime from 'effect/DateTime'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'
import * as TestClock from 'effect/testing/TestClock'
import { type OpenRunnerRpc, RunnerDiskSpaceMeter, RunnerHostPressureReader, RunnerKvmDevice } from './commands'
import { NetworkHostsChanged, RunnerRpcError } from '@kitman/live/rpc/runner'
import { RunnerEgressProblem } from './runner-egress'
import { OpenRunnerEngine } from './runner-engine'
import { CliError } from './errors'
import { ServiceManager } from './init'
import {
  apiUrl,
  defaultSettings,
  fakeKitman,
  idleRunnerRpc,
  storeRunnerCredential,
  withSettings,
  createRunnerStartWork,
  onCore,
  verification,
  fakeRunnerRpc,
  heartbeatProblems,
  idleHost,
  personalRunner
} from './runner-start.test-support'
import { cliTest, fakeServiceManager, makeDir, writeText } from './test-support'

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

describe('a Runner whose Engine waits for an update', () => {
  const ServicesUpdate = Schema.Struct({ servicesUpdate: Schema.Struct({ runIds: Schema.Array(Schema.String) }) })

  it.effect('says what it waits for, claims no checks after a day, and does again once no Environment runs', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const engine = `${home}/.kitman/runner/data/engines/runner-1`
        const units = `${home}/.config/systemd/user`
        const heartbeatRoute = 'POST /v1/runners/runner-1/heartbeat'
        yield* makeDir(units, { recursive: true })
        yield* makeDir(`${engine}/versions/2.0.0`, { recursive: true })
        yield* writeText(`${engine}/versions/2.0.0/smolvm`, '')
        yield* writeText(`${engine}/update-waits-since`, '1969-12-30T00:00:00.000Z')
        yield* writeText(
          `${units}/kitman-engine-runner-1.service`,
          `[Service]\nExecStart=${engine}/versions/1.0.0/smolvm serve --guest-rollout-port 20001\nWorkingDirectory=${engine}\n`
        )
        yield* writeText(`${units}/kitman-egress-runner-1.service`, '[Service]\n')

        let refuses = true
        const settings = withSettings(() => ({ checkSandbox: 'vm' }))

        const kitman: ReturnType<typeof fakeKitman> = fakeKitman((route, nth) => {
          const { body } = kitman.calls.filter(call => call.route === route)[nth - 1] ?? {}

          // As a Kitman from before the report does.
          return route === heartbeatRoute && refuses && Schema.is(ServicesUpdate)(body)
            ? new Response('unexpected servicesUpdate', { status: 400 })
            : settings(route, nth)
        })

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

        const claimed: { readonly checks: boolean; readonly carriesOn?: readonly string[] | undefined }[] = []

        const open: (typeof OpenRunnerRpc)['Service'] = () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            claim: ({ withoutChecks, carriesOn }) =>
              Effect.as(
                Effect.sync(() => void claimed.push({ checks: withoutChecks !== true, carriesOn })),
                {}
              ),
            workUnitHolds: ids => Effect.succeed(ids.map(workUnitId => ({ workUnitId, state: 'held' as const })))
          }))

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, open).pipe(
            onCore(makeFakeHerdrCore()),
            Effect.provideService(ServiceManager, fakeServiceManager('linux').manager),
            Effect.provideService(EngineRelease, {
              version: '2.0.0',
              archives: { [process.arch]: { url: '', sha256: '' } }
            }),
            Effect.provideService(OpenRunnerEngine, () => Effect.succeed(here.engine)),
            Effect.provideService(RunnerHostPressureReader, idleHost),
            Effect.provideService(RunnerEgressProblem, () => Effect.undefined),
            Effect.provideService(EnvironmentImageRelease, environmentImage),
            Effect.provideService(
              RunnerKvmDevice,
              Effect.succeed({ open: Effect.succeed<KvmAccess>({ kind: 'open' }) })
            )
          )
        )

        /** What it sent in the second of two minutes. */
        const later = Effect.gen(function* () {
          let from = 0

          for (let seconds = 0; seconds < 120; seconds += 1) {
            if (seconds === 60) {
              claimed.length = 0
              from = kitman.calls.length
            }

            yield* settle
            yield* TestClock.adjust('1 second')
          }

          return {
            claims: claimed.slice(),
            heartbeats: kitman.calls.slice(from).flatMap(({ route, body }) => (route === heartbeatRoute ? [body] : []))
          }
        })

        const refused = yield* later
        refuses = false
        const waiting = yield* later
        yield* here.engine.remove(id)
        yield* later
        const over = yield* later
        yield* Fiber.interrupt(runner)

        expect(refused.heartbeats.filter(body => !Schema.is(ServicesUpdate)(body)).length).toBeGreaterThan(0)

        for (const { claims, heartbeats } of [refused, waiting]) {
          expect(claims.length).toBeGreaterThan(0)
          // The checks that run on here, left by an earlier process, are what the update waits for.
          expect(claims.filter(({ checks, carriesOn }) => checks || carriesOn?.join() !== 'unit-1')).toEqual([])
          expect(heartbeats).toContainEqual(
            expect.objectContaining({
              servicesUpdate: {
                engine: '2.0.0',
                since: '1969-12-30T00:00:00.000Z',
                claimsUntil: '1969-12-31T00:00:00.000Z',
                runIds: ['run-1']
              }
            })
          )
        }

        expect(waiting.heartbeats.every(Schema.is(ServicesUpdate))).toBe(true)
        expect(over.claims.length).toBeGreaterThan(0)
        expect(over.claims.filter(({ checks, carriesOn }) => !checks || carriesOn !== undefined)).toEqual([])
        expect(over.heartbeats.some(Schema.is(ServicesUpdate))).toBe(false)
        // Nothing started the new Engine here, so none answered.
        expect(over.heartbeats.at(-1)).toMatchObject({
          problems: [{ code: 'update_failed', message: expect.stringContaining('Updating the Engine to 2.0.0 failed') }]
        })
      })
    )
  )
})

describe('a shared Runner set to vm, on a machine without srt and docker', () => {
  const InVm = Schema.Struct({ appliedSettings: Schema.Struct({ programsInVm: Schema.Literal(true) }) })

  const orchestration = (id: string, digest: string): KitWorkUnit => ({
    kind: 'orchestration',
    id,
    runId: `run-${id}`,
    teamId: 'team-1',
    loopDigest: digest,
    storageOrigin: 'https://storage.kitman.test',
    network: { hosts: [] },
    input: {},
    granted: [],
    lease: { ...verification(id, 'io-1').lease, leaseId: `lease-${id}` },
    journal: { activities: {}, deferreds: {} },
    program: { loopId: 'loop', credential: 'credential' }
  })

  it.effect(
    'runs each Loop program in an Environment of its own, keeps a spare for the next, and none while Egress is down',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const bundle = 'console.log("a Loop ran")'
          const digest = digestSha256(bundle, 'hex')
          const { engine, made, memory } = yield* programEngine({ directory: `${home}/engine` })
          let problem: RunnerProblemReport | undefined
          const withPrograms: boolean[] = []
          const queued: WorkUnit[] = []
          const settled: string[] = []
          const settings = withSettings(() => ({ sandbox: 'vm' }), { ownership: { kind: 'team', teamId: 'team-1' } })
          let refuses = true

          const kitman: ReturnType<typeof fakeKitman> = fakeKitman((route, nth) => {
            const { body } = kitman.calls.filter(call => call.route === route)[nth - 1] ?? {}

            // As a Kitman from before the report does.
            return refuses && Schema.is(InVm)(body)
              ? new Response('unexpected programsInVm', { status: 400 })
              : settings(route, nth)
          })

          const saysInVm = () =>
            Schema.is(InVm)(kitman.calls.findLast(({ route }) => route === 'POST /v1/runners/runner-1/heartbeat')?.body)

          yield* writeText(`${home}/kitman-program`, 'kitman')
          yield* storeRunnerCredential
          const rpc = yield* fakeRunnerRpc(undefined)

          const open: (typeof OpenRunnerRpc)['Service'] = () =>
            Effect.map(rpc.open(), client => ({
              ...client,
              bundle: () => Effect.succeed({ bundle }),
              claim: ({ pool, withoutPrograms }) =>
                Effect.gen(function* () {
                  if (pool !== 'io') return yield* Effect.never
                  withPrograms.push(withoutPrograms !== true)
                  yield* Effect.sleep('50 millis')
                  const workUnit = withoutPrograms === true ? undefined : queued.shift()

                  return workUnit === undefined ? {} : { workUnit }
                }),
              reportEnvironments: ({ ends }) =>
                Effect.sync(() => void settled.push(...ends.map(({ workUnitId, end }) => `${workUnitId} ${end}`)))
            }))

          const runner = yield* Effect.forkChild(
            start(kitman.fetch, open, () => Effect.succeed(false)).pipe(
              onCore(makeFakeHerdrCore()),
              Effect.provideService(RunnerHostPressureReader, idleHost),
              Effect.provideService(OpenRunnerEngine, () => Effect.succeed(engine)),
              Effect.provideService(RunnerEgressProblem, () => Effect.sync(() => problem)),
              Effect.provideService(EnvironmentImageRelease, environmentImage),
              Effect.provideService(KitmanProgram, `${home}/kitman-program`),
              Effect.provideService(
                RunnerKvmDevice,
                Effect.succeed({ open: Effect.succeed<KvmAccess>({ kind: 'open' }) })
              )
            )
          )

          const until = <E>(check: Effect.Effect<boolean, E>) =>
            Effect.gen(function* () {
              for (let seconds = 0; seconds < 300; seconds += 1) {
                if (yield* check) return
                yield* settle
                yield* TestClock.adjust('1 second')
              }

              return yield* Effect.die('it did not come to that')
            })

          const lists = (...kinds: readonly string[]) =>
            until(
              Effect.map(
                engine.list({}),
                found =>
                  found.every(({ state }) => state === 'running') &&
                  found.map(({ work: { kind } }) => kind).join() === kinds.join()
              )
            )

          yield* lists('spare')
          expect(saysInVm()).toBe(false)
          refuses = false
          yield* until(Effect.sync(saysInVm))
          const [spare] = yield* engine.list({})
          queued.push(orchestration('first', digest))
          yield* until(Effect.sync(() => memory.ran.length === 1))
          queued.push(orchestration('second', digest))
          yield* until(Effect.sync(() => memory.ran.length === 2))

          expect(memory.ran[0]?.environment).toBe(spare?.id)
          expect(memory.ran[1]?.environment).not.toBe(spare?.id)
          yield* lists('spare')
          expect(
            made.filter(({ work }) => work.kind !== 'other').every(({ cpus, memory: gib }) => cpus === 1 && gib === 1)
          ).toBe(true)

          problem = { code: 'egress_down', message: 'Egress does not run.', fix: 'Restart it.' }
          yield* lists()
          withPrograms.length = 0
          yield* until(Effect.sync(() => withPrograms.length > 2))
          expect(withPrograms).not.toContain(true)
          expect(settled).toEqual(['first ended', 'second ended'])

          problem = undefined
          yield* lists('spare')
          yield* Fiber.interrupt(runner)
          expect(yield* engine.list({})).toEqual([])
        })
      ),
    60_000
  )
})

describe('a Runner whose checks run in vm', () => {
  const originIn = (home: string) =>
    Effect.gen(function* () {
      const origin = `${home}/origin`
      yield* makeDir(origin)

      const git = (...args: readonly string[]) =>
        runCommand('git', ['-C', origin, '-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', ...args])

      yield* git('init', '--quiet', '--initial-branch', 'main')
      yield* git('commit', '--quiet', '--allow-empty', '-m', 'main')

      return origin
    })

  const checkedAt = (origin: string, id: string, command: string) => {
    const unit = verification(id, 'compute-1')

    return {
      ...unit,
      repoBinding: { ...unit.repoBinding, repositoryUrl: origin },
      checks: [{ name: id, command }]
    }
  }

  const startInVm = (engine: EngineValue, open: (typeof OpenRunnerRpc)['Service']) =>
    start(fakeKitman(withSettings(() => ({ checkSandbox: 'vm' }))).fetch, open).pipe(
      onCore(makeFakeHerdrCore()),
      Effect.provideService(RunnerHostPressureReader, idleHost),
      Effect.provideService(OpenRunnerEngine, () => Effect.succeed(engine)),
      Effect.provideService(RunnerEgressProblem, () => Effect.undefined),
      Effect.provideService(EnvironmentImageRelease, environmentImage),
      Effect.provideService(RunnerKvmDevice, Effect.succeed({ open: Effect.succeed<KvmAccess>({ kind: 'open' }) }))
    )

  type Client = Effect.Success<ReturnType<(typeof OpenRunnerRpc)['Service']>>

  /** Starts one on `engine` that claims what `queued` gives a slot, and gives what it first completes and releases. */
  const runnerInVm = (
    engine: EngineValue,
    queued: (capacitySlot: string) => WorkUnit | undefined,
    answers: Partial<Client> = {}
  ) =>
    Effect.gen(function* () {
      yield* storeRunnerCredential
      const rpc = yield* fakeRunnerRpc(undefined)
      const completed = yield* Deferred.make<Parameters<RunnerRpcClient['complete']>[0]>()
      const released = yield* Deferred.make<Parameters<RunnerRpcClient['release']>[0]>()

      const open: (typeof OpenRunnerRpc)['Service'] = () =>
        Effect.map(rpc.open(), client => ({
          ...client,
          claim: ({ capacitySlot }) =>
            Effect.suspend(() => {
              const workUnit = queued(capacitySlot)

              return workUnit === undefined ? Effect.never : Effect.succeed({ workUnit })
            }),
          holdConstraints: () => Effect.succeed({ added: [] }),
          knownEvidence: () => Effect.succeed([]),
          createRunFile: () => Effect.fail(new RunnerRpcError({ code: 'refused', message: 'no files', status: 409 })),
          complete: completion => Effect.asVoid(Deferred.succeed(completed, completion)),
          release: input => Effect.asVoid(Deferred.succeed(released, input)),
          ...answers
        }))

      const runner = yield* Effect.forkChild(startInVm(engine, open))

      return { runner, completed: Deferred.await(completed), released: Deferred.await(released) }
    })

  it.live(
    'leaves its checks running as it stops, and deletes their Environment once another Runner has claimed them',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const work = checkedAt(
            yield* originIn(home),
            'slow',
            `while [ ! -e ${home}/open ]; do sleep 0.05; done; echo ran`
          )

          const here = yield* engineRunningHere()
          yield* storeRunnerCredential
          let holder: string | undefined

          const open: (typeof OpenRunnerRpc)['Service'] = () =>
            Effect.succeed({
              ...idleRunnerRpc,
              claim: ({ capacitySlot }) =>
                Effect.suspend(() => {
                  if (holder !== undefined || capacitySlot !== 'compute-1') return Effect.never
                  holder = 'runner-1'

                  return Effect.succeed({ workUnit: work })
                }),
              release: () => Effect.sync(() => void (holder = undefined)),
              workUnitHolds: workUnitIds =>
                Effect.succeed(
                  workUnitIds.map(workUnitId =>
                    holder === undefined
                      ? { workUnitId, state: 'unclaimed' as const, unclaimedMillis: 0 }
                      : { workUnitId, state: holder === 'runner-1' ? ('held' as const) : ('held_elsewhere' as const) }
                  )
                ),
              holdConstraints: () => Effect.succeed({ added: [] }),
              knownEvidence: () => Effect.succeed([]),
              resolveChecks: () => Effect.succeed({ checks: work.checks })
            })

          const first = yield* Effect.forkChild(startInVm(here.engine, open))

          yield* Effect.sleep('20 millis').pipe(
            Effect.repeat({ until: () => here.memory.ran.some(({ name }) => name === 'slow') })
          )
          yield* Fiber.interrupt(first)

          expect(holder).toBeUndefined()
          const left = yield* here.engine.list({})
          expect(left).toMatchObject([{ runnerId: 'runner-1', state: 'running' }])

          holder = 'runner-2'
          yield* writeText(`${home}/open`, '')

          const elsewhere = yield* verificationExecutor({
            rootDir: `${home}/runner-2`,
            known: () => Effect.succeed([]),
            sandbox: {
              backend: 'vm',
              apiUrl,
              engine: here.engine,
              files: engineFiles(home, 'runner-2'),
              runnerId: 'runner-2',
              environments: makeCheckEnvironments({ engine: here.engine, runnerId: 'runner-2', noteKey: 'note-key' }),
              certificate: Effect.succeed('certificate'),
              image: environmentImage,
              otherwise: undefined
            }
          })(work)

          expect(elsewhere.evidence?.head.checks).toMatchObject([{ status: 'passed', outputTail: 'ran\n' }])
          expect(here.memory.ran.filter(({ name }) => name === 'slow')).toHaveLength(2)

          const again = yield* Effect.forkChild(startInVm(here.engine, open))

          yield* Effect.sleep('20 millis').pipe(
            Effect.repeat({ until: () => left.every(({ id }) => here.removed.includes(id)) })
          )
          yield* Fiber.interrupt(again)

          expect(yield* here.engine.list({})).toEqual([])
        })
      )
  )

  it.live(
    'deletes at its start what it left of a settled Work Unit, runs checks in an Environment, and gives a Verification whose Environment ends back unrun',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const origin = yield* originIn(home)
          const lose = yield* Deferred.make<string>()

          const here = yield* engineRunningHere({
            before: ({ name, environment }) =>
              name === 'lost' ? Effect.andThen(Deferred.succeed(lose, environment), Effect.never) : Effect.void
          })

          yield* Effect.forkChild(Effect.flatMap(Deferred.await(lose), here.memory.kill))

          const left = yield* here.engine.create({
            runnerId: 'runner-1',
            work: { kind: 'check', runId: 'run-0', workUnitId: 'unit-0', repoBindingId: 'repo-0' },
            image: environmentImage,
            cpus: 1,
            memory: GiB.make(1)
          })

          const checked = (id: string, command: string) => checkedAt(origin, id, command)

          const queued = [checked('kept', 'printf "$KITMAN_CHECK_SANDBOX"'), checked('lost', 'true')]
          const told: ReportedEnvironmentEnd[] = []

          const toldBeforeRelease = yield* Deferred.make<{
            readonly released: Parameters<RunnerRpcClient['release']>[0]
            readonly told: readonly ReportedEnvironmentEnd[]
          }>()

          const { runner, completed } = yield* runnerInVm(
            here.engine,
            slot => (slot === 'compute-1' ? queued.shift() : undefined),
            {
              workUnitHolds: workUnitIds =>
                Effect.succeed(
                  workUnitIds.map(workUnitId => ({ workUnitId, state: workUnitId === 'unit-0' ? 'settled' : 'held' }))
                ),
              reportEnvironments: ({ ends }) => Effect.sync(() => void told.push(...ends)),
              release: input =>
                Effect.suspend(() =>
                  Effect.asVoid(Deferred.succeed(toldBeforeRelease, { released: input, told: [...told] }))
                ),
              resolveChecks: ({ lease }) =>
                Effect.succeed({
                  checks:
                    lease.workUnitId === 'kept'
                      ? checked('kept', 'printf "$KITMAN_CHECK_SANDBOX"').checks
                      : checked('lost', 'true').checks
                })
            }
          )

          expect(yield* completed).toMatchObject({
            workUnitId: 'kept',
            outcome: { evidence: { head: { checks: [{ name: 'kept', status: 'passed', outputTail: 'vm' }] } } }
          })
          expect(yield* Deferred.await(toldBeforeRelease)).toMatchObject({
            released: { workUnitId: 'lost', crashed: { reason: expect.stringContaining('lost its Environment') } },
            told: expect.arrayContaining([
              expect.objectContaining({ workUnitId: 'kept', end: 'ended' }),
              expect.objectContaining({ workUnitId: 'lost', end: 'lost' })
            ])
          })
          expect(here.removed).toContain(left.id)
          expect(yield* here.engine.list({ kind: 'check' })).toEqual([])

          yield* Fiber.interrupt(runner)
          expect(yield* here.engine.list({})).toEqual([])
        })
      ),
    60_000
  )

  it.live(
    "runs a base sync's after-merge in an Environment, and gives a sync whose Environment ends back",
    () =>
      cliTest(() =>
        Effect.gen(function* () {
          const origin = yield* checkedOrigin({
            main: declaringCommands({ 'after-merge': 'printf "$KITMAN_CHECK_SANDBOX" >sandbox.txt; true' }),
            feature: {}
          })

          const lose = yield* Deferred.make<string>()
          let ran = 0

          const here = yield* engineRunningHere({
            before: ({ command, environment }) => {
              if (!command.some(word => word.includes('>sandbox.txt'))) return Effect.void
              ran += 1

              return ran === 1 ? Effect.void : Effect.andThen(Deferred.succeed(lose, environment), Effect.never)
            }
          })

          yield* Effect.forkChild(Effect.flatMap(Deferred.await(lose), here.memory.kill))

          const sync = syncWork(origin)

          const syncing = (id: string) => ({
            ...sync,
            id,
            branch: id,
            lease: { ...sync.lease, capacitySlot: 'io-1' },
            brief: { ...sync.brief, stepAttemptId: id }
          })

          const queued = [syncing('kept'), syncing('lost')]

          const { runner, completed, released } = yield* runnerInVm(here.engine, slot =>
            slot === 'io-1' ? queued.shift() : undefined
          )

          expect(yield* completed).toMatchObject({ workUnitId: 'kept', outcome: { cleanSync: 'merged' } })
          expect(yield* origin.git('show', 'kept:sandbox.txt')).toBe('vm')
          expect(yield* released).toMatchObject({
            workUnitId: 'lost',
            crashed: { reason: expect.stringContaining('lost its Environment') }
          })
          expect(yield* origin.branches).not.toContain('lost')

          yield* Fiber.interrupt(runner)
        })
      ),
    60_000
  )

  it.live.each(['a signal', 'a heartbeat'])(
    'lets a check at work in an Environment reach a host allowed meanwhile, as %s names it',
    by =>
      cliTest(() =>
        Effect.gen(function* () {
          const origin = yield* checkedOrigin({ main: {}, feature: {} })
          const underWay = yield* Deferred.make<void>()
          const reachable = yield* Deferred.make<void>()

          const here = yield* engineRunningHere({
            before: ({ name }) =>
              name === 'waits'
                ? Effect.andThen(Deferred.succeed(underWay, undefined), Deferred.await(reachable))
                : Effect.void
          })

          const engine: EngineValue = {
            ...here.engine,
            setNetwork: (id, network) =>
              Effect.andThen(
                here.engine.setNetwork(id, network),
                network.allowed.includes('added.example') ? Deferred.succeed(reachable, undefined) : Effect.void
              )
          }

          const now = yield* DateTime.now
          const checks = [{ name: 'waits', command: 'true' }]
          // The Runner stops every process on this machine that is marked with the id.
          const unit = { ...checkedWork(origin, checks), id: `verification-${process.pid}` }

          const queued = [
            {
              ...unit,
              lease: {
                ...unit.lease,
                capacitySlot: 'compute-1',
                lastHeartbeatAt: DateTime.formatIso(now),
                leaseExpiresAt: DateTime.formatIso(DateTime.add(now, { seconds: 2 }))
              }
            }
          ]

          const { runner, completed } = yield* runnerInVm(
            engine,
            slot => (slot === 'compute-1' ? queued.shift() : undefined),
            {
              resolveChecks: () => Effect.succeed({ checks }),
              networkHosts: ({ lease }) =>
                Effect.succeed({
                  revision: 'revision-2',
                  allowed: lease.workUnitId === unit.id ? ['added.example'] : [],
                  blocked: []
                }),
              heartbeat: () =>
                Effect.map(Deferred.isDone(underWay), isUnderWay => ({
                  settled: false,
                  ...(by === 'a heartbeat' && isUnderWay ? { networkRevision: 'revision-2' } : undefined)
                })),
              listen: (_replica, onSignal) =>
                by === 'a signal'
                  ? Deferred.await(underWay).pipe(
                      Effect.andThen(onSignal(NetworkHostsChanged.make({ workUnitId: unit.id }))),
                      Effect.andThen(Effect.never)
                    )
                  : Effect.never
            }
          )

          expect(yield* completed).toMatchObject({
            workUnitId: unit.id,
            outcome: { evidence: { head: { checks: [{ name: 'waits', status: 'passed' }] } } }
          })

          yield* Fiber.interrupt(runner)
        })
      ),
    30_000
  )
})

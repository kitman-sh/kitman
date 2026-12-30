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
import { probeDockerBuild } from '@kitman/agent-runtime/docker-build-probe'
import {
  type CommandExit,
  Engine,
  EngineRefused,
  type EngineValue,
  EnvironmentImage,
  GiB
} from '@kitman/agent-runtime/environment/engine'
import { engineFiles } from '@kitman/agent-runtime/environment/engine-files'
import { EngineRelease } from '@kitman/agent-runtime/environment/engine-release'
import { EnvironmentImageRelease } from '@kitman/agent-runtime/environment/environment-image'
import { KitmanProgram } from '@kitman/agent-runtime/environment/harnesses'
import { makeInMemoryEngine } from '@kitman/agent-runtime/environment/in-memory-engine.test-support'
import type { KvmAccess } from '@kitman/agent-runtime/kvm-host'
import { makeFakeHerdrCore } from '@kitman/agent-runtime/herdr-core-connection.test-support'
import { programEngine } from '@kitman/agent-runtime/program-environments.test-support'
import type { KitWorkUnit } from '@kitman/agent-runtime/program-process'
import { verificationExecutor } from '@kitman/agent-runtime/verification-executor'
import {
  type ReportedEnvironmentEnd,
  type ReportedUnclaimedEnvironment,
  RunnerCapabilities,
  type RunnerProblemReport,
  type WorkUnit
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { type RunnerRpcClient } from '@kitman/live/rpc/runner-client'
import * as DateTime from 'effect/DateTime'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'
import * as TestClock from 'effect/testing/TestClock'
import {
  type OpenRunnerRpc,
  runEffect,
  RunnerDockerBuildProbe,
  RunnerHostPressureReader,
  RunnerKvmDevice,
  RunnerMachineSizeReader
} from './commands'
import { NetworkHostsChanged, RunnerRpcError } from '@kitman/live/rpc/runner'
import { writeAuthStore } from './auth'
import { writeUserConfig } from './config'
import { RunnerEgressProblem } from './runner-egress'
import { OpenRunnerEngine } from './runner-engine'
import { ServiceManager } from './init'
import {
  apiUrl,
  fakeKitman,
  idleRunnerRpc,
  personalRunner,
  storeRunnerCredential,
  withSettings,
  createRunnerStartWork,
  onCore,
  verification,
  fakeRunnerRpc,
  idleHost
} from './runner-start.test-support'
import { cliTest, fakeFetch, fakeServiceManager, logged, makeDir, withFetch, writeText } from './test-support'

const environmentImage = EnvironmentImage.make(`registry.test/environment@sha256:${'0'.repeat(64)}`)

const { work, start, settle } = createRunnerStartWork()

const importKey = crypto.subtle.importKey.bind(crypto.subtle)

const sign = crypto.subtle.sign.bind(crypto.subtle)

vi.spyOn(crypto.subtle, 'importKey').mockImplementation((...args: Parameters<typeof importKey>) =>
  work.during(importKey(...args))
)

vi.spyOn(crypto.subtle, 'sign').mockImplementation((...args) => work.during(sign(...args)))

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

describe('a Runner set to vm, whose machine starts VMs', () => {
  for (const ownership of [
    { kind: 'personal', ownerUserId: 'user-1', teamAccess: 'all' },
    { kind: 'team', teamId: 'team-1' }
  ] as const)
    it.effect(`advertises vm for checks and never for agents, as a ${ownership.kind} Runner`, () =>
      cliTest(() =>
        Effect.gen(function* () {
          const kitman = fakeKitman(withSettings(() => ({ sandbox: 'vm', checkSandbox: 'vm' }), { ownership }))
          yield* storeRunnerCredential
          const rpc = yield* fakeRunnerRpc(undefined)
          const here = yield* engineRunningHere()

          const runner = yield* Effect.forkChild(
            start(kitman.fetch, rpc.open).pipe(
              onCore(makeFakeHerdrCore()),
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

          for (let seconds = 0; seconds < 60; seconds += 1) {
            yield* settle
            yield* TestClock.adjust('1 second')
          }

          yield* Fiber.interrupt(runner)

          const reported = kitman.calls.flatMap(({ route, body }) =>
            route.endsWith('/heartbeat') && Schema.is(Reported)(body) ? [body] : []
          )

          // It runs checks in VMs, so nothing but the kind of work keeps agents out of them.
          expect(reported.at(-1)?.appliedSettings).toMatchObject({ sandbox: 'srt', checkSandbox: 'vm' })

          for (const { capabilities } of reported) {
            expect(capabilities.sandboxBackends).not.toContain('vm')
            expect(capabilities.runs.sandboxBackends).not.toContain('vm')
          }
        })
      )
    )

  const Backends = Schema.Array(Schema.String)

  const Reported = Schema.Struct({
    appliedSettings: Schema.Struct({ sandbox: Schema.String, checkSandbox: Schema.optionalKey(Schema.String) }),
    capabilities: Schema.Struct({ sandboxBackends: Backends, runs: Schema.Struct({ sandboxBackends: Backends }) })
  })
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

  const startInVm = (
    engine: EngineValue,
    open: (typeof OpenRunnerRpc)['Service'],
    kitman = fakeKitman(withSettings(() => ({ checkSandbox: 'vm' }))),
    kvm: KvmAccess = { kind: 'open' }
  ) =>
    start(kitman.fetch, open).pipe(
      onCore(makeFakeHerdrCore()),
      Effect.provideService(RunnerHostPressureReader, idleHost),
      Effect.provideService(OpenRunnerEngine, () => Effect.succeed(engine)),
      Effect.provideService(RunnerEgressProblem, () => Effect.undefined),
      Effect.provideService(EnvironmentImageRelease, environmentImage),
      Effect.provideService(RunnerKvmDevice, Effect.succeed({ open: Effect.succeed(kvm) }))
    )

  type Client = Effect.Success<ReturnType<(typeof OpenRunnerRpc)['Service']>>

  /** Starts one on `engine` that claims what `queued` gives a slot, and gives what it first completes and releases. */
  const runnerInVm = (
    engine: EngineValue,
    queued: (capacitySlot: string) => WorkUnit | undefined,
    answers: Partial<Client> = {},
    kitman?: ReturnType<typeof fakeKitman>,
    kvm?: KvmAccess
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

      const runner = yield* Effect.forkChild(startInVm(engine, open, kitman, kvm))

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
    'says the most memory it gives an Environment, and gives each the larger of its budget and what its work needs',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const origin = yield* originIn(home)
          const here = yield* engineRunningHere()
          const memory: number[] = []

          const recording: EngineValue = {
            ...here.engine,
            create: spec => {
              if (spec.work.kind === 'check') memory.push(spec.memory)

              return here.engine.create(spec)
            }
          }

          const queued = [
            { workUnit: checkedAt(origin, 'large', 'true'), memoryMib: 11_500 },
            { workUnit: checkedAt(origin, 'beyond', 'true'), memoryMib: 64 * 1024 },
            { workUnit: checkedAt(origin, 'small', 'true'), memoryMib: 100 }
          ]

          const kitman = fakeKitman(withSettings(() => ({ checkSandbox: 'vm', computeConcurrency: 4 })))

          const { runner } = yield* runnerInVm(
            recording,
            () => undefined,
            {
              claim: ({ capacitySlot }) =>
                Effect.suspend(() => {
                  const next = capacitySlot === 'compute-1' ? queued.shift() : undefined

                  return next === undefined
                    ? Effect.never
                    : Effect.succeed({
                        workUnit: next.workUnit,
                        expected: { memoryMib: next.memoryMib, cores: 1, durationMillis: 1000 }
                      })
                }),
              resolveChecks: ({ lease }) => Effect.succeed({ checks: [{ name: lease.workUnitId, command: 'true' }] }),
              complete: () => Effect.void
            },
            kitman
          )

          yield* Effect.sleep('20 millis').pipe(Effect.repeat({ until: () => memory.length === 3 }))
          yield* Fiber.interrupt(runner)

          // Of 16 GiB, 2 stay free, and one of 4 Verifications has 3.2.
          expect(memory).toEqual([12, 14, 4])
          expect(kitman.calls.map(({ body }) => body)).toContainEqual(
            expect.objectContaining({ capabilities: expect.objectContaining({ environmentMemoryMib: 14 * 1024 }) })
          )
        }).pipe(
          Effect.provideService(RunnerMachineSizeReader, () => ({
            cores: 8,
            memoryBytes: 16 * 1024 ** 3,
            machineCores: 8,
            machineMemoryBytes: 16 * 1024 ** 3
          }))
        )
      ),
    60_000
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
    'runs a `build` with `platforms` in an Environment, and any other command where its checks run, when that is no `vm`',
    () =>
      cliTest(() =>
        Effect.gen(function* () {
          const where = 'printf "%s" "$KITMAN_CHECK_SANDBOX"'

          const origin = yield* checkedOrigin({
            main: {
              'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  commands: { build: { command: '${where}', platforms: ['linux/amd64'] }, other: '${where}' },
  sandbox: { registry: 'images' }
})
`
            },
            feature: {}
          })

          const ranIn = (run: string, kvm?: KvmAccess) =>
            Effect.gen(function* () {
              const here = yield* engineRunningHere()
              const asked: string[] = []
              const unit = checkedWork({ url: origin.url, feature: origin.main }, [])
              const queued = [{ ...unit, lease: { ...unit.lease, capacitySlot: 'compute-1' }, command: { run } }]

              const { runner, completed } = yield* runnerInVm(
                here.engine,
                slot => (slot === 'compute-1' ? queued.shift() : undefined),
                {
                  registryPushAccess: ({ connection }) =>
                    Effect.sync(() => {
                      asked.push(connection)

                      return {
                        host: 'registry.example.test',
                        repository: 'acme/app',
                        token: 'short-lived',
                        expiresAt: '2999-01-01T00:00:00.000Z'
                      }
                    })
                },
                fakeKitman(withSettings(() => ({ checkSandbox: 'srt' }))),
                kvm
              )

              const { outcome } = yield* completed
              yield* Fiber.interrupt(runner)

              return { outcome, asked, inEnvironments: here.memory.ran.length > 0 }
            })

          expect(yield* ranIn('build')).toMatchObject({
            outcome: { evidence: { commanded: { status: 'exited', outputTail: 'vm' } } },
            asked: ['images'],
            inEnvironments: true
          })
          expect(yield* ranIn('build', { kind: 'missing' })).toMatchObject({
            outcome: { status: 'failed', failureSummary: expect.stringMatching(/`build`.*no KVM device/u) },
            asked: [],
            inEnvironments: false
          })
          expect(yield* ranIn('other')).toMatchObject({
            outcome: { evidence: { commanded: { status: 'exited' } } },
            asked: [],
            inEnvironments: false
          })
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

          const told: ReportedUnclaimedEnvironment[] = []

          const { runner, completed, released } = yield* runnerInVm(
            here.engine,
            slot => (slot === 'io-1' ? queued.shift() : undefined),
            { reportUnclaimedEnvironment: reported => Effect.sync(() => void told.push(reported)) }
          )

          expect(yield* completed).toMatchObject({ workUnitId: 'kept', outcome: { cleanSync: 'merged' } })
          expect(yield* origin.git('show', 'kept:sandbox.txt')).toBe('vm')
          expect(yield* released).toMatchObject({
            workUnitId: 'lost',
            crashed: { reason: expect.stringContaining('lost its Environment') }
          })
          expect(yield* origin.branches).not.toContain('lost')

          yield* Fiber.interrupt(runner)
          expect(told.map(({ workUnitId, state }) => [workUnitId, state])).toEqual(
            ['kept', 'lost'].flatMap(id => ['wanted', 'started', 'ended'].map(state => [id, state]))
          )
        })
      ),
    60_000
  )

  it.live(
    'has Kitman told, once it starts again after it was killed, that the Environment of its preparation ended, and not before',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const origin = yield* checkedOrigin({
            main: declaringCommands({ setup: 'mkdir -p node_modules' }),
            feature: {}
          })

          const here = yield* engineRunningHere()
          const saving = yield* Deferred.make<string>()
          const told: ReportedUnclaimedEnvironment[] = []
          const reports = `${home}/.kitman/runner/data/environment-reports/runner-1`
          const fs = yield* FileSystem.FileSystem

          // As for a killed process, nothing is deleted and nothing more is told as the first one stops.
          let isKilled = false

          const engine: EngineValue = {
            ...here.engine,
            save: environment => Effect.andThen(Deferred.succeed(saving, environment), Effect.never),
            remove: environment =>
              isKilled
                ? Effect.fail(new EngineRefused({ operation: 'delete an Environment', reason: 'its Runner is gone' }))
                : here.engine.remove(environment)
          }

          const unit = checkedWork(origin, [{ name: 'check', command: 'true' }])
          const queued: WorkUnit[] = [{ ...unit, lease: { ...unit.lease, capacitySlot: 'compute-1' } }]

          const first = yield* runnerInVm(engine, slot => (slot === 'compute-1' ? queued.shift() : undefined), {
            resolveChecks: () => Effect.succeed({ checks: unit.checks }),
            reportUnclaimedEnvironment: reported =>
              isKilled
                ? Effect.fail(new RunnerRpcError({ code: 'unavailable', message: 'its Runner is gone', status: 503 }))
                : Effect.sync(() => void told.push(reported))
          })

          const environment = yield* Deferred.await(saving)
          yield* Effect.sleep('20 millis').pipe(Effect.repeat({ until: () => told.length >= 2 }))
          expect(told).toMatchObject([
            { kind: 'preparation', state: 'wanted' },
            { kind: 'preparation', state: 'started', environment }
          ])
          const [left = ''] = yield* fs.readDirectory(reports)
          const kept = yield* fs.readFileString(`${reports}/${left}`)
          isKilled = true
          yield* Fiber.interrupt(first.runner)
          yield* fs.writeFileString(`${reports}/${left}`, kept)

          const next = yield* runnerInVm(engine, () => undefined, {
            reportUnclaimedEnvironment: reported => Effect.sync(() => void told.push(reported))
          })

          yield* Effect.sleep('20 millis').pipe(
            Effect.andThen(fs.exists(`${reports}/${left}`)),
            Effect.repeat({ until: isThere => !isThere })
          )
          yield* Effect.sleep('500 millis')
          expect(told).toHaveLength(2)

          yield* here.engine.remove(environment)
          yield* Effect.sleep('20 millis').pipe(Effect.repeat({ until: () => told.length >= 3 }))
          yield* Fiber.interrupt(next.runner)

          expect(told).toHaveLength(3)
          expect(told[2]).toMatchObject({ id: told[0]?.id, kind: 'preparation', state: 'ended' })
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

describe('a Runner with an Engine, as it starts', () => {
  const Reports = Schema.Struct({ capabilities: RunnerCapabilities })

  /** One whose test build ends with `docker`, set to run its checks in srt. */
  const starting = (
    docker: CommandExit,
    options: {
      readonly image?: string
      readonly kvm?: () => KvmAccess
      readonly egress?: () => RunnerProblemReport | undefined
      readonly claimed?: Effect.Effect<void>
    } = {}
  ) =>
    Effect.gen(function* () {
      const memory = makeInMemoryEngine({
        run: ({ print }) => Effect.as(print('Cannot connect to the Docker daemon'), docker)
      })

      const engine = yield* Effect.provide(Effect.service(Engine), memory.layer)
      const kitman = fakeKitman(withSettings(() => ({ checkSandbox: 'srt' })))
      yield* storeRunnerCredential
      const rpc = yield* fakeRunnerRpc(undefined)

      const runner = yield* Effect.forkChild(
        start(kitman.fetch, () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            claim: () => (options.claimed === undefined ? Effect.never : Effect.as(options.claimed, {}))
          }))
        ).pipe(
          onCore(makeFakeHerdrCore()),
          Effect.provideService(RunnerHostPressureReader, idleHost),
          Effect.provideService(OpenRunnerEngine, () => Effect.succeed(engine)),
          Effect.provideService(RunnerEgressProblem, () => Effect.sync(() => options.egress?.())),
          Effect.provideService(EnvironmentImageRelease, options.image ?? environmentImage),
          Effect.provideService(RunnerDockerBuildProbe, probeDockerBuild),
          Effect.provideService(
            RunnerKvmDevice,
            Effect.succeed({ open: Effect.sync((): KvmAccess => options.kvm?.() ?? { kind: 'open' }) })
          )
        )
      )

      const latest = () => {
        const reports = kitman.calls.flatMap(({ route, body }) =>
          route === 'POST /v1/runners/runner-1/heartbeat' && Schema.is(Reports)(body) ? [body.capabilities] : []
        )

        return reports.at(-1)
      }

      const until = (reached: (reported: RunnerCapabilities | undefined) => boolean) =>
        Effect.gen(function* () {
          for (let seconds = 0; seconds < 120; seconds += 1) {
            if (reached(latest())) return
            yield* settle
            yield* TestClock.adjust('1 second')
          }

          return yield* Effect.die('it did not report that within two minutes')
        })

      return { engine, runner, latest, until }
    })

  /** What it reports of Docker builds, and what doctor then says of it. */
  const reporting = (...given: Parameters<typeof starting>) =>
    Effect.gen(function* () {
      const { engine, runner, latest, until } = yield* starting(...given)

      yield* until(reported => reported?.dockerBuild !== undefined || reported?.dockerBuildUnavailable !== undefined)
      yield* Fiber.interrupt(runner)
      const capabilities = latest()

      if (capabilities === undefined) return yield* Effect.die('it reported nothing')
      yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
      yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'ws-1' })

      yield* runEffect(['runner', 'doctor', '--runner', 'runner-1', '--api-url', apiUrl]).pipe(
        withFetch(
          fakeFetch(input =>
            new URL(input.toString()).pathname === '/v1/workspaces/ws-1/runners'
              ? Response.json({ items: [{ ...personalRunner, capabilities }] })
              : new Response(null, { status: 404 })
          )
        )
      )

      return { capabilities, doctor: yield* logged, left: yield* engine.list({}) }
    })

  it.effect('reports the architecture Docker builds on in an Environment', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const { capabilities, doctor, left } = yield* reporting({ exitCode: 0 })

        expect(capabilities.dockerBuild).toEqual({ architecture: process.arch === 'arm64' ? 'arm64' : 'amd64' })
        expect(capabilities.dockerBuildUnavailable).toBeUndefined()
        expect(doctor).not.toContain('gets no `build`')
        expect(left).toEqual([])
      })
    )
  )

  it.effect('reports no Docker builds when the test build fails, with the reason in doctor', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const { capabilities, doctor, left } = yield* reporting({ exitCode: 1 })

        expect(capabilities).not.toHaveProperty('dockerBuild')
        expect(doctor).toMatch(
          /laptop \(runner-1\): gets no `build` for a platform: .* exit code 1: Cannot connect to the Docker daemon/u
        )
        expect(left).toEqual([])
      })
    )
  )

  it.effect('reports none, and why, without an Environment image or KVM', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const unpinned = yield* reporting({ exitCode: 0 }, { image: 'registry.test/environment:latest' })
        const noKvm = yield* reporting({ exitCode: 0 }, { kvm: () => ({ kind: 'missing' }) })

        expect(unpinned.capabilities).not.toHaveProperty('dockerBuild')
        expect(unpinned.doctor).toMatch(/gets no `build` for a platform: .*without a sha256 digest/u)
        expect(noKvm.capabilities).not.toHaveProperty('dockerBuild')
        expect(noKvm.doctor).toMatch(/gets no `build` for a platform: This machine has no KVM device/u)
      })
    )
  )

  it.effect('reports none while it could start no build, whatever its sandbox, and claims again once it can', () =>
    cliTest(() =>
      Effect.gen(function* () {
        let kvm: KvmAccess = { kind: 'open' }
        let egress: RunnerProblemReport | undefined
        let claims = 0

        const { latest, runner, until } = yield* starting(
          { exitCode: 0 },
          { kvm: () => kvm, egress: () => egress, claimed: Effect.sync(() => void (claims += 1)) }
        )

        const builds = (reported: RunnerCapabilities | undefined) => reported?.dockerBuild !== undefined
        const withheld = (reported: RunnerCapabilities | undefined) => reported?.dockerBuildUnavailable !== undefined

        yield* until(builds)

        kvm = { kind: 'missing' }
        yield* until(withheld)
        expect(latest()).not.toHaveProperty('dockerBuild')
        expect(latest()?.dockerBuildUnavailable).toMatch(/no KVM device/u)

        kvm = { kind: 'open' }
        egress = { code: 'egress_down', message: 'Egress does not run.', fix: 'Restart it.' }
        yield* until(reported => reported?.dockerBuildUnavailable === 'Egress does not run.')

        egress = undefined
        yield* settle
        const before = claims
        yield* until(builds)
        // On the same second as the heartbeat: no other claim is due for a while.
        yield* settle
        expect(claims).toBeGreaterThan(before)
        yield* Fiber.interrupt(runner)
      })
    )
  )
})

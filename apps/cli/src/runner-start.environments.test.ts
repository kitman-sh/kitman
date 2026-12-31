import { describe, expect, it, vi } from '@effect/vitest'
import { makeCheckEnvironments } from '@kitman/agent-runtime/check-environments'
import { engineRunningHere } from '@kitman/agent-runtime/check-engine.test-support'
import { checkedOrigin, checkedWork } from '@kitman/agent-runtime/checked-origin.test-support'
import { runCommand } from '@kitman/agent-runtime/command'
import { probeDockerBuild } from '@kitman/agent-runtime/docker-build-probe'
import { type CommandExit, Engine, type EngineValue, GiB } from '@kitman/agent-runtime/environment/engine'
import { engineFiles } from '@kitman/agent-runtime/environment/engine-files'
import { EngineRelease } from '@kitman/agent-runtime/environment/engine-release'
import { EnvironmentImageRelease } from '@kitman/agent-runtime/environment/environment-image'
import { KitmanProgram } from '@kitman/agent-runtime/environment/harnesses'
import { makeInMemoryEngine } from '@kitman/agent-runtime/environment/in-memory-engine.test-support'
import { keepClaudeLogin } from '@kitman/agent-runtime/runner-logins'
import type { KvmAccess } from '@kitman/agent-runtime/kvm-host'
import { HerdrCoreMissing } from '@kitman/agent-runtime/herdr-core-connection'
import { makeFakeHerdrCore } from '@kitman/agent-runtime/herdr-core-connection.test-support'
import { programEngine } from '@kitman/agent-runtime/program-environments.test-support'
import type { KitWorkUnit } from '@kitman/agent-runtime/program-process'
import { verificationExecutor } from '@kitman/agent-runtime/verification-executor'
import { RunnerCapabilities, type RunnerProblemReport, type RunnerVmWork, type WorkUnit } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as DateTime from 'effect/DateTime'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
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
import { NetworkHostsChanged } from '@kitman/live/rpc/runner'
import { writeAuthStore } from './auth'
import { writeUserConfig } from './config'
import { RunnerEgressProblem } from './runner-egress'
import { OpenRunnerEngine } from './runner-engine'
import { ServiceManager } from './init'
import {
  apiUrl,
  fakeKitman,
  idleRunnerRpc,
  agentStep,
  personalRunner,
  storeRunnerCredential,
  stubCommands,
  withSettings,
  createRunnerStartWork,
  onCore,
  verification,
  fakeRunnerRpc,
  idleHost
} from './runner-start.test-support'
import {
  cliTest,
  fakeFetch,
  fakeServiceManager,
  logged,
  makeDir,
  unconnectable,
  withFetch,
  writeText
} from './test-support'
import { createVmRunners, environmentImage } from './runner-start.environments.test-support'

const { work, start, settle } = createRunnerStartWork()

const importKey = crypto.subtle.importKey.bind(crypto.subtle)

const sign = crypto.subtle.sign.bind(crypto.subtle)

vi.spyOn(crypto.subtle, 'importKey').mockImplementation((...args: Parameters<typeof importKey>) =>
  work.during(importKey(...args))
)

vi.spyOn(crypto.subtle, 'sign').mockImplementation((...args) => work.during(sign(...args)))

const { startInVm, runnerInVm } = createVmRunners(start)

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
        expect(over.claims.filter(({ checks, carriesOn }) => !checks || carriesOn?.length !== 0)).toEqual([])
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
  const personal = { kind: 'personal', ownerUserId: 'user-1', teamAccess: 'all' } as const
  const team = { kind: 'team', teamId: 'team-1' } as const
  const kvmOpen = { kind: 'open' } as const
  const withKey = { ANTHROPIC_API_KEY: 'fake-key' }
  const withCodexKey = { OPENAI_API_KEY: 'fake-openai-key' }

  for (const { runner, ownership = personal, env = withKey, kvm = kvmOpen, checkSandbox = 'vm', runs } of [
    { runner: 'a personal Runner with the key', runs: ['agents', 'checks'] },
    { runner: 'a Runner with the key whose checks are set to srt', checkSandbox: 'srt', runs: ['agents'] },
    { runner: 'a shared Runner with the key', ownership: team, runs: ['agents', 'checks'] },
    { runner: 'a personal Runner with the OpenAI key', env: withCodexKey, runs: ['agents', 'checks'] },
    { runner: 'a Runner without the key', env: {}, runs: ['checks'] },
    { runner: 'a Runner on a subscription login', env: { CLAUDE_CODE_OAUTH_TOKEN: 'fake-login' }, runs: ['checks'] },
    { runner: 'a Runner with the key and no KVM', kvm: { kind: 'missing' }, runs: [] }
  ] satisfies readonly {
    readonly runner: string
    readonly ownership?: typeof personal | typeof team
    readonly env?: Readonly<Record<string, string>>
    readonly kvm?: KvmAccess
    readonly checkSandbox?: 'vm' | 'srt'
    readonly runs: readonly RunnerVmWork[]
  }[])
    it.effect(`says what ${runner} runs in vm: ${runs.length === 0 ? 'nothing' : runs.join(' and ')}`, () =>
      cliTest(
        () =>
          Effect.gen(function* () {
            const kitman = fakeKitman(withSettings(() => ({ sandbox: 'vm', checkSandbox }), { ownership }))
            yield* storeRunnerCredential
            const rpc = yield* fakeRunnerRpc(undefined)
            const here = yield* engineRunningHere()

            const running = yield* Effect.forkChild(
              start(kitman.fetch, rpc.open).pipe(
                onCore(makeFakeHerdrCore()),
                Effect.provideService(OpenRunnerEngine, () => Effect.succeed(here.engine)),
                Effect.provideService(RunnerHostPressureReader, idleHost),
                Effect.provideService(RunnerEgressProblem, () => Effect.undefined),
                Effect.provideService(EnvironmentImageRelease, environmentImage),
                Effect.provideService(RunnerKvmDevice, Effect.succeed({ open: Effect.succeed<KvmAccess>(kvm) }))
              )
            )

            for (let seconds = 0; seconds < 60; seconds += 1) {
              yield* settle
              yield* TestClock.adjust('1 second')
            }

            yield* Fiber.interrupt(running)

            const reported = kitman.calls.flatMap(({ route, body }) =>
              route.endsWith('/heartbeat') && Schema.is(Reported)(body) ? [body] : []
            )

            const inVm = (work: RunnerVmWork) => runs.some(each => each === work)
            const last = reported.at(-1)

            expect(last?.appliedSettings).toMatchObject({
              sandbox: inVm('agents') ? 'vm' : 'srt',
              checkSandbox: inVm('checks') ? 'vm' : 'srt'
            })
            expect(last?.capabilities.sandboxBackends.includes('vm')).toBe(inVm('agents'))
            expect(last?.capabilities.environmentMemoryMib !== undefined).toBe(runs.length > 0)
            expect(last?.capabilities.runs.sandboxBackends.includes('vm')).toBe(inVm('agents'))
            // It has no Claude Code or Codex of its own, which an Environment brings only with that Harness's key.
            const hasClaudeKey = 'ANTHROPIC_API_KEY' in env
            const hasCodexKey = 'OPENAI_API_KEY' in env
            expect(last?.capabilities.harnesses.includes('claude')).toBe(inVm('agents') && hasClaudeKey)
            expect(last?.capabilities.harnesses.includes('codex')).toBe(inVm('agents') && hasCodexKey)

            expect(last?.capabilities.harnessWaysInVm).toEqual(
              hasClaudeKey
                ? { claude: ['api_key'], pi: ['api_key'], opencode: ['api_key'] }
                : hasCodexKey
                  ? { codex: ['api_key'], pi: ['api_key'], opencode: ['api_key'] }
                  : undefined
            )

            if (!inVm('agents'))
              expect(reported.flatMap(({ capabilities }) => capabilities.sandboxBackends)).not.toContain('vm')
          }),
        env
      )
    )

  it.live.each([
    { step: 'a Step on another Harness', brief: {}, chosen: {}, env: {}, login: true },
    {
      step: 'a Claude Code Step of a Run started in `current`',
      brief: { harness: 'claude' as const },
      chosen: { runSandbox: 'current' as const },
      env: withKey,
      login: false
    }
  ])('runs $step in its other sandbox, and tells Kitman so', ({ brief, chosen, env, login }) =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const core = makeFakeHerdrCore()
          yield* stubCommands(home)
          yield* writeText(`${home}/bin/claude`, '#!/bin/sh\n', { mode: 0o755 })
          yield* storeRunnerCredential

          if (login)
            yield* keepClaudeLogin(
              { dataDir: `${home}/.kitman/runner/data`, runnerId: 'runner-1' },
              { kind: 'setup_token', token: 'sk-ant-oat01-planted' },
              Effect.void
            )

          const here = yield* engineRunningHere()

          const rpc = yield* fakeRunnerRpc(
            { ...agentStep, brief: { ...agentStep.brief, ...brief }, ...chosen },
            Effect.sync(() => core.calls.some(call => call.method === 'terminal.send'))
          )

          const ranIn: unknown[] = []

          const open: (typeof OpenRunnerRpc)['Service'] = () =>
            Effect.map(rpc.open(), client => ({
              ...client,
              heartbeat: beat => {
                if (beat.harnessStarted === true) ranIn.push(beat.ranIn)

                return client.heartbeat(beat)
              }
            }))

          const kitman = fakeKitman(withSettings(() => ({ sandbox: 'vm' })))

          const running = yield* Effect.forkChild(
            start(kitman.fetch, open).pipe(
              onCore(core),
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

          const { outcome } = yield* rpc.completed
          yield* Fiber.interrupt(running)

          expect(outcome).toMatchObject({ status: 'completed' })
          expect(ranIn).toEqual(['srt'])
          expect(core.calls.find(({ method }) => method === 'terminal.run')?.params.argv).toEqual(
            expect.arrayContaining(['--settings', '--'])
          )
          expect(kitman.calls.findLast(({ body }) => Schema.is(Reported)(body))?.body).toMatchObject({
            appliedSettings: { sandbox: 'vm' }
          })
        }),
      env
    )
  )

  const Backends = Schema.Array(Schema.String)

  const Reported = Schema.Struct({
    appliedSettings: Schema.Struct({ sandbox: Schema.String, checkSandbox: Schema.optionalKey(Schema.String) }),
    capabilities: Schema.Struct({
      harnesses: Schema.Array(Schema.String),
      sandboxBackends: Backends,
      harnessWaysInVm: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
      environmentMemoryMib: Schema.optionalKey(Schema.Finite),
      runs: Schema.Struct({ sandboxBackends: Backends })
    })
  })
})

describe('a personal Runner of a machine that starts VMs and has neither srt nor docker', () => {
  const Beat = Schema.Struct({
    problems: Schema.Array(Schema.Struct({ code: Schema.String })),
    appliedSettings: Schema.Struct({ sandbox: Schema.String }),
    capabilities: Schema.Struct({
      harnesses: Schema.Array(Schema.String),
      runs: Schema.Struct({ stepKinds: Schema.Array(Schema.String) })
    })
  })

  /** Starts one with Pi and Claude Code installed. */
  const starting = Effect.fnUntraced(function* (
    home: string,
    kitman: ReturnType<typeof fakeKitman>,
    open: (typeof OpenRunnerRpc)['Service'],
    kvm: () => KvmAccess = () => ({ kind: 'open' }),
    extraHarnesses: readonly string[] = []
  ) {
    yield* stubCommands(home)

    for (const harness of ['pi', 'claude', ...extraHarnesses])
      yield* writeText(`${home}/bin/${harness}`, '#!/bin/sh\n', { mode: 0o755 })
    yield* storeRunnerCredential
    const here = yield* engineRunningHere()

    const runner = yield* Effect.forkChild(
      start(kitman.fetch, open, () => Effect.succeed(false)).pipe(
        onCore(makeFakeHerdrCore()),
        Effect.provideService(OpenRunnerEngine, () => Effect.succeed(here.engine)),
        Effect.provideService(RunnerHostPressureReader, idleHost),
        Effect.provideService(RunnerEgressProblem, () => Effect.undefined),
        Effect.provideService(EnvironmentImageRelease, environmentImage),
        Effect.provideService(RunnerKvmDevice, Effect.succeed({ open: Effect.sync(kvm) })),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnvRecord({
            HOME: home,
            XDG_CONFIG_HOME: home,
            PATH: `${home}/bin`,
            ANTHROPIC_API_KEY: 'fake-key',
            KITMAN_RUNNER_ALLOW_FULL_ACCESS: '1'
          })
        )
      )
    )

    return { runner, engine: here.engine }
  })

  it.effect('offers Pi and Claude Code alone once it is changed from host to vm, and nothing once KVM is lost', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* makeDir(`${home}/.gemini/antigravity-cli/cache`, { recursive: true })
        yield* writeText(`${home}/.gemini/antigravity-cli/cache/onboarding.json`, '{"onboardingComplete": true}')

        let sandbox: 'host' | 'vm' = 'host'
        let kvm: KvmAccess = { kind: 'open' }
        const kitman = fakeKitman(withSettings(() => ({ sandbox, checkSandbox: 'vm' })))
        const rpc = yield* fakeRunnerRpc(undefined)
        const { runner } = yield* starting(home, kitman, rpc.open, () => kvm, ['agy'])

        const beatOf = (applied: string, harnesses: string) =>
          Effect.gen(function* () {
            for (let seconds = 0; seconds < 300; seconds += 1) {
              yield* settle
              const beat = kitman.calls.findLast(({ body }) => Schema.is(Beat)(body))?.body

              if (
                Schema.is(Beat)(beat) &&
                beat.appliedSettings.sandbox === applied &&
                beat.capabilities.harnesses.join() === harnesses
              )
                return beat
              yield* TestClock.adjust('1 second')
            }

            return yield* Effect.die(`no heartbeat said ${applied} with ${harnesses}`)
          })

        yield* beatOf('host', 'pi,claude,antigravity')
        sandbox = 'vm'
        const inVm = yield* beatOf('vm', 'pi,claude')
        expect(inVm.problems.map(({ code }) => code)).not.toContain('sandbox_missing')

        kvm = { kind: 'missing' }
        const broken = yield* beatOf('vm', '')
        expect(broken.capabilities.runs.stepKinds).toEqual([])
        expect(broken.problems.map(({ code }) => code)).toEqual(expect.arrayContaining(['sandbox_missing', 'no_kvm']))

        kvm = { kind: 'open' }
        yield* beatOf('vm', 'pi,claude')
        sandbox = 'host'
        yield* beatOf('host', 'pi,claude,antigravity')
        yield* Fiber.interrupt(runner)
      })
    )
  )

  it.live('refuses a Claude Code Step on a subscription login by name, and starts no Environment for it', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const rpc = yield* fakeRunnerRpc({
          ...agentStep,
          brief: { ...agentStep.brief, harness: 'claude' },
          secrets: { CLAUDE_CODE_OAUTH_TOKEN: 'fake-login' }
        })

        const { runner, engine } = yield* starting(home, fakeKitman(withSettings(() => ({ sandbox: 'vm' }))), rpc.open)

        const { outcome } = yield* rpc.completed

        expect(outcome).toMatchObject({
          status: 'failed',
          failureSummary: expect.stringContaining('CLAUDE_CODE_OAUTH_TOKEN is a Claude subscription login'),
          harnessStarted: false
        })
        expect((yield* engine.list({})).filter(({ work: { kind } }) => kind === 'agent')).toEqual([])
        yield* Fiber.interrupt(runner)
      })
    )
  )

  it.live.each([
    { sandbox: 'vm' as const, chosen: {} },
    { sandbox: 'host' as const, chosen: { runSandbox: 'vm' as const } }
  ])('gives back a Step it has no sandbox for as if it had not claimed it, set to $sandbox', ({ sandbox, chosen }) =>
    cliTest(home =>
      Effect.gen(function* () {
        const rpc = yield* fakeRunnerRpc({
          ...agentStep,
          brief: { ...agentStep.brief, harness: 'antigravity' },
          ...chosen
        })

        const released = yield* Deferred.make<unknown>()

        const { runner } = yield* starting(home, fakeKitman(withSettings(() => ({ sandbox }))), () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            release: input => Effect.asVoid(Deferred.succeed(released, input))
          }))
        )

        expect(yield* Deferred.await(released)).toMatchObject({
          workUnitId: 'attempt-1',
          unstarted: true,
          crashed: { reason: 'This Runner has no sandbox for antigravity now.' }
        })
        yield* Fiber.interrupt(runner)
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

  it.live.each(['srt', 'vm'] as const)(
    'runs the checks of two Runs where each was started, and tells Kitman so, on a Runner set to %s',
    set =>
      cliTest(() =>
        Effect.gen(function* () {
          const origin = yield* checkedOrigin({ main: {}, feature: {} })
          const here = yield* engineRunningHere()
          const checks = [{ name: 'where', command: 'true' }]
          const unit = checkedWork(origin, checks)
          const lease = { ...unit.lease, capacitySlot: 'compute-1' }

          const queued = [
            { ...unit, id: 'verify-current', runId: 'run-current', runSandbox: 'current' as const, lease },
            {
              ...unit,
              id: 'verify-vm',
              runId: 'run-vm',
              runSandbox: 'vm' as const,
              lease: { ...lease, leaseId: 'lease-vm' }
            }
          ]

          const ranIn: unknown[] = []
          const outcomes: unknown[] = []
          const bothRan = yield* Deferred.make<void>()
          const kitman = fakeKitman(withSettings(() => ({ checkSandbox: set })))

          const { runner } = yield* runnerInVm(
            here.engine,
            () => undefined,
            {
              claim: ({ capacitySlot, withoutVmRuns }) =>
                Effect.suspend(() => {
                  if (capacitySlot !== 'compute-1') return Effect.never

                  // As Kitman offers no Run started in `vm` to a claim without them.
                  if (withoutVmRuns === true) return Effect.succeed({})
                  const workUnit = queued.shift()

                  return workUnit === undefined ? Effect.never : Effect.succeed({ workUnit })
                }),
              resolveChecks: () => Effect.succeed({ checks }),
              heartbeat: beat =>
                Effect.sync(() => {
                  if (beat.ranIn !== undefined) ranIn.push([beat.workUnitId, beat.ranIn])

                  return { settled: false }
                }),
              complete: ({ workUnitId, outcome }) =>
                Effect.suspend(() => {
                  outcomes.push([workUnitId, outcome.status])

                  return outcomes.length === 2 ? Effect.asVoid(Deferred.succeed(bothRan, undefined)) : Effect.void
                })
            },
            kitman
          )

          yield* Deferred.await(bothRan)
          yield* Fiber.interrupt(runner)

          expect(ranIn).toEqual([
            ['verify-current', 'srt'],
            ['verify-vm', 'vm']
          ])
          expect(outcomes).toEqual([
            ['verify-current', 'completed'],
            ['verify-vm', 'completed']
          ])
          expect(here.memory.ran.filter(({ name }) => name === 'where')).not.toHaveLength(0)
        })
      ),
    30_000
  )

  it.effect('says how much memory it gives a Run started in `vm`, on a Runner set to srt', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const kitman = fakeKitman(withSettings(() => ({ checkSandbox: 'srt' })))
        const here = yield* engineRunningHere()
        const { runner } = yield* runnerInVm(here.engine, () => undefined, {}, kitman)

        for (let seconds = 0; seconds < 60; seconds += 1) {
          yield* settle
          yield* TestClock.adjust('1 second')
        }

        yield* Fiber.interrupt(runner)

        const inVmRuns = expect.objectContaining({
          runSandboxes: expect.objectContaining({ checks: expect.arrayContaining(['vm']) }),
          environmentMemoryMib: expect.any(Number)
        })

        expect(kitman.calls.map(({ body }) => body)).toContainEqual(expect.objectContaining({ capabilities: inVmRuns }))
      })
    )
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

describe('a Runner set to vm on a machine with nothing else', () => {
  const Beat = Schema.Struct({
    capabilities: RunnerCapabilities,
    problems: Schema.Array(Schema.Struct({ code: Schema.String }))
  })

  /** What it says of itself, and the pools whose claims take checks, two minutes after its start. */
  const settled = (checkSandbox: 'vm' | null, sandbox: 'vm' | 'srt') =>
    Effect.gen(function* () {
      const engine = yield* Effect.provide(Effect.service(Engine), makeInMemoryEngine().layer)
      const kitman = fakeKitman(withSettings(() => ({ sandbox, checkSandbox })))
      yield* storeRunnerCredential
      const rpc = yield* fakeRunnerRpc(undefined)
      const claimed = new Set<string>()

      const runner = yield* Effect.forkChild(
        start(
          kitman.fetch,
          () =>
            Effect.map(rpc.open(), client => ({
              ...client,
              claim: ({ pool, withoutChecks }) =>
                Effect.andThen(
                  Effect.sync(() => withoutChecks === true || claimed.add(pool)),
                  Effect.never
                )
            })),
          () => Effect.succeed(false)
        ).pipe(
          onCore(unconnectable(new HerdrCoreMissing())),
          Effect.provideService(RunnerHostPressureReader, idleHost),
          Effect.provideService(OpenRunnerEngine, () => Effect.succeed(engine)),
          Effect.provideService(RunnerEgressProblem, () => Effect.undefined),
          Effect.provideService(EnvironmentImageRelease, environmentImage),
          Effect.provideService(RunnerKvmDevice, Effect.succeed({ open: Effect.succeed<KvmAccess>({ kind: 'open' }) }))
        )
      )

      for (let seconds = 0; seconds < 120; seconds += 1) {
        yield* settle
        yield* TestClock.adjust('1 second')
      }

      const stopped = runner.pollUnsafe() !== undefined
      yield* Fiber.interrupt(runner)

      const beats = kitman.calls.flatMap(({ route, body }) =>
        route === 'POST /v1/runners/runner-1/heartbeat' && Schema.is(Beat)(body) ? [body] : []
      )

      return { stopped, claimed, beat: beats.at(-1) }
    })

  it.effect.each([
    { set: 'its sandbox', sandbox: 'vm', checkSandbox: null },
    { set: 'its checks alone', sandbox: 'srt', checkSandbox: 'vm' }
  ] as const)(
    'with $set in vm, takes checks without herdr-core, bubblewrap or an API key, and no agent Steps',
    ({ sandbox, checkSandbox }) =>
      cliTest(() =>
        Effect.gen(function* () {
          const { stopped, claimed, beat } = yield* settled(checkSandbox, sandbox)

          expect(stopped).toBe(false)
          expect(claimed).toContain('compute')
          expect(beat?.capabilities.runs?.stepKinds).toEqual([])
          expect(beat?.capabilities.harnesses).toEqual([])
          expect(beat?.problems.map(({ code }) => code)).toEqual(
            expect.arrayContaining(['herdr_core_missing', 'sandbox_missing'])
          )
        })
      )
  )

  it.effect.each(['vm', 'srt'] as const)(
    'with its checks in vm, its sandbox %s and an API key, offers Runs started in `vm` its checks and no agent Steps',
    sandbox =>
      cliTest(
        () =>
          Effect.gen(function* () {
            const { beat } = yield* settled('vm', sandbox)

            expect(beat?.capabilities.runSandboxes?.checks).toContain('vm')
            expect(beat?.capabilities.runSandboxes?.agents).toEqual({})
          }),
        { ANTHROPIC_API_KEY: 'fake-key' }
      )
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

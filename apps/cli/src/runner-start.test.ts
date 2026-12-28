import { describe, expect, it, vi } from '@effect/vitest'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- stands in for the Engine's service on its Unix socket
import { createServer } from 'node:http'
import { hostname } from 'node:os'
// The CLI loads it on first use, which would run while the test clock moves.
import {
  dockerCheckDaemon,
  dockerStepContainers,
  readHostPressureSample,
  type RunnerContainers,
  runnerSliceName,
  type StepScopes
} from '@kitman/agent-runtime'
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
import {
  HerdrCore,
  HerdrCoreIncompatible,
  HerdrCoreMissing,
  type HerdrCoreValue,
  updateHerdrCore
} from '@kitman/agent-runtime/herdr-core-connection'
import type { KvmAccess } from '@kitman/agent-runtime/kvm-host'
import { makeFakeHerdrCore } from '@kitman/agent-runtime/herdr-core-connection.test-support'
import { makeRealWork } from '@kitman/agent-runtime/real-work.test-support'
import { verificationExecutor } from '@kitman/agent-runtime/verification-executor'
import { unixSocketsAllowed } from '@kitman/agent-runtime/unix-sockets.test-support'
import {
  type AgentStepWorkUnit,
  type CommandWork,
  type RunnerPriority,
  type ReportedEnvironmentEnd,
  type RunnerProblemReport,
  type VerificationWorkUnit,
  type WorkUnit
} from '@kitman/core'
import { encodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import { makeRunnerRpcClient, type RunnerRpcClient } from '@kitman/live/rpc/runner-client'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as DateTime from 'effect/DateTime'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as PlatformError from 'effect/PlatformError'
import * as Predicate from 'effect/Predicate'
import * as Queue from 'effect/Queue'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { RpcClient, RpcSerialization } from 'effect/rpc'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as TestClock from 'effect/testing/TestClock'
import { readAuthStore, writeAuthStore } from './auth'
import {
  ContainerMarkers,
  OpenRunnerRpc,
  RunnerDockerDaemon,
  RunnerHostPressureReader,
  RunnerKvmDevice,
  RunnerProcCgroupFile,
  RunnerMachine,
  RunnerMachineSizeReader,
  type RunnerMachineValue,
  RunnerStepContainers,
  RunnerSupervision,
  RunningKitmanVersion,
  runEffect,
  SandboxHostProbe
} from './commands'
import { NetworkHostsChanged, RunnerRpcError, UpdateAvailable } from '@kitman/live/rpc/runner'
import { RunnerEgressProblem } from './runner-egress'
import { OpenRunnerEngine } from './runner-engine'
import { OpenHerdrCore, UpdateHerdrCore } from './runner-startup'
import { RootDockerSocket } from './accepted-deploys'
import { CliError } from './errors'
import { ServiceManager } from './init'
import { generateAgentKeyPair } from './mcp-auth'
import {
  apiUrl,
  at,
  type Call,
  defaultSettings,
  fakeKitman,
  type HostProbe,
  idleRunnerRpc,
  personalRunner,
  prependToPath,
  setPath,
  srtHost,
  storeRunnerCredential,
  stubCommands,
  withSettings
} from './runner-start.test-support'
import {
  cliTest,
  type CliTestServices,
  exists,
  failureMessage,
  fakeFetch,
  fakeServiceManager,
  loggedErrors,
  makeDir,
  plainMachine,
  readText,
  runnerRelease,
  unconnectable,
  withFetch,
  withUnreadable,
  writeText
} from './test-support'

const environmentImage = EnvironmentImage.make(`registry.test/environment@sha256:${'0'.repeat(64)}`)

const ReplicaHeartbeatBody = Schema.Struct({ capacity: Schema.Struct({ ioConcurrency: Schema.Finite }) })

/** The capacity each replica heartbeat in `calls` reported. */
const replicaCapacities = (calls: readonly Call[]) =>
  calls
    .filter(call => call.route === 'POST /v1/runners/runner-1/replicas/replica-1/heartbeat')
    .flatMap(call =>
      Option.match(Schema.decodeUnknownOption(ReplicaHeartbeatBody)(call.body), {
        onNone: () => [],
        onSome: body => [body.capacity.ioConcurrency]
      })
    )

const AppliedConcurrency = Schema.Struct({ appliedSettings: Schema.Struct({ ioConcurrency: Schema.Finite }) })

const AppliedPriority = Schema.Struct({
  appliedSettings: Schema.Struct({
    priority: Schema.optionalKey(Schema.String),
    priorityNotApplied: Schema.optionalKey(Schema.String)
  })
})

const ownerSession = writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'owner-token' } } })

/** What the CLI has running, but for the one command a test here has hang until the clock stops it. */
const work = makeRealWork(
  command => ChildProcess.isStandardCommand(command) && command.command === 'herdr-core' && command.args[0] === 'update'
)

const importKey = crypto.subtle.importKey.bind(crypto.subtle)

const sign = crypto.subtle.sign.bind(crypto.subtle)

vi.spyOn(crypto.subtle, 'importKey').mockImplementation((...args: Parameters<typeof importKey>) =>
  work.during(importKey(...args))
)

vi.spyOn(crypto.subtle, 'sign').mockImplementation((...args) => work.during(sign(...args)))

const noScopedProcesses: StepScopes = {
  contain: (_runnerId, _attemptId, argv) => Effect.succeed(argv),
  processes: () => Effect.succeed([])
}

/** A machine with a systemd user manager, whose Runner slice takes each Priority, recorded in `priorities`. */
const scopedMachine = (priorities: RunnerPriority[] = []): RunnerMachineValue => ({
  ...plainMachine,
  scopes: noScopedProcesses,
  applyPriority: (_runnerId, priority) => Effect.sync(() => (priorities.push(priority), { priority }))
})

/** `kitman runner start runner-1` where `openRpc` opens the Runner RPC and `probe` answers for the host. */
const start = (
  fetch: typeof globalThis.fetch,
  openRpc: (typeof OpenRunnerRpc)['Service'] = () => Effect.fail(new CliError({ message: 'no RPC' })),
  probe: HostProbe = srtHost,
  flags: readonly string[] = []
) =>
  runEffect(['runner', 'start', 'runner-1', '--api-url', apiUrl, ...flags]).pipe(
    withFetch(fetch),
    work.of,
    Effect.provideService(OpenRunnerRpc, openRpc),
    Effect.provideService(SandboxHostProbe, Effect.succeed(probe))
  )

// Lets the CLI's Promise callbacks run, and whatever file call, process or Web Crypto call they start finish.
const settle = Effect.gen(function* () {
  do yield* TestClock.withLive(Effect.sleep('20 millis'))
  while (work.running() > 0)
})

/** Runs `effect` while the test clock moves a second at a time; how long it took, and what it failed with. */
const runAdvancing = <A, E, R>(effect: Effect.Effect<A, E, R>, limitSeconds = 600) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(failureMessage(effect))

    for (let seconds = 0; seconds <= limitSeconds; seconds += 1) {
      yield* settle

      if (fiber.pollUnsafe() !== undefined) return { seconds, failure: yield* Fiber.join(fiber) }
      yield* TestClock.adjust('1 second')
    }

    return yield* Effect.die(`kitman runner start was still waiting after ${limitSeconds} seconds`)
  })

const ReportedVersion = Schema.Struct({ version: Schema.String })

describe('kitman runner start', () => {
  it.live('signs in with its own credential, with no owner session, and registers its replica and heartbeats', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const kitman = fakeKitman()
        yield* storeRunnerCredential

        yield* failureMessage(start(kitman.fetch))

        expect(kitman.calls.map(call => call.route)).toEqual([
          'POST /v1/runners/runner-1/heartbeat',
          'POST /v1/runners/runner-1/replicas',
          'POST /v1/runners/runner-1/heartbeat',
          'POST /v1/runners/runner-1/replicas/replica-1/heartbeat',
          'POST /v1/runners/runner-1/replicas/replica-1/stop'
        ])
        expect(kitman.calls[2]?.body).toMatchObject({ problems: [] })

        for (const call of kitman.calls) expect(call.authorization).toMatch(/^Bearer ey/)
      })
    )
  )

  it.live('reports no problems as it starts however full the disk of the machine running the tests is', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* makeDir(`${home}/bin`)
        yield* writeText(
          `${home}/bin/df`,
          "#!/bin/sh\necho 'Filesystem 1024-blocks Used Available Capacity Mounted on'\necho '/dev/host 1000000000 999000000 1000000 100% /'\n",
          { mode: 0o755 }
        )

        yield* Effect.acquireRelease(
          Effect.sync(() => prependToPath(`${home}/bin`)),
          previous => Effect.sync(() => setPath(previous))
        )

        const kitman = fakeKitman()
        yield* storeRunnerCredential

        yield* failureMessage(start(kitman.fetch))

        expect(kitman.calls[2]?.body).toMatchObject({ problems: [] })
      })
    )
  )

  it.live('asks the Docker of the machine running the tests nothing as it starts, however slowly that answers', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* makeDir(`${home}/bin`)
        yield* writeText(`${home}/bin/docker`, `#!/bin/sh\necho "docker $*" >> "${home}/docker.log"\nexec sleep 60\n`, {
          mode: 0o755
        })

        yield* Effect.acquireRelease(
          Effect.sync(() => prependToPath(`${home}/bin`)),
          previous => Effect.sync(() => setPath(previous))
        )

        yield* storeRunnerCredential

        yield* failureMessage(start(fakeKitman().fetch))

        expect(yield* readText(`${home}/docker.log`).pipe(Effect.orElseSucceed(() => ''))).toBe('')
      })
    )
  )

  it.live('reports the version it runs on every heartbeat, and the new one once it restarts on it', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential

        const reportedVersions = (calls: readonly Call[]) =>
          calls.flatMap(({ route, body }) =>
            route === 'POST /v1/runners/runner-1/heartbeat' && Schema.is(ReportedVersion)(body) ? [body.version] : []
          )

        const before = fakeKitman()
        yield* failureMessage(
          start(before.fetch).pipe(Effect.provideService(RunningKitmanVersion, '0.10.51-101-gbd2b2002'))
        )

        const after = fakeKitman()
        yield* failureMessage(
          start(after.fetch).pipe(Effect.provideService(RunningKitmanVersion, '0.10.51-112-g3fbb44e6'))
        )

        expect(reportedVersions(before.calls)).toEqual(['0.10.51-101-gbd2b2002', '0.10.51-101-gbd2b2002'])
        expect(reportedVersions(after.calls)).toEqual(['0.10.51-112-g3fbb44e6', '0.10.51-112-g3fbb44e6'])
      })
    )
  )

  const problems = [
    {
      problem: 'credential_missing',
      credential: false,
      answer: () => undefined,
      fix: ['kitman pair']
    },
    {
      problem: 'credential_refused',
      credential: true,
      answer: (route: string) =>
        route === 'POST /v1/runners/runner-1/heartbeat'
          ? Response.json({ error: { code: 'agent_revoked', message: 'Agent revoked' } }, { status: 401 })
          : undefined,
      fix: ['kitman pair']
    },
    {
      problem: 'runner_removed',
      credential: true,
      answer: (route: string) =>
        route === 'POST /v1/runners/runner-1/heartbeat'
          ? Response.json({ error: { code: 'not_found', message: 'Runner not found' } }, { status: 404 })
          : undefined,
      fix: ['kitman pair', 'kitman runner remove']
    }
  ] as const

  for (const { problem, credential, answer, fix } of problems)
    it.effect(`stops with exit 0 on ${problem}, printing it and its fix, and never uses the owner session`, () =>
      cliTest(() =>
        Effect.gen(function* () {
          const kitman = fakeKitman(answer)
          yield* ownerSession

          if (credential) yield* storeRunnerCredential

          expect((yield* runAdvancing(start(kitman.fetch))).failure).toBeUndefined()

          const printed = yield* loggedErrors

          expect(printed).toContain(problem)

          for (const command of fix) expect(printed).toContain(command)
          expect(kitman.calls.filter(call => call.authorization === 'Bearer owner-token')).toEqual([])
          expect(kitman.calls.filter(call => call.route !== 'POST /v1/runners/runner-1/heartbeat')).toEqual([])
        })
      )
    )

  const outdated = (route: string) =>
    route === 'POST /v1/runners/runner-1/heartbeat'
      ? Response.json(
          { error: { code: 'client_protocol_outdated', message: 'Install the Kitman that speaks protocol 6.' } },
          { status: 426 }
        )
      : undefined

  const containers = [
    { where: 'on a host', inContainer: false },
    { where: 'in a container', inContainer: true }
  ] as const

  for (const { where, inContainer } of containers)
    it.effect(
      `${inContainer ? 'stops on update_required' : 'installs the release Kitman serves and exits onto it'} when Kitman refuses its client protocol as it starts ${where}`,
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const release = runnerRelease(apiUrl, 'v2.0.0')
            const kitman = fakeKitman(route => outdated(route) ?? release.answer(route.replace(/^GET /u, '')))
            yield* storeRunnerCredential
            yield* makeDir(`${home}/.local/bin`, { recursive: true })
            yield* writeText(`${home}/.dockerenv`, '')

            const { failure } = yield* runAdvancing(
              start(kitman.fetch).pipe(
                Effect.provideService(ContainerMarkers, inContainer ? [`${home}/.dockerenv`] : [])
              )
            )

            if (inContainer) {
              expect(failure).toBeUndefined()
              expect(yield* loggedErrors).toContain('update_required')
            } else expect(failure).toContain('Updated to kitman v2.0.0')

            expect(kitman.calls.map(call => call.route)).toEqual([
              'POST /v1/runners/runner-1/heartbeat',
              ...(inContainer ? [] : ['GET /v1/runner-release', expect.stringMatching(/^GET \/v1\/runner-release\//u)])
            ])
          })
        )
    )

  for (const { where, inContainer } of containers)
    it.effect(
      `starts again 10 minutes later when the Kitman refusing its client protocol serves no newer kitman, as an old API task does mid-deploy, ${where}`,
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const release = runnerRelease(apiUrl, 'v2.0.0')

            const kitman = fakeKitman(
              (route, nth) => (nth === 1 ? outdated(route) : undefined) ?? release.answer(route.replace(/^GET /u, ''))
            )

            yield* storeRunnerCredential
            yield* makeDir(`${home}/.local/bin`, { recursive: true })
            yield* writeText(`${home}/.dockerenv`, '')

            const { seconds, failure } = yield* runAdvancing(
              start(kitman.fetch).pipe(
                Effect.provideService(ContainerMarkers, inContainer ? [`${home}/.dockerenv`] : []),
                Effect.provideService(RunningKitmanVersion, 'v2.0.0')
              ),
              900
            )

            expect(failure).toContain('open the Runner RPC')
            expect(seconds).toBeGreaterThanOrEqual(600)

            expect(kitman.calls.map(call => call.route).slice(0, 4)).toEqual([
              'POST /v1/runners/runner-1/heartbeat',
              'GET /v1/runner-release',
              'POST /v1/runners/runner-1/heartbeat',
              'POST /v1/runners/runner-1/replicas'
            ])
          })
        )
    )

  const following = (releaseChannel: string) => (route: string) =>
    route === 'POST /v1/runners/runner-1/heartbeat' ? Response.json({ ...personalRunner, releaseChannel }) : undefined

  it.effect(
    'installs the release candidate Kitman serves when refused as it starts, once a heartbeat said its Workspace follows next',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          yield* storeRunnerCredential
          yield* makeDir(`${home}/.local/bin`, { recursive: true })

          // Its Workspace moves to next after the Runner started: only a later heartbeat says so.
          const before = fakeKitman((route, nth) => following(nth === 1 ? 'stable' : 'next')(route))
          yield* failureMessage(start(before.fetch).pipe(Effect.provideService(ContainerMarkers, [])))

          const release = runnerRelease(apiUrl, 'v2.0.0-rc.1')
          const kitman = fakeKitman(route => outdated(route) ?? release.answer(route.replace(/^GET /u, '')))

          const { failure } = yield* runAdvancing(
            start(kitman.fetch).pipe(
              Effect.provideService(ContainerMarkers, []),
              Effect.provideService(RunningKitmanVersion, 'v1.2.0')
            )
          )

          expect(failure).toContain('Updated to kitman v2.0.0-rc.1')
        })
      )
  )

  it.effect(
    'installs the release candidate Kitman serves when refused as it starts, after a run whose Workspace followed next throughout',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          yield* storeRunnerCredential
          yield* makeDir(`${home}/.local/bin`, { recursive: true })

          const before = fakeKitman(following('next'))
          yield* failureMessage(start(before.fetch).pipe(Effect.provideService(ContainerMarkers, [])))

          const release = runnerRelease(apiUrl, 'v2.0.0-rc.1')
          const kitman = fakeKitman(route => outdated(route) ?? release.answer(route.replace(/^GET /u, '')))

          const { failure } = yield* runAdvancing(
            start(kitman.fetch).pipe(
              Effect.provideService(ContainerMarkers, []),
              Effect.provideService(RunningKitmanVersion, 'v1.2.0')
            )
          )

          expect(failure).toContain('Updated to kitman v2.0.0-rc.1')
        })
      )
  )

  it.effect('keeps its kitman when refused as it starts while Kitman serves a release candidate, on stable', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        yield* makeDir(`${home}/.local/bin`, { recursive: true })

        const before = fakeKitman(following('stable'))
        yield* failureMessage(start(before.fetch).pipe(Effect.provideService(ContainerMarkers, [])))

        const release = runnerRelease(apiUrl, 'v2.0.0-rc.1')

        const kitman = fakeKitman(
          (route, nth) => (nth === 1 ? outdated(route) : undefined) ?? release.answer(route.replace(/^GET /u, ''))
        )

        const { seconds, failure } = yield* runAdvancing(
          start(kitman.fetch).pipe(
            Effect.provideService(ContainerMarkers, []),
            Effect.provideService(RunningKitmanVersion, 'v1.2.0')
          ),
          900
        )

        expect(failure).toContain('open the Runner RPC')
        expect(seconds).toBeGreaterThanOrEqual(600)
      })
    )
  )

  it.effect('installs the release candidate Kitman serves when refused for its claims while it runs, on next', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const release = runnerRelease(apiUrl, 'v2.0.0-rc.1')
        const kitman = fakeKitman(route => following('next')(route) ?? release.answer(route.replace(/^GET /u, '')))
        const rpc = yield* fakeRunnerRpc(undefined, Effect.succeed(false), protocolRefused)
        yield* storeRunnerCredential
        yield* makeDir(`${home}/.local/bin`, { recursive: true })

        const { failure } = yield* runAdvancing(
          start(kitman.fetch, rpc.open).pipe(
            Effect.provideService(ContainerMarkers, []),
            Effect.provideService(RunningKitmanVersion, 'v1.2.0')
          )
        )

        expect(failure).toContain('Updated to kitman v2.0.0-rc.1')
      })
    )
  )

  it.effect(
    'installs the release candidate Kitman serves when refused for its claims, once a heartbeat while it ran said next',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const release = runnerRelease(apiUrl, 'v2.0.0-rc.1')

          // The heartbeats as it starts say stable; the replica's periodic ones, every 10 seconds, say next.
          const kitman = fakeKitman(
            (route, nth) =>
              following(nth <= 2 ? 'stable' : 'next')(route) ?? release.answer(route.replace(/^GET /u, ''))
          )

          const refusedLater = Effect.sleep('30 seconds').pipe(Effect.andThen(Effect.fail(protocolRefused)))
          const rpc = yield* fakeRunnerRpc(undefined, Effect.succeed(false), undefined, refusedLater)
          yield* storeRunnerCredential
          yield* makeDir(`${home}/.local/bin`, { recursive: true })

          const { failure } = yield* runAdvancing(
            start(kitman.fetch, rpc.open).pipe(
              Effect.provideService(ContainerMarkers, []),
              Effect.provideService(RunningKitmanVersion, 'v1.2.0')
            )
          )

          expect(failure).toContain('Updated to kitman v2.0.0-rc.1')
        })
      )
  )

  it.effect('installs the release Kitman serves when Kitman refuses a later startup call for its client protocol', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const release = runnerRelease(apiUrl, 'v2.0.0')
        const bindings = 'GET /v1/workspaces/ws-1/repo-bindings'

        const kitman = fakeKitman(
          route =>
            (route === bindings ? outdated('POST /v1/runners/runner-1/heartbeat') : undefined) ??
            release.answer(route.replace(/^GET /u, ''))
        )

        yield* storeRunnerCredential
        yield* makeDir(`${home}/.local/bin`, { recursive: true })

        const { failure } = yield* runAdvancing(
          start(kitman.fetch, undefined, undefined, ['--team', 'team-1']).pipe(
            Effect.provideService(ContainerMarkers, [])
          )
        )

        expect(failure).toContain('Updated to kitman v2.0.0')
        expect(kitman.calls.map(call => call.route)).toContain(bindings)
      })
    )
  )

  for (const { where, inContainer } of containers)
    it.effect(
      `${inContainer ? 'stops on update_required' : 'installs the release Kitman serves and exits onto it'} when Kitman refuses its claims for its client protocol while it runs ${where}`,
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const release = runnerRelease(apiUrl, 'v2.0.0')
            const kitman = fakeKitman(route => release.answer(route.replace(/^GET /u, '')))
            const rpc = yield* fakeRunnerRpc(undefined, Effect.succeed(false), protocolRefused)
            yield* storeRunnerCredential
            yield* makeDir(`${home}/.local/bin`, { recursive: true })
            yield* writeText(`${home}/.dockerenv`, '')

            const { failure } = yield* runAdvancing(
              start(kitman.fetch, rpc.open).pipe(
                Effect.provideService(ContainerMarkers, inContainer ? [`${home}/.dockerenv`] : [])
              )
            )

            if (inContainer) {
              expect(failure).toBeUndefined()
              expect(yield* loggedErrors).toContain('update_required')
            } else expect(failure).toContain('Updated to kitman v2.0.0')

            const routes = kitman.calls.map(call => call.route)

            expect(routes.slice(0, 2)).toEqual([
              'POST /v1/runners/runner-1/heartbeat',
              'POST /v1/runners/runner-1/replicas'
            ])
            expect(routes.filter(route => route.startsWith('GET /v1/runner-release'))).toHaveLength(inContainer ? 0 : 2)
            expect(routes.at(-1)).toBe('POST /v1/runners/runner-1/replicas/replica-1/stop')
          })
        )
    )

  for (const { where, inContainer } of containers)
    it.effect(
      `${inContainer ? 'stops on update_required' : 'installs the release Kitman serves and exits onto it'} when Kitman starts refusing its replica heartbeat for its client protocol while it runs ${where}`,
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const release = runnerRelease(apiUrl, 'v2.0.0')
            const replicaHeartbeat = 'POST /v1/runners/runner-1/replicas/replica-1/heartbeat'

            const kitman = fakeKitman(
              (route, nth) =>
                (route === replicaHeartbeat && nth > 1
                  ? Response.json(
                      {
                        error: {
                          code: 'client_protocol_outdated',
                          message: 'Install the Kitman that speaks protocol 6.'
                        }
                      },
                      { status: 426 }
                    )
                  : undefined) ?? release.answer(route.replace(/^GET /u, ''))
            )

            const rpc = yield* fakeRunnerRpc(
              undefined,
              Effect.succeed(false),
              undefined,
              Effect.as(Effect.sleep('1 second'), {})
            )

            yield* storeRunnerCredential
            yield* makeDir(`${home}/.local/bin`, { recursive: true })
            yield* writeText(`${home}/.dockerenv`, '')

            const { failure } = yield* runAdvancing(
              start(kitman.fetch, rpc.open).pipe(
                Effect.provideService(ContainerMarkers, inContainer ? [`${home}/.dockerenv`] : [])
              )
            )

            if (inContainer) {
              expect(failure).toBeUndefined()
              expect(yield* loggedErrors).toContain('update_required')
            } else expect(failure).toContain('Updated to kitman v2.0.0')

            const routes = kitman.calls.map(call => call.route)

            expect(routes.filter(route => route === replicaHeartbeat)).toHaveLength(2)
            expect(routes.filter(route => route.startsWith('GET /v1/runner-release'))).toHaveLength(inContainer ? 0 : 2)
            expect(routes.at(-1)).toBe('POST /v1/runners/runner-1/replicas/replica-1/stop')
          })
        )
    )

  const offeredUpdate: RunnerRpcClient['listen'] = (_, onSignal) =>
    Effect.andThen(onSignal(UpdateAvailable.make({ version: 'v2.0.0' })), Effect.never)

  it.effect('installs the newer release Kitman offers it, with no protocol change, and exits onto it', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const release = runnerRelease(apiUrl, 'v2.0.0')
        const kitman = fakeKitman(route => release.answer(route.replace(/^GET /u, '')))

        const rpc = yield* fakeRunnerRpc(
          undefined,
          undefined,
          undefined,
          Effect.as(Effect.sleep('1 second'), {}),
          offeredUpdate
        )

        yield* storeRunnerCredential
        yield* makeDir(`${home}/.local/bin`, { recursive: true })

        const { failure } = yield* runAdvancing(
          start(kitman.fetch, rpc.open).pipe(
            Effect.provideService(ContainerMarkers, []),
            Effect.provideService(RunningKitmanVersion, 'v1.9.0')
          )
        )

        expect(failure).toContain('Updated to kitman v2.0.0')
        expect(kitman.calls.map(call => call.route).at(-1)).toBe('POST /v1/runners/runner-1/replicas/replica-1/stop')
      })
    )
  )

  const updatedUnits = [
    { unit: 'starts this Runner', execStart: '/usr/bin/kitman runner start runner-1', mainPid: 1, restarts: true },
    { unit: 'runs another program', execStart: '/usr/bin/ssh-agent -D', mainPid: 1, restarts: false },
    { unit: 'runs this process by a script', execStart: '/opt/start.sh', mainPid: process.pid, restarts: true }
  ]

  for (const { unit, execStart, mainPid, restarts } of updatedUnits)
    it.effect(`updated under systemd, it ${restarts ? 'restarts' : 'leaves'} the unit of its name, which ${unit}`, () =>
      cliTest(
        home =>
          Effect.gen(function* () {
            const unitName = 'kitman-runner-runner-1.service'
            const release = runnerRelease(apiUrl, 'v2.0.0')
            const kitman = fakeKitman(route => outdated(route) ?? release.answer(route.replace(/^GET /u, '')))
            const services = fakeServiceManager('linux')
            services.shown.set(unitName, `MainPID=${mainPid}\n`)
            yield* storeRunnerCredential
            yield* makeDir(`${home}/.local/bin`, { recursive: true })
            yield* makeDir(`${home}/.config/systemd/user`, { recursive: true })
            yield* writeText(`${home}/.config/systemd/user/${unitName}`, `[Service]\nExecStart=${execStart}\n`)

            const { failure } = yield* runAdvancing(
              start(kitman.fetch).pipe(
                Effect.provideService(ContainerMarkers, []),
                Effect.provideService(ServiceManager, services.manager)
              )
            )

            expect(failure).toContain('Updated to kitman v2.0.0')
            expect(services.calls.includes(`systemctl --user restart ${unitName}`)).toBe(restarts)
          }),
        { INVOCATION_ID: 'invocation' }
      )
    )

  it.effect.each([
    { unit: 'that systemd loaded from another directory and runs another program', elsewhere: true },
    { unit: 'it cannot read', elsewhere: false }
  ])('updated under systemd, it leaves a unit of its name $unit', ({ elsewhere }) =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const unitName = 'kitman-runner-runner-1.service'
          const directory = `${home}/${elsewhere ? 'system' : '.config/systemd/user'}`
          const release = runnerRelease(apiUrl, 'v2.0.0')
          const kitman = fakeKitman(route => outdated(route) ?? release.answer(route.replace(/^GET /u, '')))
          const services = fakeServiceManager('linux')
          services.shown.set(unitName, `FragmentPath=${directory}/${unitName}\nMainPID=1\n`)
          yield* storeRunnerCredential
          yield* makeDir(`${home}/.local/bin`, { recursive: true })
          yield* makeDir(directory, { recursive: true })
          yield* writeText(`${directory}/${unitName}`, '[Service]\nExecStart=/usr/bin/ssh-agent -D\n')

          const { failure } = yield* runAdvancing(
            start(kitman.fetch).pipe(
              Effect.provideService(ContainerMarkers, []),
              Effect.provideService(ServiceManager, services.manager),
              elsewhere ? effect => effect : withUnreadable(`${directory}/${unitName}`)
            )
          )

          expect(failure).toContain('Updated to kitman v2.0.0')
          expect(services.calls).not.toContain(`systemctl --user restart ${unitName}`)
        }),
      { INVOCATION_ID: 'invocation' }
    )
  )

  it.effect('in a container, reports update_required for the newer release Kitman offers it and keeps claiming', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const release = runnerRelease(apiUrl, 'v2.0.0')
        const kitman = fakeKitman(route => release.answer(route.replace(/^GET /u, '')))
        const rpc = yield* fakeRunnerRpc(undefined, undefined, undefined, undefined, offeredUpdate)
        yield* storeRunnerCredential
        yield* writeText(`${home}/.dockerenv`, '')

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, rpc.open).pipe(
            Effect.provideService(ContainerMarkers, [`${home}/.dockerenv`]),
            Effect.provideService(RunningKitmanVersion, 'v1.9.0')
          )
        )

        const reportedUpdateRequired = () =>
          heartbeatProblems(kitman.calls).some(problems =>
            problems.some(problem => Schema.is(Schema.Struct({ code: Schema.Literal('update_required') }))(problem))
          )

        for (let seconds = 0; !reportedUpdateRequired() && seconds < 600; seconds += 1) {
          yield* settle
          yield* TestClock.adjust('1 second')
        }

        expect(runner.pollUnsafe()).toBeUndefined()
        yield* Fiber.interrupt(runner)

        expect(heartbeatProblems(kitman.calls).at(-1)).toEqual([
          expect.objectContaining({ code: 'update_required', fix: expect.stringContaining('kitman v2.0.0') })
        ])
        expect(
          kitman.calls.map(call => call.route).filter(route => route.startsWith('GET /v1/runner-release'))
        ).toEqual([])
      })
    )
  )

  it.effect('gives up on a Runner RPC that never opens within its bound, naming that step', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const kitman = fakeKitman()
        yield* storeRunnerCredential

        const opening = yield* Deferred.make<void>()

        const runner = yield* Effect.forkChild(
          failureMessage(start(kitman.fetch, () => Effect.andThen(Deferred.succeed(opening, undefined), Effect.never)))
        )

        // Starting up takes real time, so the clock moves only once the RPC is being opened.
        yield* Effect.raceFirst(Deferred.await(opening), Fiber.join(runner))
        yield* TestClock.adjust('1 minute')

        expect(yield* Fiber.join(runner)).toContain('open the Runner RPC')
      })
    )
  )

  it.effect('retries a 503 on its first heartbeat and keeps starting', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const kitman = fakeKitman((route, nth) =>
          route === 'POST /v1/runners/runner-1/heartbeat' && nth === 1
            ? new Response('restarting', { status: 503 })
            : undefined
        )

        yield* storeRunnerCredential

        const { failure } = yield* runAdvancing(start(kitman.fetch))

        expect(kitman.calls.map(call => call.route).slice(0, 3)).toEqual([
          'POST /v1/runners/runner-1/heartbeat',
          'POST /v1/runners/runner-1/heartbeat',
          'POST /v1/runners/runner-1/replicas'
        ])
        expect(failure).toContain('open the Runner RPC')
      })
    )
  )

  it.effect('retries a 503 from the Runner RPC as it opens, and keeps starting', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const kitman = fakeKitman()
        let opened = 0
        yield* storeRunnerCredential

        const { failure } = yield* runAdvancing(
          start(kitman.fetch, () =>
            Effect.suspend((): Effect.Effect<never, Error> =>
              (opened += 1) === 1
                ? Effect.fail(new RunnerRpcError({ code: 'unavailable', message: 'restarting', status: 503 }))
                : Effect.fail(new CliError({ message: 'no RPC' }))
            )
          )
        )

        expect(opened).toBe(2)
        expect(failure).toContain('no RPC')
      })
    )
  )

  for (const status of [401, 403])
    it.effect(`stops with exit 0 on credential_refused when the Runner RPC refuses it with ${status} as it opens`, () =>
      cliTest(() =>
        Effect.gen(function* () {
          const kitman = fakeKitman()
          yield* storeRunnerCredential

          const { failure } = yield* runAdvancing(
            start(kitman.fetch, () =>
              Effect.fail(new RunnerRpcError({ code: 'runner_identity_revoked', message: 'revoked', status }))
            )
          )

          const printed = yield* loggedErrors

          expect(failure).toBeUndefined()
          expect(printed).toContain('credential_refused')
          expect(printed).toContain('kitman pair')
        })
      )
    )

  const sandboxes = [
    {
      sandbox: 'srt',
      settings: undefined,
      // A host with bubblewrap alone, and a control plane that keeps no settings.
      probe: (command: string, args: readonly string[]) =>
        Effect.succeed(command === 'bwrap' || args.join(' ').endsWith('-v bwrap')),
      missing: 'socat is not installed; ripgrep (rg) is not installed',
      fix: 'kitman runner settings'
    },
    {
      sandbox: 'srt',
      settings: { sandbox: 'srt' },
      // A host with bubblewrap alone.
      probe: (command: string, args: readonly string[]) =>
        Effect.succeed(command === 'bwrap' || args.join(' ').endsWith('-v bwrap')),
      missing: 'socat is not installed; ripgrep (rg) is not installed',
      fix: 'sudo apt install bubblewrap socat ripgrep'
    },
    {
      sandbox: 'docker',
      settings: { sandbox: 'docker' },
      // A host whose docker daemon answers.
      probe: (command: string) => Effect.succeed(command === 'docker'),
      missing: 'its settings name no Docker image',
      fix: 'a Docker image pinned by digest in its settings'
    }
  ] as const

  for (const { sandbox, settings, probe, missing, fix } of sandboxes)
    it.live(
      `a personal Runner without \`${sandbox}\`, ${settings === undefined ? 'its default' : 'the one its settings give'}, reports sandbox_missing and stops with exit 0`,
      () =>
        cliTest(() =>
          Effect.gen(function* () {
            const kitman = fakeKitman(settings === undefined ? undefined : withSettings(() => settings))
            yield* storeRunnerCredential

            expect(yield* failureMessage(start(kitman.fetch, undefined, probe))).toBeUndefined()

            expect(kitman.calls.map(call => call.route)).toEqual([
              'POST /v1/runners/runner-1/heartbeat',
              'POST /v1/runners/runner-1/heartbeat'
            ])
            expect(kitman.calls[1]?.body).toMatchObject({
              problems: [
                {
                  code: 'sandbox_missing',
                  message: expect.stringContaining(missing),
                  fix: expect.stringContaining(fix)
                }
              ]
            })

            const printed = yield* loggedErrors

            expect(printed).toContain('sandbox_missing')
            expect(printed).toContain(fix)
          })
        )
    )

  it.live(
    'reports the settings its environment variables give at its first heartbeat, and warns of each one Kitman keeps now',
    () =>
      cliTest(
        () =>
          Effect.gen(function* () {
            const kitman = fakeKitman(withSettings(() => ({ ioConcurrency: 2 })))
            yield* storeRunnerCredential

            yield* failureMessage(start(kitman.fetch))

            expect(kitman.calls[0]?.body).not.toHaveProperty('environmentSettings')
            expect(kitman.calls[1]).toMatchObject({
              route: 'POST /v1/runners/runner-1/heartbeat',
              body: { environmentSettings: { ioConcurrency: 8, checkHosts: ['registry.npmjs.org'] } }
            })

            const printed = yield* loggedErrors

            expect(printed).toContain('KITMAN_RUNNER_CONCURRENCY is deprecated and ignored')
            expect(printed).toContain("this Runner's ioConcurrency (2)")
            expect(printed).toContain('KITMAN_RUNNER_CHECK_HOSTS is deprecated and ignored')
          }),
        { KITMAN_RUNNER_CONCURRENCY: '3', KITMAN_RUNNER_CHECK_HOSTS: 'registry.npmjs.org' }
      )
  )

  it.live('sends a control plane that keeps no settings none, and takes them from its environment variables', () =>
    cliTest(
      () =>
        Effect.gen(function* () {
          const kitman = fakeKitman()
          yield* storeRunnerCredential

          yield* failureMessage(start(kitman.fetch))

          const heartbeats = kitman.calls.filter(call => call.route === 'POST /v1/runners/runner-1/heartbeat')

          expect(heartbeats).toHaveLength(2)

          for (const heartbeat of heartbeats) {
            expect(heartbeat.body).not.toHaveProperty('environmentSettings')
            expect(heartbeat.body).not.toHaveProperty('appliedSettings')
          }

          expect(kitman.calls.find(call => call.route === 'POST /v1/runners/runner-1/replicas')?.body).toMatchObject({
            capacity: { ioConcurrency: 8 }
          })
          expect(yield* loggedErrors).not.toContain('deprecated')
        }),
      { KITMAN_RUNNER_CONCURRENCY: '3' }
    )
  )

  it.live('starts in a sandbox it has when its settings give one this machine lacks, and reports sandbox_missing', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const kitman = fakeKitman(withSettings(() => ({ sandbox: 'docker' })))
        yield* storeRunnerCredential

        yield* failureMessage(start(kitman.fetch))

        expect(kitman.calls.map(call => call.route)).toContain('POST /v1/runners/runner-1/replicas')
        expect(kitman.calls[2]).toMatchObject({
          route: 'POST /v1/runners/runner-1/heartbeat',
          body: {
            problems: [
              expect.objectContaining({ code: 'sandbox_missing', message: expect.stringContaining('docker') })
            ],
            appliedSettings: { sandbox: 'srt' }
          }
        })
      })
    )
  )

  for (const via of ['--credential-file', 'KITMAN_RUNNER_CREDENTIAL_FILE'] as const)
    it.live(`signs in with the credential file ${via} names, for the API and Runner it holds, storing no session`, () =>
      cliTest(home =>
        Effect.gen(function* () {
          const kitman = fakeKitman()
          const file = `${home}/mounted/runner.json`
          const keyPair = yield* generateAgentKeyPair

          yield* makeDir(`${home}/mounted`)
          yield* writeText(
            file,
            encodeJsonStringSync({ apiUrl, runnerId: 'runner-1', agentId: 'agent-1', hostId: 'host-1', ...keyPair })
          )

          const args =
            via === '--credential-file' ? ['runner', 'start', '--credential-file', file] : ['runner', 'start']

          const failure = yield* failureMessage(
            runEffect(args).pipe(
              withFetch(kitman.fetch),
              Effect.provideService(OpenRunnerRpc, () => Effect.fail(new CliError({ message: 'no RPC' }))),
              Effect.provideService(SandboxHostProbe, Effect.succeed(srtHost)),
              Effect.provideService(
                ConfigProvider.ConfigProvider,
                ConfigProvider.fromEnvRecord({
                  HOME: home,
                  XDG_CONFIG_HOME: home,
                  ...(via === 'KITMAN_RUNNER_CREDENTIAL_FILE' ? { KITMAN_RUNNER_CREDENTIAL_FILE: file } : undefined)
                })
              )
            )
          )

          expect(failure).toContain('open the Runner RPC')
          expect(kitman.calls.map(call => call.route).slice(0, 2)).toEqual([
            'POST /v1/runners/runner-1/heartbeat',
            'POST /v1/runners/runner-1/replicas'
          ])

          expect(kitman.calls[0]?.body).toMatchObject({ container: true })

          for (const call of kitman.calls) expect(call.authorization).toMatch(/^Bearer ey/)
          expect(yield* readAuthStore()).toEqual({ sessions: {} })
        })
      )
    )
})

type FakeCore = ReturnType<typeof makeFakeHerdrCore>

/** Runs `effect` with `core` as herdr-core, recording the session each opening names. */
const onCore = (core: HerdrCoreValue | FakeCore, sessions: (string | undefined)[] = []) =>
  Effect.provideService(OpenHerdrCore, (options: { readonly session?: string }) => {
    sessions.push(options.session)

    return 'layer' in core ? Effect.provide(Effect.service(HerdrCore), core.layer) : Effect.succeed(core)
  })

const onConnection = <A, E>(
  core: FakeCore,
  use: (connection: Effect.Success<HerdrCoreValue['connect']>) => Effect.Effect<A, E>
) =>
  Effect.gen(function* () {
    return yield* use(yield* (yield* HerdrCore).connect)
  }).pipe(Effect.scoped, Effect.provide(core.layer))

const terminalsOf = (core: FakeCore) => onConnection(core, connection => connection.list({ all: true }))

const sharedRunner = { ...personalRunner, ownership: { kind: 'team', teamId: 'team-1' } }

const asShared = (route: string) =>
  route === 'POST /v1/runners/runner-1/heartbeat' ? Response.json(sharedRunner) : undefined

const prompt = 'Draft the plan'

const agentStep: AgentStepWorkUnit = {
  kind: 'agent_step',
  workspaceId: 'workspace-1',
  id: 'attempt-1',
  teamId: 'team-1',
  runId: 'run-1',
  stepKey: 'draft',
  resourceClass: 'io',
  attempt: 1,
  lease: {
    leaseOwnerId: 'runner-1',
    runnerReplicaId: 'replica-1',
    leaseId: 'lease-1',
    attempt: 1,
    fencingToken: '1',
    capacitySlot: 'slot-1',
    leaseExpiresAt: '2999-01-01T00:00:00.000Z',
    lastHeartbeatAt: '2999-01-01T00:00:00.000Z'
  },
  brief: { stepAttemptId: 'attempt-1', harness: 'pi', prompt, outputSchema: { type: 'object' } },
  stepCredential: 'step-credential',
  checkout: 'none'
}

/** A Verification of its own repository, whose clone asks Kitman for that repository's credential first. */
const verification = (id: string, capacitySlot: string): VerificationWorkUnit => ({
  kind: 'verification',
  workspaceId: 'workspace-1',
  id,
  runId: `run-${id}`,
  stepKey: id,
  resourceClass: 'compute',
  lease: { ...agentStep.lease, leaseId: `lease-${id}`, capacitySlot },
  repoBinding: {
    id: `repo-${id}`,
    provider: 'gitlab',
    host: 'gitlab.test',
    owner: 'team',
    name: id,
    defaultTargetBranch: 'main'
  },
  revision: 'main',
  checks: []
})

const protocolRefused = new RunnerRpcError({
  code: 'client_protocol_outdated',
  message: 'Install the Kitman that speaks protocol 6.',
  status: 426
})

/**
 * A Runner RPC that hands out `work` on the first claim and `noWork` after, or refuses every claim with `claimRefusal`. Its heartbeat reports the Output submitted
 * once `outputSubmitted` says so; `claimed` resolves at the first claim and `completed` with the first completion. Its
 * `listen` hands out the replica's signals.
 */
const fakeRunnerRpc = (
  work: AgentStepWorkUnit | undefined,
  outputSubmitted: Effect.Effect<boolean> = Effect.succeed(false),
  claimRefusal?: RunnerRpcError,
  noWork: ReturnType<RunnerRpcClient['claim']> = Effect.never,
  listen: RunnerRpcClient['listen'] = () => Effect.never
) =>
  Effect.gen(function* () {
    const claimed = yield* Deferred.make<void>()
    const completed = yield* Deferred.make<Parameters<RunnerRpcClient['complete']>[0]>()
    let claims = 0

    const rpc: RunnerRpcClient = {
      ...idleRunnerRpc,
      claim: () =>
        Effect.andThen(Deferred.succeed(claimed, undefined), () => {
          if (claimRefusal !== undefined) return Effect.fail(claimRefusal)

          return (claims += 1) === 1 && work !== undefined ? Effect.succeed({ workUnit: work }) : noWork
        }),
      heartbeat: () => Effect.map(outputSubmitted, submitted => ({ settled: false, outputSubmitted: submitted })),
      complete: completion => Deferred.succeed(completed, completion).pipe(Effect.asVoid),
      listen
    }

    return { open: () => Effect.succeed(rpc), claimed: Deferred.await(claimed), completed: Deferred.await(completed) }
  })

const sandboxSettings = [
  { setting: 'no sandbox setting', settings: undefined, env: {}, inSrt: true },
  {
    setting: 'sandbox host, which its machine allows',
    settings: { sandbox: 'host' },
    env: { KITMAN_RUNNER_ALLOW_FULL_ACCESS: '1' },
    inSrt: false
  },
  { setting: 'sandbox host, which its machine does not allow', settings: { sandbox: 'host' }, env: {}, inSrt: true },
  {
    setting: 'KITMAN_RUNNER_SANDBOX=host and a control plane that keeps no settings',
    settings: undefined,
    env: { KITMAN_RUNNER_SANDBOX: 'host' },
    inSrt: false
  }
] as const

describe('the process kitman runner start runs its Runner in', () => {
  /** `runner start` as a person runs it; the programs it starts, none of which runs. */
  const started = (args: readonly string[], markers: readonly string[]) =>
    Effect.gen(function* () {
      const kitman = fakeKitman()
      const programs: (readonly string[])[] = []
      yield* storeRunnerCredential

      const failure = yield* failureMessage(
        runEffect(['runner', 'start', ...args]).pipe(
          withFetch(kitman.fetch),
          Effect.provideService(RunnerSupervision, 'worker'),
          Effect.provideService(ContainerMarkers, markers),
          Effect.provideService(OpenRunnerRpc, () => Effect.fail(new CliError({ message: 'no RPC' }))),
          Effect.provideService(SandboxHostProbe, Effect.succeed(srtHost)),
          Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, spawner =>
            ChildProcessSpawner.make(command => {
              if (!ChildProcess.isStandardCommand(command) || command.command !== process.execPath)
                return spawner.spawn(command)

              programs.push(command.args.map(String))

              return spawner.spawn(ChildProcess.make('false', []))
            })
          )
        )
      )

      return { failure, programs, routes: kitman.calls.map(({ route }) => route) }
    })

  it.live('is a worker of its own on a machine, started with the same arguments', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const args = ['runner-1', '--api-url', apiUrl]
        const { failure, programs, routes } = yield* started(args, [])

        expect(programs).toHaveLength(1)
        expect(programs[0]?.slice(-5)).toEqual(['runner', 'start', ...args])
        expect(routes).toEqual([])
        expect(failure).toContain('exited with code 1')
      })
    )
  )

  it.live('is itself in a container', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* writeText(`${home}/.dockerenv`, '')
        const { programs, routes } = yield* started(['runner-1', '--api-url', apiUrl], [`${home}/.dockerenv`])

        expect(programs).toEqual([])
        expect(routes).toContain('POST /v1/runners/runner-1/replicas')
      })
    )
  )

  it.live('is itself with a credential file', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const file = `${home}/runner.json`
        const keyPair = yield* generateAgentKeyPair

        yield* writeText(
          file,
          encodeJsonStringSync({ apiUrl, runnerId: 'runner-1', agentId: 'agent-1', hostId: 'host-1', ...keyPair })
        )

        const { programs, routes } = yield* started(['--credential-file', file], [])

        expect(programs).toEqual([])
        expect(routes).toContain('POST /v1/runners/runner-1/replicas')
      })
    )
  )
})

describe('kitman runner start on herdr-core', () => {
  for (const { setting, settings, env, inSrt } of sandboxSettings)
    it.live(
      `runs an agent Step to its Output in a herdr-core terminal, ${inSrt ? 'in srt' : 'on the host'}, with ${setting}`,
      () =>
        cliTest(
          home =>
            Effect.gen(function* () {
              const core = makeFakeHerdrCore()
              const sessions: (string | undefined)[] = []
              yield* stubCommands(home)
              yield* storeRunnerCredential

              const rpc = yield* fakeRunnerRpc(
                agentStep,
                Effect.sync(() => core.calls.some(call => call.method === 'terminal.send'))
              )

              const kitman = fakeKitman(settings === undefined ? undefined : withSettings(() => settings))
              const runner = yield* Effect.forkChild(start(kitman.fetch, rpc.open).pipe(onCore(core, sessions)))
              const completion = yield* rpc.completed
              yield* Fiber.interrupt(runner)

              expect(completion).toMatchObject({ workUnitId: 'attempt-1', outcome: { status: 'completed' } })
              expect(core.calls.filter(call => call.method === 'terminal.run')).toEqual([
                {
                  method: 'terminal.run',
                  params: expect.objectContaining({
                    labels: expect.objectContaining({ 'kitman.runner': 'runner-1', 'kitman.attempt': 'attempt-1' })
                  })
                }
              ])
              // The brief went into the Harness's system prompt; the message only starts the work.
              expect(core.calls.filter(call => call.method === 'terminal.send').map(call => call.params.text)).toEqual([
                'Your Kitman Step brief is in your system prompt. Start the work it describes.'
              ])
              expect(yield* readText(`${home}/herdr.log`).pipe(Effect.orElseSucceed(() => ''))).toBe('')
              expect(sessions.length).toBeGreaterThan(0)
              expect(sessions.every(session => session === undefined)).toBe(true)
              expect(core.calls.map(call => call.method)).not.toContain('server.stop')
              expect(yield* terminalsOf(core)).toEqual([])

              const argv = core.calls.find(call => call.method === 'terminal.run')?.params.argv
              expect(argv).toEqual(
                inSrt ? expect.arrayContaining(['--settings', '--']) : expect.not.arrayContaining(['--settings'])
              )

              const refused = kitman.calls.some(
                call =>
                  call.route === 'POST /v1/runners/runner-1/heartbeat' &&
                  JSON.stringify(call.body).includes('full_access_refused')
              )

              expect(refused).toBe(settings?.sandbox === 'host' && inSrt)
            }),
          env
        )
    )

  const ReportedProblems = Schema.Struct({
    problems: Schema.Array(Schema.Struct({ code: Schema.String, fix: Schema.String }))
  })

  const reportedProblems = (calls: readonly Call[]) =>
    calls.flatMap(({ route, body }) =>
      route === 'POST /v1/runners/runner-1/heartbeat'
        ? Option.match(Schema.decodeUnknownOption(ReportedProblems)(body), {
            onNone: () => [],
            onSome: reported => reported.problems
          })
        : []
    )

  const storedOwnerLogin = Effect.gen(function* () {
    const { agentCredentials } = yield* readAuthStore()

    yield* writeAuthStore({
      sessions: { [apiUrl]: { accessToken: 'owner-token', refreshToken: 'owner-refresh' } },
      ...(agentCredentials === undefined ? undefined : { agentCredentials })
    })
  })

  const ownerLogins = [
    { login: 'refused', me: 401, token: 400, sandbox: 'host', reports: true },
    { login: 'refused, on a Runner whose agents run in srt', me: 401, token: 400, sandbox: 'srt', reports: false },
    { login: 'working', me: 200, token: 400, sandbox: 'host', reports: false },
    { login: 'not checkable, as Kitman limits refreshes', me: 401, token: 429, sandbox: 'host', reports: false },
    { login: 'not checkable, as Kitman is down', me: 503, token: 503, sandbox: 'host', reports: false }
  ] as const

  for (const { login, me, token, sandbox, reports } of ownerLogins)
    it.live(
      `${reports ? 'reports' : 'reports no'} cli_session_expired when the kitman login its agents use is ${login}`,
      () =>
        cliTest(
          () =>
            Effect.gen(function* () {
              yield* storeRunnerCredential
              yield* storedOwnerLogin

              const kitman = fakeKitman((route, nth) => {
                if (route === 'GET /v1/me')
                  return Response.json({ actorType: 'human', actorId: 'user-1', userId: 'user-1' }, { status: me })

                if (route === 'POST /v1/auth/oauth2/token')
                  return Response.json({ error: 'invalid_grant' }, { status: token })

                return withSettings(() => ({ sandbox }))(route, nth)
              })

              yield* failureMessage(start(kitman.fetch).pipe(onCore(makeFakeHerdrCore())))

              const codes = reportedProblems(kitman.calls).filter(problem => problem.code === 'cli_session_expired')

              expect(codes.length > 0).toBe(reports)
              expect(kitman.calls.some(call => call.route === 'GET /v1/me')).toBe(sandbox === 'host')

              if (reports) expect(codes[0]?.fix).toContain('kitman login')
            }),
          { KITMAN_RUNNER_ALLOW_FULL_ACCESS: '1' }
        )
    )

  const refusingLogin = (settings: (nth: number) => Partial<typeof defaultSettings>) =>
    fakeKitman((route, nth) => {
      if (route === 'GET /v1/me') return new Response(null, { status: 401 })

      if (route === 'POST /v1/auth/oauth2/token') return Response.json({ error: 'invalid_grant' }, { status: 400 })

      return withSettings(settings)(route, nth)
    })

  it.effect('closes cli_session_expired when its settings move its agents from the host to srt', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          yield* stubCommands(home)
          yield* storeRunnerCredential
          yield* storedOwnerLogin

          const rpc = yield* fakeRunnerRpc(undefined)
          // Its startup heartbeats read host; each later one reads srt.
          const kitman = refusingLogin(nth => ({ sandbox: nth <= 2 ? 'host' : 'srt' }))
          const runner = yield* Effect.forkChild(start(kitman.fetch, rpc.open).pipe(onCore(makeFakeHerdrCore())))

          const expired = () =>
            kitman.calls.flatMap(({ route, body }) =>
              route === 'POST /v1/runners/runner-1/heartbeat' && Schema.is(ReportedProblems)(body)
                ? [body.problems.some(problem => problem.code === 'cli_session_expired')]
                : []
            )

          // Starting up takes real time, so the clock moves only once it has registered its replica.
          const registered = () => kitman.calls.some(call => call.route === 'POST /v1/runners/runner-1/replicas')

          while (!registered() && runner.pollUnsafe() === undefined) yield* settle

          for (let second = 0; second < 240 && !(expired().includes(true) && expired().at(-1) === false); second += 1) {
            yield* settle
            yield* TestClock.adjust('1 second')
          }

          yield* Fiber.interrupt(runner)

          expect(expired()).toContain(true)
          expect(expired().at(-1)).toBe(false)
        }),
      { KITMAN_RUNNER_ALLOW_FULL_ACCESS: '1' }
    )
  )

  it.live('asks nothing about a login stored beside a Runner that signs in with a credential file', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const kitman = refusingLogin(() => ({ sandbox: 'host' }))
        const file = `${home}/runner.json`
        yield* storedOwnerLogin
        yield* writeText(
          file,
          encodeJsonStringSync({
            apiUrl,
            runnerId: 'runner-1',
            agentId: 'agent-1',
            hostId: 'host-1',
            ...(yield* generateAgentKeyPair)
          })
        )

        yield* failureMessage(
          runEffect(['runner', 'start', '--credential-file', file]).pipe(
            withFetch(kitman.fetch),
            Effect.provideService(OpenRunnerRpc, () => Effect.fail(new CliError({ message: 'no RPC' }))),
            Effect.provideService(SandboxHostProbe, Effect.succeed(srtHost)),
            onCore(makeFakeHerdrCore()),
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnvRecord({
                HOME: home,
                XDG_CONFIG_HOME: home,
                KITMAN_RUNNER_ALLOW_FULL_ACCESS: '1'
              })
            )
          )
        )

        expect(kitman.calls.map(call => call.route)).toContain('POST /v1/runners/runner-1/replicas')
        expect(kitman.calls.map(call => call.route)).not.toContain('GET /v1/me')
      })
    )
  )

  it.live('takes a concurrency change from a heartbeat at once, with no restart', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const core = makeFakeHerdrCore()
        yield* storeRunnerCredential

        const rpc = yield* fakeRunnerRpc(undefined)
        // Its startup heartbeats read concurrency 1; each later one reads 3.
        const kitman = fakeKitman(withSettings(nth => ({ ioConcurrency: nth <= 2 ? 1 : 3 })))
        const runner = yield* Effect.forkChild(start(kitman.fetch, rpc.open).pipe(onCore(core)))

        const capacities = () => replicaCapacities(kitman.calls)

        // Up to 40 seconds, well inside the test's timeout, so a busy machine's late heartbeats still arrive.
        yield* Effect.sleep('100 millis').pipe(Effect.repeat({ until: () => capacities().includes(3), times: 400 }))

        yield* Fiber.interrupt(runner)

        expect(capacities()[0]).toBe(1)
        expect(capacities()).toContain(3)

        const applied = kitman.calls.flatMap(call =>
          Option.match(Schema.decodeUnknownOption(AppliedConcurrency)(call.body), {
            onNone: () => [],
            onSome: body => [body.appliedSettings.ioConcurrency]
          })
        )

        expect(applied[0]).toBe(1)
      })
    )
  )

  it.live('takes a Priority change from a heartbeat at once, and reports the Priority its slice carries', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const priorities: RunnerPriority[] = []
        const core = makeFakeHerdrCore()
        yield* storeRunnerCredential

        const rpc = yield* fakeRunnerRpc(undefined)
        // Its startup heartbeats read normal; each later one reads background.
        const kitman = fakeKitman(withSettings(nth => ({ priority: nth <= 2 ? 'normal' : 'background' })))

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, rpc.open).pipe(
            onCore(core),
            Effect.provideService(RunnerMachine, Effect.succeed(scopedMachine(priorities)))
          )
        )

        const applied = () =>
          kitman.calls.flatMap(call =>
            Option.match(Schema.decodeUnknownOption(AppliedPriority)(call.body), {
              onNone: () => [],
              onSome: body => [body.appliedSettings]
            })
          )

        const background = () => applied().find(settings => settings.priority === 'background')

        yield* Effect.sleep('100 millis').pipe(Effect.repeat({ until: () => background() !== undefined, times: 400 }))

        yield* Fiber.interrupt(runner)

        expect(applied()[0]?.priority).toBe('normal')
        expect(background()).toBeDefined()
        expect(priorities).toEqual(['normal', 'background'])
      })
    )
  )

  it.live('takes a heartbeat setting at once on a machine whose systemd and Docker answer slowly', () =>
    cliTest(home =>
      Effect.gen(function* () {
        // Each answers only after the wait below; the Runner's startup there must not depend on them.
        yield* makeDir(`${home}/bin`)

        for (const command of ['systemd-run', 'systemctl', 'docker'])
          yield* writeText(`${home}/bin/${command}`, '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 })

        yield* Effect.acquireRelease(
          Effect.sync(() => prependToPath(`${home}/bin`)),
          previous => Effect.sync(() => setPath(previous))
        )

        const core = makeFakeHerdrCore()
        yield* storeRunnerCredential

        const rpc = yield* fakeRunnerRpc(undefined)
        const kitman = fakeKitman(withSettings(nth => ({ ioConcurrency: nth <= 2 ? 1 : 3 })))

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, rpc.open).pipe(
            onCore(core),
            Effect.provideService(RunnerDockerDaemon, 'probe'),
            Effect.provideService(RunnerStepContainers, dockerStepContainers)
          )
        )

        const capacities = () => replicaCapacities(kitman.calls)

        yield* Effect.sleep('100 millis').pipe(Effect.repeat({ until: () => capacities().includes(3), times: 400 }))

        yield* Fiber.interrupt(runner)

        expect(capacities()).toContain(3)
      })
    )
  )

  const SliceReport = Schema.Struct({
    problems: Schema.Array(Schema.Struct({ code: Schema.String })),
    appliedSettings: Schema.Struct({
      outsideSlice: Schema.optionalKey(Schema.Boolean),
      containersOutsideSlice: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            replicaId: Schema.String,
            replicaName: Schema.String,
            outside: Schema.Array(Schema.Struct({ containers: Schema.String, reason: Schema.String }))
          })
        )
      )
    })
  })

  const userManager = '0::/user.slice/user-1000.slice/user@1000.service'

  const placements = [
    {
      runs: 'as its service outside its slice',
      cgroup: `${userManager}/app.slice/kitman-runner-runner-1.service`,
      problem: true,
      outsideSlice: false
    },
    {
      runs: 'as its service in its slice',
      cgroup: `${userManager}/${runnerSliceName('runner-1')}/kitman-runner-runner-1.service`,
      problem: false,
      outsideSlice: false
    },
    { runs: 'from a terminal', cgroup: `${userManager}/app.slice/app-term.scope`, problem: false, outsideSlice: true }
  ]

  describe('with a systemd user manager', () => {
    for (const { runs, cgroup, problem, outsideSlice } of placements)
      it.live(
        `started ${runs}, it reports ${problem ? 'service_outside_slice' : 'no Problem'}${outsideSlice ? ', and that it runs outside its slice' : ''}`,
        () =>
          cliTest(home =>
            Effect.gen(function* () {
              const file = `${home}/cgroup`
              yield* writeText(file, `${cgroup}\n`)
              const core = makeFakeHerdrCore()
              yield* storeRunnerCredential

              const rpc = yield* fakeRunnerRpc(undefined)
              const kitman = fakeKitman(withSettings(() => ({})))

              const runner = yield* Effect.forkChild(
                start(kitman.fetch, rpc.open).pipe(
                  onCore(core),
                  Effect.provideService(RunnerMachine, Effect.succeed(scopedMachine())),
                  Effect.provideService(RunnerProcCgroupFile, file)
                )
              )

              const reported = () =>
                kitman.calls.flatMap(({ route, body }) =>
                  route === 'POST /v1/runners/runner-1/heartbeat'
                    ? Option.toArray(Schema.decodeUnknownOption(SliceReport)(body))
                    : []
                )

              yield* Effect.sleep('100 millis').pipe(Effect.repeat({ until: () => reported().length > 0, times: 400 }))
              yield* Fiber.interrupt(runner)

              const [first] = reported()

              expect(first?.problems.some(each => each.code === 'service_outside_slice')).toBe(problem)
              expect(first?.appliedSettings.outsideSlice === true).toBe(outsideSlice)
            })
          )
      )

    const ownSlice = runnerSliceName('runner-1')
    const unitName = 'kitman-runner-runner-1.service'
    const restart = `systemctl --user restart ${unitName}`
    const runsIn = (slice: string) => `ControlGroup=${userManager.slice('0::'.length)}/${slice}/${unitName}\n`

    const installedBeforeSlices = (home: string) =>
      [
        '[Unit]',
        'Description=Kitman Runner runner-1',
        '',
        '[Service]',
        `ExecStart=${home}/.local/bin/kitman runner start runner-1 --api-url ${apiUrl}`,
        'Environment=HTTPS_PROXY=http://proxy.test:3128',
        'Restart=always',
        '',
        '[Install]',
        'WantedBy=default.target',
        ''
      ].join('\n')

    const namingItsSlice = (home: string) =>
      [
        '[Unit]',
        'Description=Kitman Runner',
        '',
        '[Service]',
        `Slice=${ownSlice}`,
        `ExecStart=${home}/.local/bin/kitman runner start runner-1`,
        ''
      ].join('\n')

    const ProblemFixes = Schema.Struct({
      problems: Schema.Array(Schema.Struct({ code: Schema.String, fix: Schema.String }))
    })

    /**
     * `kitman runner start` as its service outside its slice, its unit file `unit`, systemd showing `shown` for it, until
     * it restarts that service or reports a Problem.
     */
    const startOutsideSlice = (
      home: string,
      options: {
        readonly unit?: string
        readonly shown: string
        readonly active?: boolean
        readonly machine?: RunnerMachineValue
        readonly probe?: HostProbe
        /** Its unit's directory refuses new files, even to root. */
        readonly locked?: boolean
        /** The file systemd loaded its unit from; its own unit file by default. */
        readonly fragment?: string
      }
    ) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const cgroupFile = `${home}/cgroup`
        const unitDirectory = `${home}/.config/systemd/user`
        const unitFile = `${unitDirectory}/${unitName}`

        yield* writeText(cgroupFile, `${placements[0]?.cgroup}\n`)
        yield* makeDir(unitDirectory, { recursive: true })

        if (options.unit !== undefined) yield* writeText(unitFile, options.unit)

        const runnerFs: FileSystem.FileSystem =
          options.locked === true
            ? {
                ...fs,
                writeFileString: (path, data, writeOptions) =>
                  path.startsWith(`${unitDirectory}/`)
                    ? Effect.fail(
                        PlatformError.badArgument({
                          module: 'FileSystem',
                          method: 'writeFileString',
                          description: `${path} is read-only`
                        })
                      )
                    : fs.writeFileString(path, data, writeOptions)
              }
            : fs

        const services = fakeServiceManager('linux')

        if (options.active === true) yield* services.manager.run('systemctl', ['--user', 'restart', unitName])

        services.shown.set(unitName, `FragmentPath=${options.fragment ?? unitFile}\n${options.shown}`)
        services.calls.length = 0
        const core = makeFakeHerdrCore()
        yield* storeRunnerCredential

        const rpc = yield* fakeRunnerRpc(undefined)
        const kitman = fakeKitman(options.probe === undefined ? withSettings(() => ({})) : undefined)

        const problems = () =>
          kitman.calls.flatMap(({ route, body }) =>
            route === 'POST /v1/runners/runner-1/heartbeat'
              ? Option.toArray(Schema.decodeUnknownOption(ProblemFixes)(body)).flatMap(each => each.problems)
              : []
          )

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, rpc.open, options.probe).pipe(
            onCore(core),
            Effect.provideService(RunnerMachine, Effect.succeed(options.machine ?? scopedMachine())),
            Effect.provideService(RunnerProcCgroupFile, cgroupFile),
            Effect.provideService(ServiceManager, services.manager),
            Effect.provideService(FileSystem.FileSystem, runnerFs)
          )
        )

        yield* Effect.sleep('100 millis').pipe(
          Effect.repeat({ until: () => services.calls.includes(restart) || problems().length > 0, times: 400 })
        )
        yield* Fiber.interrupt(runner)

        return {
          calls: services.calls,
          files: yield* fs.readDirectory(unitDirectory),
          unit: options.unit === undefined ? undefined : yield* readText(unitFile),
          outsideSlice: problems().find(each => each.code === 'service_outside_slice')
        }
      })

    const machines = [
      { machine: 'a systemd user manager', value: scopedMachine() },
      { machine: 'no systemd user manager it can scope Steps with', value: plainMachine }
    ]

    for (const { machine, value } of machines)
      it.live(
        `on a machine with ${machine}, started as the service it was installed as before it had a slice, it moves that service into its slice`,
        () =>
          cliTest(home =>
            Effect.gen(function* () {
              const started = yield* startOutsideSlice(home, {
                unit: installedBeforeSlices(home),
                shown: `Slice=${ownSlice}\n${runsIn('app.slice')}`,
                active: true,
                machine: value
              })

              expect(started.unit).toBe(
                installedBeforeSlices(home)
                  .replace('[Service]\n', `[Service]\nSlice=${ownSlice}\n`)
                  .replace('Restart=always\n', 'Restart=always\nTimeoutStopSec=infinity\n')
              )
              expect(started.calls).toEqual([
                expect.stringContaining(' show '),
                'systemctl --user daemon-reload',
                expect.stringContaining(' show '),
                'systemctl --user daemon-reload',
                expect.stringContaining(' show '),
                restart
              ])
            })
          )
      )

    it.live('a personal Runner with no sandbox it can run still moves its service into its slice before it stops', () =>
      cliTest(home =>
        Effect.gen(function* () {
          const started = yield* startOutsideSlice(home, {
            unit: installedBeforeSlices(home),
            shown: `Slice=${ownSlice}\n`,
            probe: () => Effect.succeed(false)
          })

          expect(started.calls).toContain(restart)
        })
      )
    )

    it.live(
      'started as its service outside its slice with no unit it can read, it reports service_outside_slice and the command that moves it',
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const started = yield* startOutsideSlice(home, { shown: `Slice=${ownSlice}\n` })

            expect(started.outsideSlice?.fix).toContain('kitman runner install --runner runner-1')
            expect(started.calls).toEqual([])
          })
        )
    )

    it.live(
      'started as its service outside its slice when it cannot write its unit, it keeps that unit whole and reports service_outside_slice',
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const started = yield* startOutsideSlice(home, {
              unit: installedBeforeSlices(home),
              shown: `Slice=${ownSlice}\n`,
              locked: true
            })

            expect(started.unit).toBe(installedBeforeSlices(home))
            expect(started.files).toEqual([unitName])
            expect(started.outsideSlice?.fix).toContain('kitman runner install --runner runner-1')
            expect(started.calls).not.toContain('systemctl --user daemon-reload')
          })
        )
    )

    it.live(
      'started outside its slice while its unit names that slice, which systemd loaded without restarting it, it restarts onto it',
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const started = yield* startOutsideSlice(home, {
              unit: namingItsSlice(home),
              shown: `NeedDaemonReload=no\nSlice=${ownSlice}\n${runsIn('app.slice')}`,
              active: true
            })

            expect(started.calls).toEqual([
              expect.stringContaining(' show '),
              'systemctl --user daemon-reload',
              expect.stringContaining(' show '),
              restart
            ])
          })
        )
    )

    it.live(
      'started outside its slice while its unit names that slice and systemd has not reloaded it, it reloads and restarts onto it',
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const started = yield* startOutsideSlice(home, {
              unit: namingItsSlice(home),
              shown: `NeedDaemonReload=yes\nSlice=${ownSlice}\n${runsIn('app.slice')}`,
              active: true
            })

            expect(started.calls).toContain('systemctl --user daemon-reload')
            expect(started.calls.at(-1)).toBe(restart)
          })
        )
    )

    it.live(
      'started outside its slice while systemd says it runs in it, it reports service_outside_slice rather than claiming it moved',
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const started = yield* startOutsideSlice(home, {
              unit: namingItsSlice(home),
              shown: `NeedDaemonReload=no\nSlice=${ownSlice}\n${runsIn(ownSlice)}`,
              active: true
            })

            expect(started.outsideSlice).toBeDefined()
            expect(started.calls).not.toContain(restart)
          })
        )
    )

    const strangers = [
      {
        unit: 'loaded from another file than the one Kitman writes',
        definition: installedBeforeSlices,
        fragment: () => `/etc/systemd/user/${unitName}`
      },
      {
        unit: 'a person wrote',
        definition: (home: string) =>
          installedBeforeSlices(home).replace('Description=Kitman Runner runner-1', 'Description=My Runner'),
        fragment: (home: string) => `${home}/.config/systemd/user/${unitName}`
      },
      {
        unit: 'that starts it by a script',
        definition: (home: string) =>
          installedBeforeSlices(home).replace(/^ExecStart=.*$/mu, 'ExecStart=/opt/start-runner.sh'),
        fragment: (home: string) => `${home}/.config/systemd/user/${unitName}`
      }
    ]

    for (const { unit, definition, fragment } of strangers)
      it.live(
        `started outside its slice as a service ${unit}, it leaves that unit as it is and reports service_outside_slice`,
        () =>
          cliTest(home =>
            Effect.gen(function* () {
              const started = yield* startOutsideSlice(home, {
                unit: definition(home),
                shown: `NeedDaemonReload=no\nSlice=app.slice\n${runsIn('app.slice')}`,
                active: true,
                fragment: fragment(home)
              })

              expect(started.unit).toBe(definition(home))
              expect(started.outsideSlice?.fix).toContain('kitman runner install --runner runner-1')
              expect(started.calls).toEqual([expect.stringContaining(' show '), expect.stringContaining(' show ')])
            })
          )
      )

    const overrides = [
      { unit: 'already naming its slice', definition: namingItsSlice },
      { unit: 'installed before it had a slice', definition: installedBeforeSlices }
    ]

    for (const { unit, definition } of overrides)
      it.live(
        `started outside its slice with a unit ${unit} that a drop-in overrides, it reports the drop-in to fix and does not restart`,
        () =>
          cliTest(home =>
            Effect.gen(function* () {
              const started = yield* startOutsideSlice(home, {
                unit: definition(home),
                shown: `NeedDaemonReload=no\nSlice=app.slice\n${runsIn('app.slice')}`,
                active: true
              })

              expect(started.unit).toContain(`[Service]\nSlice=${ownSlice}\n`)
              expect(started.unit).toContain('TimeoutStopSec=infinity\n')
              expect(started.outsideSlice?.fix).toContain(`systemctl --user cat ${unitName}`)
              expect(started.calls).not.toContain(restart)
            })
          )
      )

    /**
     * `kitman runner start` as its service, its unit file `unit`, until it registers its replica: in its slice, or with the
     * `/proc/self/cgroup` `cgroup` and systemd showing `shown` beside its fragment.
     */
    const startAsService = (
      home: string,
      unit: string,
      options: { readonly cgroup?: string; readonly shown?: string } = {}
    ) =>
      Effect.gen(function* () {
        const cgroupFile = `${home}/cgroup`
        const unitFile = `${home}/.config/systemd/user/${unitName}`

        yield* writeText(cgroupFile, `${options.cgroup ?? placements[1]?.cgroup}\n`)
        yield* makeDir(`${home}/.config/systemd/user`, { recursive: true })
        yield* writeText(unitFile, unit)

        const services = fakeServiceManager('linux')
        yield* services.manager.run('systemctl', ['--user', 'restart', unitName])
        services.shown.set(
          unitName,
          `FragmentPath=${unitFile}\n${options.shown ?? `Slice=${ownSlice}\n${runsIn(ownSlice)}`}`
        )
        services.calls.length = 0
        const core = makeFakeHerdrCore()
        yield* storeRunnerCredential

        const rpc = yield* fakeRunnerRpc(undefined)
        const kitman = fakeKitman(withSettings(() => ({})))

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, rpc.open).pipe(
            onCore(core),
            Effect.provideService(RunnerMachine, Effect.succeed(scopedMachine())),
            Effect.provideService(RunnerProcCgroupFile, cgroupFile),
            Effect.provideService(ServiceManager, services.manager)
          )
        )

        // It looks at its unit after its first heartbeat, so one that has only sent that may not have changed it yet.
        yield* Effect.sleep('100 millis').pipe(
          Effect.repeat({
            until: () => kitman.calls.some(({ route }) => route === 'POST /v1/runners/runner-1/replicas'),
            times: 400
          })
        )
        yield* Fiber.interrupt(runner)

        return { calls: services.calls, unit: yield* readText(unitFile) }
      })

    const withStopTimeout = (unit: string) => unit.replace(/\n$/u, '\nTimeoutStopSec=infinity\n')

    it.live(
      'started as its service in its slice from a unit with no stop timeout, it gives that unit one systemd never kills it on, without restarting',
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const started = yield* startAsService(home, namingItsSlice(home))

            expect(started.unit).toBe(withStopTimeout(namingItsSlice(home)))
            expect(started.calls).toContain('systemctl --user daemon-reload')
            expect(started.calls).not.toContain(restart)
          })
        )
    )

    it.live(
      'started as its service in its slice from a unit that sets its own stop timeout, it leaves that unit as it is',
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const unit = namingItsSlice(home).replace('[Service]\n', '[Service]\nTimeoutStopSec=2h\n')
            const started = yield* startAsService(home, unit)

            expect(started.unit).toBe(unit)
            expect(started.calls).not.toContain('systemctl --user daemon-reload')
          })
        )
    )

    it.live(
      'started from a unit that has its stop timeout but that systemd has not loaded since, it reloads it without restarting',
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const unit = withStopTimeout(namingItsSlice(home))

            const started = yield* startAsService(home, unit, {
              shown: `NeedDaemonReload=yes\nSlice=${ownSlice}\n${runsIn(ownSlice)}`
            })

            expect(started.unit).toBe(unit)
            expect(started.calls).toContain('systemctl --user daemon-reload')
            expect(started.calls).not.toContain(restart)
          })
        )
    )

    it.live(
      'started from a unit whose continued assignment names a TimeoutStopSec variable, it still gives the unit its stop timeout',
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const unit = namingItsSlice(home).replace(
              '[Service]\n',
              '[Service]\nEnvironment=FIRST=1 \\\n  TimeoutStopSec=5\n'
            )

            const started = yield* startAsService(home, unit)

            expect(started.unit).toBe(withStopTimeout(unit))
          })
        )
    )

    const unplaced = [
      { systemd: 'runs this process as it', mainPid: process.pid, gets: true },
      { systemd: 'runs another process as it', mainPid: process.pid + 1, gets: false }
    ]

    for (const { systemd, mainPid, gets } of unplaced)
      it.live(
        `started with no cgroup v2 placement while systemd ${systemd}, it ${gets ? 'gives' : 'leaves'} its unit ${gets ? 'a' : 'without a'} stop timeout`,
        () =>
          cliTest(home =>
            Effect.gen(function* () {
              const started = yield* startAsService(home, namingItsSlice(home), {
                cgroup: '1:name=systemd:/',
                shown: `MainPID=${mainPid}\nSlice=${ownSlice}\n`
              })

              expect(started.unit).toBe(gets ? withStopTimeout(namingItsSlice(home)) : namingItsSlice(home))
              expect(started.calls.includes('systemctl --user daemon-reload')).toBe(gets)
              expect(started.calls).not.toContain(restart)
            })
          )
      )

    const daemons = [
      {
        daemon: 'root',
        rootless: false,
        outside: [
          {
            containers: 'The Docker containers its Steps and checks start',
            reason: expect.stringContaining('system.slice/docker.service')
          }
        ]
      },
      {
        daemon: "its user's rootless",
        rootless: true,
        outside: [
          { containers: expect.stringContaining('BuildKit'), reason: expect.any(String) },
          { containers: expect.stringContaining('buildx builder'), reason: expect.any(String) },
          { containers: expect.stringContaining('starts again'), reason: expect.any(String) }
        ]
      }
    ]

    for (const { daemon, rootless, outside } of daemons)
      it.live(
        `under ${daemon} Docker, it reports ${rootless ? 'only what Docker cannot put in its slice' : 'its containers outside its slice, and why'}`,
        () =>
          cliTest(home =>
            Effect.gen(function* () {
              const file = `${home}/cgroup`
              yield* writeText(file, `${placements[1]?.cgroup}\n`)
              const core = makeFakeHerdrCore()
              yield* storeRunnerCredential

              const rpc = yield* fakeRunnerRpc(undefined)
              const kitman = fakeKitman(withSettings(() => ({})))

              const runner = yield* Effect.forkChild(
                start(kitman.fetch, rpc.open).pipe(
                  onCore(core),
                  Effect.provideService(RunnerProcCgroupFile, file),
                  Effect.provideService(RunnerMachine, Effect.succeed(scopedMachine())),
                  Effect.provideService(RunnerDockerDaemon, {
                    kind: 'daemon',
                    daemon: { cgroupDriver: 'systemd', cgroupVersion: '2', rootless, name: hostname() },
                    socket: '/run/user/1000/docker.sock',
                    socketOwner: process.getuid?.()
                  })
                )
              )

              const reported = () =>
                kitman.calls.flatMap(({ route, body }) =>
                  route === 'POST /v1/runners/runner-1/heartbeat'
                    ? Option.toArray(Schema.decodeUnknownOption(SliceReport)(body))
                    : []
                )

              yield* Effect.sleep('100 millis').pipe(Effect.repeat({ until: () => reported().length > 0, times: 400 }))
              yield* Fiber.interrupt(runner)

              const [first] = reported()

              expect(first, 'a heartbeat with its applied settings').toBeDefined()
              expect(first?.appliedSettings.containersOutsideSlice).toEqual([
                { replicaId: expect.any(String), replicaName: expect.any(String), outside }
              ])
            })
          )
      )
  })

  it.live('a shared Runner connects to its own session, kitman-<digest>, and stops that core when it exits', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const core = makeFakeHerdrCore()
        const sessions: (string | undefined)[] = []
        yield* storeRunnerCredential

        const rpc = yield* fakeRunnerRpc(undefined)
        const runner = yield* Effect.forkChild(start(fakeKitman(asShared).fetch, rpc.open).pipe(onCore(core, sessions)))
        yield* rpc.claimed

        expect(core.calls.map(call => call.method)).not.toContain('server.stop')
        yield* Fiber.interrupt(runner)

        expect(sessions.length).toBeGreaterThan(0)
        expect(sessions.every(session => session === 'kitman-a28bbc963ccacc17')).toBe(true)
        expect(core.calls.map(call => call.method)).toContain('server.stop')
      })
    )
  )

  it.live('a shared Runner stops its core when startup fails after connecting, or the core is incompatible', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential

        const refusing = makeFakeHerdrCore()
        yield* refusing.refuse('terminal.list', 'unavailable')

        expect(yield* failureMessage(start(fakeKitman(asShared).fetch).pipe(onCore(refusing)))).toContain(
          'connect to herdr-core failed'
        )
        expect(refusing.calls.map(call => call.method)).toContain('server.stop')

        const incompatible = makeFakeHerdrCore()
        yield* incompatible.setGeneration(2)

        expect(yield* failureMessage(start(fakeKitman(asShared).fetch).pipe(onCore(incompatible)))).toBeUndefined()
        expect(incompatible.calls.map(call => call.method)).toContain('server.stop')
      })
    )
  )

  it.live('removes the terminals labelled with its own Runner id at startup, and no other', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const core = makeFakeHerdrCore()
        yield* storeRunnerCredential

        const [own, others, unlabelled] = yield* onConnection(core, connection =>
          Effect.forEach(
            [{ 'kitman.runner': 'runner-1', 'kitman.attempt': 'attempt-0' }, { 'kitman.runner': 'runner-2' }, {}],
            labels => connection.run({ argv: ['pi'], labels })
          )
        )

        expect(yield* failureMessage(start(fakeKitman().fetch).pipe(onCore(core)))).toContain('open the Runner RPC')

        const left = yield* terminalsOf(core)

        expect(new Set(left.map(terminal => terminal.address))).toEqual(new Set([others?.address, unlabelled?.address]))
        expect(left.map(terminal => terminal.state)).toEqual(['live', 'live'])
        expect(core.calls.filter(call => call.params.terminal === own?.address).map(call => call.method)).toContain(
          'terminal.rm'
        )
      })
    )
  )

  const unready = [
    {
      case: 'herdr-core is missing',
      error: new HerdrCoreMissing(),
      message: '`herdr-core` is not installed',
      fix: 'curl -fsSL https://releases.herdr.dev/core/install.sh | sh'
    },
    {
      case: 'herdr-core speaks generation 2',
      error: new HerdrCoreIncompatible({ version: '2.0.0', generation: 2 }),
      message: 'generation 2',
      fix: 'Update Kitman to a release that speaks herdr-core generation 2'
    },
    {
      case: 'herdr-core lacks a method Kitman uses',
      error: new HerdrCoreIncompatible({ version: '1.0.0', generation: 1, missingMethod: 'terminal.interrupt' }),
      message: 'terminal.interrupt',
      fix: '`herdr-core update`'
    }
  ]

  for (const { case: where, error, message, fix } of unready)
    it.live(`reports herdr_core_missing with its fix and stops with exit 0 when ${where}`, () =>
      cliTest(() =>
        Effect.gen(function* () {
          const kitman = fakeKitman()
          yield* storeRunnerCredential

          expect(yield* failureMessage(start(kitman.fetch).pipe(onCore(unconnectable(error))))).toBeUndefined()

          expect(kitman.calls.map(call => call.route)).toEqual([
            'POST /v1/runners/runner-1/heartbeat',
            'POST /v1/runners/runner-1/heartbeat'
          ])
          // An array matches only at its own length, so this is the one Problem.
          expect(kitman.calls[1]?.body).toMatchObject({
            problems: [
              {
                code: 'herdr_core_missing',
                message: expect.stringContaining(message),
                fix: expect.stringContaining(fix)
              }
            ]
          })

          const printed = yield* loggedErrors

          expect(printed).toContain('herdr_core_missing')
          expect(printed).toContain(fix)
        })
      )
    )
})

/**
 * A `herdr-core` on 0.1.14 whose `update` logs its arguments and `HC_SESSION` to `herdr-core.log`, then runs `update`.
 */
const stubHerdrCore = (home: string, update: string) =>
  Effect.gen(function* () {
    yield* makeDir(`${home}/bin`)
    yield* writeText(
      `${home}/bin/herdr-core`,
      [
        '#!/bin/sh',
        'if [ "$1" = --version ]; then echo "hc 0.1.14"; exit 0; fi',
        `echo "$* HC_SESSION=\${HC_SESSION-unset}" >> "${home}/herdr-core.log"`,
        update,
        ''
      ].join('\n'),
      { mode: 0o755 }
    )

    yield* Effect.acquireRelease(
      Effect.sync(() => prependToPath(`${home}/bin`)),
      previous => Effect.sync(() => setPath(previous))
    )
  })

const updateFails = (reason: { readonly message: string; readonly hint?: string }) =>
  `echo '${encodeJsonStringSync({ error: { kind: 'refused', hint: '', ...reason } })}'; exit 1`

/** `core`, recording at each connection whether `herdr-core update` had run by then. */
const recordingUpdates = (core: FakeCore, home: string, updatedAtConnect: boolean[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const value = yield* Effect.provide(Effect.service(HerdrCore), core.layer)

    return {
      ...value,
      connect: Effect.andThen(
        fs.exists(`${home}/herdr-core.log`).pipe(
          Effect.orDie,
          Effect.flatMap(updated => Effect.sync(() => updatedAtConnect.push(updated)))
        ),
        value.connect
      )
    } satisfies HerdrCoreValue
  })

const ReportedProblems = Schema.Struct({ problems: Schema.Array(Schema.Unknown) })

/** The Problems each heartbeat that carried them reported. */
const heartbeatProblems = (calls: readonly Call[]) =>
  calls.flatMap(({ route, body }) =>
    route === 'POST /v1/runners/runner-1/heartbeat' && Schema.is(ReportedProblems)(body) ? [body.problems] : []
  )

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

describe('a Runner set to vm that cannot run it', () => {
  const noKvm = Effect.provideService(
    RunnerKvmDevice,
    Effect.succeed({ open: Effect.succeed<KvmAccess>({ kind: 'missing' }) })
  )

  const sandboxMissing = { code: 'sandbox_missing', message: expect.stringMatching(/`vm`.*KVM/u) }

  const kvmMissing = {
    backend: 'vm',
    missing: expect.arrayContaining([expect.stringContaining('KVM')])
  }

  const heartbeatsOf = (calls: readonly Call[]) =>
    calls.flatMap(call => (call.route === 'POST /v1/runners/runner-1/heartbeat' ? [call.body] : []))

  const runnerWith = (runner: typeof personalRunner | typeof sharedRunner, settings: Partial<typeof defaultSettings>) =>
    fakeKitman(route =>
      route === 'POST /v1/runners/runner-1/heartbeat'
        ? Response.json({ ...runner, settings: { ...defaultSettings, ...settings } })
        : undefined
    )

  for (const { runs, runner, settings, applied } of [
    { runs: 'agents and checks', runner: personalRunner, settings: { sandbox: 'vm' }, applied: { sandbox: 'srt' } },
    {
      runs: 'checks alone',
      runner: personalRunner,
      settings: { checkSandbox: 'vm' },
      applied: { sandbox: 'srt', checkSandbox: 'srt' }
    },
    {
      runs: 'the agents and checks of a shared Runner',
      runner: sharedRunner,
      settings: { sandbox: 'vm' },
      applied: { sandbox: 'srt' }
    }
  ] as const)
    it.live(`falls back to srt without KVM for ${runs}, and reports sandbox_missing naming KVM`, () =>
      cliTest(() =>
        Effect.gen(function* () {
          const kitman = runnerWith(runner, settings)
          yield* storeRunnerCredential
          yield* failureMessage(start(kitman.fetch).pipe(onCore(makeFakeHerdrCore()), noKvm))

          const heartbeat = heartbeatsOf(kitman.calls)[1]

          expect(heartbeat).toMatchObject({
            problems: expect.arrayContaining([
              expect.objectContaining(sandboxMissing),
              expect.objectContaining({ code: 'no_kvm' })
            ]),
            appliedSettings: applied,
            capabilities: {
              sandboxBackends: ['srt'],
              sandboxUnavailable: [expect.objectContaining({ backend: 'docker' }), kvmMissing],
              runs: { stepKinds: expect.any(Array), sandboxBackends: ['srt'] }
            }
          })
        })
      )
    )

  it.live('stops with every Problem when it has no sandbox to fall back to', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const kitman = runnerWith(personalRunner, { sandbox: 'vm' })
        yield* storeRunnerCredential

        yield* failureMessage(start(kitman.fetch, undefined, () => Effect.succeed(false)).pipe(noKvm))

        expect(kitman.calls).toHaveLength(2)
        expect(kitman.calls[1]?.body).toMatchObject({
          problems: [expect.objectContaining(sandboxMissing), expect.objectContaining({ code: 'no_kvm' })]
        })
      })
    )
  )

  it.live('with nothing set, reports the settings and backends it did before vm', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const kitman = runnerWith(personalRunner, {})
        yield* storeRunnerCredential
        yield* failureMessage(start(kitman.fetch).pipe(noKvm))

        const heartbeat = heartbeatsOf(kitman.calls)[1]

        expect(heartbeat).toMatchObject({
          problems: [],
          appliedSettings: { sandbox: 'srt' },
          capabilities: { executionBackends: ['host'], sandboxBackends: ['srt'], runs: { sandboxBackends: ['srt'] } }
        })
        expect(encodeUnknownJsonStringSync(heartbeat)).not.toMatch(/checkSandbox|"vm"|KVM/u)
      })
    )
  )

  it.effect('takes a change to vm while it runs, keeping its sandbox and reporting what is missing', () =>
    cliTest(() =>
      Effect.gen(function* () {
        let settings: Partial<typeof defaultSettings> = {}

        const kitman = fakeKitman(route =>
          route === 'POST /v1/runners/runner-1/heartbeat'
            ? Response.json({ ...personalRunner, settings: { ...defaultSettings, ...settings } })
            : undefined
        )

        yield* storeRunnerCredential
        const rpc = yield* fakeRunnerRpc(undefined)

        const runner = yield* Effect.forkChild(start(kitman.fetch, rpc.open).pipe(onCore(makeFakeHerdrCore()), noKvm))

        /** The first heartbeat that says `text`, or none, `within` so many more. */
        const heartbeatSaying = (says: (text: string) => boolean, within = 3) =>
          Effect.gen(function* () {
            const seen = heartbeatsOf(kitman.calls).length

            for (let seconds = 0; seconds <= 60; seconds += 1) {
              yield* settle
              const sent = heartbeatsOf(kitman.calls).slice(seen, seen + within)
              const found = sent.find(body => body !== undefined && says(encodeUnknownJsonStringSync(body)))

              if (found !== undefined || sent.length === within) return found
              yield* TestClock.adjust('1 second')
            }

            return yield* Effect.die('no heartbeat came')
          })

        const missing = (text: string) => text.includes('sandbox_missing') && text.includes('KVM')

        expect(yield* heartbeatSaying(missing)).toBeUndefined()
        settings = { checkSandbox: 'vm' }

        expect(yield* heartbeatSaying(missing)).toMatchObject({
          appliedSettings: { sandbox: 'srt', checkSandbox: 'srt' },
          problems: expect.arrayContaining([
            expect.objectContaining(sandboxMissing),
            expect.objectContaining({ code: 'no_kvm' })
          ])
        })

        settings = {}

        expect(yield* heartbeatSaying(text => !missing(text) && !text.includes('no_kvm'))).toBeDefined()
        yield* Fiber.interrupt(runner)
      })
    )
  )

  describe('what it may use of its machine', () => {
    const gib = 1024 ** 3
    const machine = { cores: 24, memoryBytes: 64 * gib, machineCores: 24, machineMemoryBytes: 64 * gib }

    /** Starts a Runner on a 64 GiB machine where others and its own slice use so much; `beat` is its next heartbeat. */
    const running = (kitman: ReturnType<typeof fakeKitman>, used: { othersGib: number; runnerGib: number }) =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const rpc = yield* fakeRunnerRpc(undefined)

        const fiber = yield* Effect.forkChild(
          start(kitman.fetch, rpc.open).pipe(
            onCore(makeFakeHerdrCore()),
            Effect.provideService(RunnerMachineSizeReader, () => machine),
            Effect.provideService(RunnerHostPressureReader, () => ({
              memory: {
                totalBytes: 64 * gib,
                availableBytes: (64 - used.othersGib - used.runnerGib) * gib,
                swapTotalBytes: 0,
                swapFreeBytes: 0
              },
              runnerMemoryBytes: used.runnerGib * gib
            }))
          )
        )

        const beat = Effect.gen(function* () {
          const seen = heartbeatsOf(kitman.calls).length

          for (let seconds = 0; seconds <= 60; seconds += 1) {
            yield* settle
            const sent = heartbeatsOf(kitman.calls)[seen]

            if (sent !== undefined) return sent
            yield* TestClock.adjust('1 second')
          }

          return yield* Effect.die('no heartbeat came')
        })

        return { beat, stop: Fiber.interrupt(fiber) }
      })

    it.effect('on auto, falls by the 10 GiB another process takes in the next heartbeat, and rises again after', () =>
      cliTest(() =>
        Effect.gen(function* () {
          const used = { othersGib: 4, runnerGib: 1 }
          const runner = yield* running(fakeKitman(withSettings(() => ({}))), used)
          const reports = (memoryGib: number) => ({ appliedSettings: { memoryGib } })

          // Its first heartbeat, before it knows its settings, reports none.
          yield* runner.beat
          expect(yield* runner.beat).toMatchObject(reports(53.6))

          used.othersGib += 10
          expect(yield* runner.beat).toMatchObject(reports(43.6))

          // Its own Environments take 20 GiB, which counts as no one else's.
          used.runnerGib += 20
          expect(yield* runner.beat).toMatchObject({
            appliedSettings: { memoryGib: 43.6, othersUse: { memoryGib: 14 } }
          })

          used.othersGib -= 10
          expect(yield* runner.beat).toMatchObject(reports(53.6))
          yield* runner.stop
        })
      )
    )

    it.effect('takes a number at its next heartbeat, never above its machine, and offers the same slots', () =>
      cliTest(() =>
        Effect.gen(function* () {
          let settings: Partial<typeof defaultSettings> = {}
          const kitman = fakeKitman((route, nth) => withSettings(() => settings)(route, nth))
          const runner = yield* running(kitman, { othersGib: 60, runnerGib: 1 })

          yield* runner.beat
          yield* runner.beat
          settings = { memoryGib: 100, cpuCores: 2 }
          yield* runner.beat

          expect(yield* runner.beat).toMatchObject({ appliedSettings: { memoryGib: 64, cpuCores: 2 } })
          yield* runner.stop
          expect(new Set(replicaCapacities(kitman.calls))).toEqual(new Set([1]))
        })
      )
    )

    it.effect('reports none to a control plane from before these settings, which would refuse them', () =>
      cliTest(() =>
        Effect.gen(function* () {
          const { memoryGib: _memory, cpuCores: _cores, ...before } = defaultSettings

          const kitman = fakeKitman(route =>
            route === 'POST /v1/runners/runner-1/heartbeat'
              ? Response.json({ ...personalRunner, settings: before })
              : undefined
          )

          const runner = yield* running(kitman, { othersGib: 4, runnerGib: 1 })

          for (let beats = 0; beats < 3; beats += 1)
            expect(encodeUnknownJsonStringSync(yield* runner.beat)).not.toMatch(/memoryGib|cpuCores|othersUse/u)
          yield* runner.stop
        })
      )
    )
  })

  it.live('names the sandboxes and settings it reads on every heartbeat, so Kitman sends it vm and its room', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const kitman = fakeKitman()
        const sent: (string | null)[] = []

        const recording = fakeFetch((url, init) => {
          const request = new Request(url, init)

          if (request.url.endsWith('/runners/runner-1/heartbeat'))
            sent.push(
              request.headers.get('x-kitman-runner-sandboxes'),
              request.headers.get('x-kitman-runner-settings')?.includes('memoryGib,cpuCores') === true ? 'room' : null
            )

          return kitman.fetch(request)
        })

        yield* storeRunnerCredential
        yield* failureMessage(start(recording))

        expect(sent).toEqual(['host,srt,docker,vm', 'room', 'host,srt,docker,vm', 'room'])
      })
    )
  )
})

describe('kitman runner start updates herdr-core', () => {
  for (const { kind, answer, session } of [
    { kind: 'personal', answer: undefined, session: 'unset' },
    { kind: 'shared', answer: asShared, session: 'kitman-a28bbc963ccacc17' }
  ])
    it.live(
      `a ${kind} Runner runs herdr-core update with HC_SESSION=${session} before it connects, and reports no update_failed when it succeeds`,
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            // A check has an `HC_SESSION` of its own.
            vi.stubEnv('HC_SESSION', undefined)
            yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()))
            const updatedAtConnect: boolean[] = []
            const kitman = fakeKitman(answer)
            yield* stubHerdrCore(home, `echo '{"now":"hc 0.1.15","release":"0.1.15","updated":true}'`)
            yield* storeRunnerCredential
            const core = yield* recordingUpdates(makeFakeHerdrCore(), home, updatedAtConnect)
            const rpc = yield* fakeRunnerRpc(undefined)

            const runner = yield* Effect.forkChild(
              start(kitman.fetch, rpc.open).pipe(onCore(core), Effect.provideService(UpdateHerdrCore, updateHerdrCore))
            )

            yield* rpc.claimed
            yield* Fiber.interrupt(runner)

            expect((yield* readText(`${home}/herdr-core.log`)).split('\n')).toEqual([
              `update --json HC_SESSION=${session}`,
              ''
            ])
            expect(updatedAtConnect[0]).toBe(true)
            const reported = heartbeatProblems(kitman.calls)

            expect(reported.length).toBeGreaterThan(0)
            expect(reported.flat()).toEqual([])
          })
        )
    )

  /** Starts runner-1 on a fake core with the stubbed `herdr-core`; the Problems it reports once it claims. */
  const problemsOnceClaiming = (fetch: typeof globalThis.fetch, calls: readonly Call[], clock: 'live' | 'advancing') =>
    Effect.gen(function* () {
      const rpc = yield* fakeRunnerRpc(undefined)

      const runner = yield* Effect.forkChild(
        start(fetch, rpc.open).pipe(
          onCore(makeFakeHerdrCore()),
          Effect.provideService(UpdateHerdrCore, updateHerdrCore)
        )
      )

      if (clock === 'live') yield* rpc.claimed
      else
        for (let seconds = 0; ; seconds += 1) {
          yield* settle

          if (yield* Effect.isSuccess(Effect.timeout(rpc.claimed, 0))) break

          if (seconds > 600) return yield* Effect.die('the Runner never claimed')
          yield* TestClock.adjust('1 second')
        }

      yield* Fiber.interrupt(runner)

      return heartbeatProblems(calls)
    })

  const offline = { message: 'releases.herdr.dev is unreachable' }

  it.live('keeps claiming on the installed core when herdr-core update exits non-zero, and reports update_failed', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const kitman = fakeKitman()
        yield* stubHerdrCore(home, updateFails(offline))
        yield* storeRunnerCredential

        const [problems] = yield* problemsOnceClaiming(kitman.fetch, kitman.calls, 'live')

        expect(problems).toMatchObject([
          {
            code: 'update_failed',
            message: expect.stringMatching(/herdr-core.*hc 0\.1\.14.*releases\.herdr\.dev is unreachable/),
            fix: expect.stringMatching(/releases\.herdr\.dev.*`kitman runner restart runner-1`/)
          }
        ])
      })
    )
  )

  it.effect(
    'keeps claiming on the installed core when herdr-core update exceeds its bound, and reports update_failed',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const kitman = fakeKitman()
          yield* stubHerdrCore(home, 'exec sleep 600')
          yield* storeRunnerCredential

          const [problems] = yield* problemsOnceClaiming(kitman.fetch, kitman.calls, 'advancing')

          expect(problems).toMatchObject([
            {
              code: 'update_failed',
              message: expect.stringMatching(/herdr-core.*hc 0\.1\.14.*did not finish within 60 seconds/),
              fix: expect.stringMatching(/releases\.herdr\.dev.*`kitman runner restart runner-1`/)
            }
          ])
        })
      )
  )

  it.live('tells a Runner whose herdr-core a package manager installed to update it through that package manager', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const kitman = fakeKitman()
        yield* stubHerdrCore(
          home,
          updateFails({ message: 'this hc came from homebrew', hint: 'brew upgrade herdr-core' })
        )
        yield* storeRunnerCredential

        const [problems] = yield* problemsOnceClaiming(kitman.fetch, kitman.calls, 'live')

        expect(problems).toMatchObject([
          {
            code: 'update_failed',
            message: expect.stringContaining('this hc came from homebrew'),
            fix: expect.stringContaining('package manager')
          }
        ])
        expect(problems).not.toMatchObject([{ fix: expect.stringContaining('releases.herdr.dev') }])
      })
    )
  )
})

const replicaHeartbeatRoute = 'POST /v1/runners/runner-1/replicas/replica-1/heartbeat'

const idleHost = () => ({
  memory: {
    totalBytes: 64 * 1024 * 1024 * 1024,
    availableBytes: 40 * 1024 * 1024 * 1024,
    swapTotalBytes: 0,
    swapFreeBytes: 0
  },
  cpuPsi: { avg10: 0, avg60: 0, avg300: 0 }
})

/** Processes outside the Runner's slice keep all 24 cores busy, and tasks wait for the CPU. */
const cpuContendedByOthers = () => {
  let reads = 0

  return () => {
    const ticks = 24 * 100 * 5 * reads++

    return {
      memory: {
        totalBytes: 64 * 1024 * 1024 * 1024,
        availableBytes: 40 * 1024 * 1024 * 1024,
        swapTotalBytes: 0,
        swapFreeBytes: 0
      },
      cpuPsi: { avg10: 60, avg60: 50, avg300: 20 },
      cpu: { busyTicks: ticks, totalTicks: ticks, runnerUsec: 0 }
    }
  }
}

const Success = Schema.TaggedStruct('Success', { value: Schema.Json })

const Answer = Schema.TaggedStruct('Exit', { requestId: Schema.Union([Schema.String, Schema.Finite]), exit: Success })

type SentRequest = { readonly tag: string; readonly payload: unknown }

/** The Runner's own RPC client over a wire that records each request in `sent` and answers those `answers` names. */
const recordedRunnerRpc = (
  answers: ReadonlyMap<string, JsonValue>,
  sent: SentRequest[]
): (typeof OpenRunnerRpc)['Service'] => {
  const protocol = RpcClient.Protocol.make(respond =>
    Effect.succeed({
      send: (clientId, request) =>
        Effect.suspend(() => {
          if (!Predicate.isTagged(request, 'Request')) return Effect.void

          sent.push({ tag: request.tag, payload: request.payload })
          const value = answers.get(request.tag)

          return value === undefined
            ? Effect.void
            : respond(clientId, Answer.make({ requestId: request.id, exit: Success.make({ value }) }))
        }),
      supportsAck: false,
      supportsTransferables: false,
      codecFor: RpcSerialization.json.codecFor
    })
  )

  return ({ runnerId, bearer }) =>
    makeRunnerRpcClient({ runnerId, bearer, protocol: Layer.effect(RpcClient.Protocol)(protocol) })
}

describe('the git transfers of a Runner that belong to no Work Unit', () => {
  it.effect("asks to fetch for its probe and to push for its cleanup, and never for its connection's credential", () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const origin = `${home}/origin.git`
        const ref = 'refs/kitman/checkpoints/run-1/attempt-1'
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const git = (...args: string[]) => spawner.string(ChildProcess.make('git', args))

        const author = ['-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test']

        yield* git('init', '--quiet', '--initial-branch', 'main', `${home}/seed`)
        yield* git('-C', `${home}/seed`, ...author, 'commit', '--quiet', '--allow-empty', '-m', 'init')
        yield* git('clone', '--quiet', '--bare', `${home}/seed`, origin)
        yield* git('-C', origin, 'update-ref', ref, 'refs/heads/main')

        const binding = (id: string, teamId: string) => ({
          id,
          workspaceId: 'ws-1',
          teamId,
          provider: 'github',
          host: 'github.com',
          owner: 'acme',
          name: id,
          repositoryUrl: origin,
          defaultTargetBranch: 'main',
          credentialRefs: [],
          status: 'active',
          createdAt: at,
          updatedAt: at
        })

        const runner = {
          ...personalRunner,
          ownership: { kind: 'personal', ownerUserId: 'user-1', teamAccess: 'selected' },
          teamGrantIds: ['team-1']
        }

        const kitman = fakeKitman(route => {
          if (route === 'POST /v1/runners/runner-1/heartbeat') return Response.json(runner)

          return route === 'GET /v1/workspaces/ws-1/repo-bindings'
            ? Response.json({ items: [binding('repo-served', 'team-1'), binding('repo-other-team', 'team-2')] })
            : undefined
        })

        const { id, provider, host, owner, name, repositoryUrl, defaultTargetBranch } = binding(
          'repo-settled',
          'team-1'
        )

        const sent: SentRequest[] = []

        const open = recordedRunnerRpc(
          new Map<string, JsonValue>([
            ['SettledRuns', []],
            ['SettledRunStates', []],
            [
              'SettledCheckpoints',
              [
                {
                  stepAttemptId: 'attempt-1',
                  ref,
                  repoBinding: { id, provider, host, owner, name, repositoryUrl, defaultTargetBranch }
                }
              ]
            ],
            ['ForgetCheckpoints', null],
            ['RepositoryFetchAccess', null],
            ['CheckpointCleanupAccess', null]
          ]),
          sent
        )

        const running = yield* Effect.forkChild(start(kitman.fetch, open))
        const sentTo = (tag: string) => sent.flatMap(call => (call.tag === tag ? [call.payload] : []))

        const probed = () =>
          kitman.calls.some(
            call =>
              call.route === 'POST /v1/runners/runner-1/heartbeat' &&
              JSON.stringify(call.body).includes('"repoBindingId":"repo-served"')
          )

        for (let seconds = 0; seconds < 120 && (sentTo('ForgetCheckpoints').length === 0 || !probed()); seconds += 1) {
          yield* settle
          yield* TestClock.adjust('1 second')
        }

        yield* Fiber.interrupt(running)

        expect(probed()).toBe(true)
        expect(yield* git('-C', origin, 'for-each-ref', 'refs/kitman')).toBe('')
        expect(sentTo('ForgetCheckpoints')[0]).toEqual({ stepAttemptIds: ['attempt-1'] })
        expect(sentTo('RepositoryFetchAccess')).toContainEqual({ repoBindingId: 'repo-served' })
        expect(sentTo('RepositoryFetchAccess')).not.toContainEqual({ repoBindingId: 'repo-other-team' })
        expect(sentTo('CheckpointCleanupAccess')).toContainEqual({ repoBindingId: 'repo-settled' })
        expect(sentTo('CheckpointCleanupAccess')).not.toContainEqual({ repoBindingId: 'repo-served' })
        expect(sentTo('GitCredential')).toEqual([])
      })
    )
  )
})

describe('the active Work Units a replica reports', () => {
  it.effect('leaves out a resolveRevisions Step, which holds none of the capacity reported beside them', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const kitman = fakeKitman(withSettings(() => ({ ioConcurrency: 1 })))
        const rpc = yield* fakeRunnerRpc(undefined)
        const cloning = new Set<string>()

        const queued = [
          verification('check', 'compute-1'),
          { ...verification('pin', 'resolve-1'), resolve: { revisions: ['main'] } }
        ]

        const open: (typeof OpenRunnerRpc)['Service'] = () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            claim: ({ capacitySlot }) =>
              Effect.suspend(() => {
                const index = queued.findIndex(unit => unit.lease.capacitySlot === capacitySlot)
                const [workUnit] = index === -1 ? [] : queued.splice(index, 1)

                return workUnit === undefined ? Effect.never : Effect.succeed({ workUnit })
              }),
            // Both stay in their clone, so both run for the rest of the test.
            forgeAccess: ({ lease }) =>
              Effect.andThen(
                Effect.sync(() => cloning.add(lease.workUnitId)),
                Effect.never
              )
          }))

        const reports = () =>
          kitman.calls.filter(call => call.route === replicaHeartbeatRoute && call.body !== undefined)

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, open).pipe(Effect.provideService(RunnerHostPressureReader, idleHost))
        )

        for (let seconds = 0; seconds < 60 && cloning.size < 2; seconds += 1) {
          yield* settle
          yield* TestClock.adjust('1 second')
        }

        const before = reports().length

        for (let seconds = 0; seconds < 60 && reports().length === before; seconds += 1) {
          yield* TestClock.adjust('1 second')
          yield* settle
        }

        yield* Fiber.interrupt(runner)

        expect([...cloning].toSorted()).toEqual(['check', 'pin'])
        expect(reports().length).toBeGreaterThan(before)
        expect(reports().at(-1)?.body).toMatchObject({
          capacity: { ioConcurrency: 1, computeConcurrency: 1 },
          telemetry: { activeWorkUnits: 1 }
        })
      })
    )
  )
})

/** A 24-core host whose tasks wait for the CPU, with the CPU time each cgroup's processes used. */
const contendedHost = () => {
  const cores = 24
  const usedUsec = new Map<string, number>()
  let ticks = 0
  let readings = 0

  const files = new Map([
    ['/proc/stat', () => `cpu  ${ticks} 0 0 0 0 0 0 0 0 0\n`],
    ['/proc/pressure/cpu', () => 'some avg10=42.70 avg60=40.00 avg300=20.00 total=0\n'],
    [
      '/proc/pressure/memory',
      () => 'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n'
    ],
    ['/proc/meminfo', () => 'MemTotal: 33554432 kB\nMemAvailable: 16777216 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n'],
    [
      '/proc/self/cgroup',
      () =>
        `0::/user.slice/user-1000.slice/user@1000.service/${runnerSliceName('runner-1')}/kitman-runner-runner-1.service\n`
    ]
  ])

  return {
    /** Keeps every core busy for a second with the processes of `cgroup`. */
    keepBusy: (cgroup: string) => {
      ticks += cores * 100
      usedUsec.set(cgroup, (usedUsec.get(cgroup) ?? 0) + cores * 1_000_000)
    },
    cpuReadings: () => readings,
    read: (file: string) => {
      if (file === '/proc/stat') readings += 1

      const cgroup = /^\/sys\/fs\/cgroup\/(.+)\/cpu\.stat$/u.exec(file)?.[1]

      if (cgroup === undefined) return files.get(file)?.()

      const usage = [...usedUsec]
        .filter(([used]) => used === cgroup || used.startsWith(`${cgroup}/`))
        .reduce((sum, [, usec]) => sum + usec, 0)

      return `usage_usec ${usage}\n`
    }
  }
}

const ReportedCodes = Schema.Struct({ problems: Schema.Array(Schema.Struct({ code: Schema.String })) })

type FakeContainer = {
  readonly id: string
  readonly name: string
  readonly labels: readonly string[]
  readonly cgroupParent: string
}

const flagValues = (args: readonly string[], flag: string) =>
  args.flatMap((arg, index) => (args[index - 1] === flag ? [arg] : []))

/** The cgroup systemd gives a container: a `-` in its slice's name nests that slice in its prefix's. */
const containerCgroup = ({ id, cgroupParent }: FakeContainer) => {
  const parts = cgroupParent.replace(/\.slice$/u, '').split('-')

  return [...parts.map((_, index) => `${parts.slice(0, index + 1).join('-')}.slice`), `docker-${id}.scope`].join('/')
}

/** A root Docker daemon with systemd's cgroup driver, which puts a container in system.slice unless given a parent. */
const fakeRootDocker = () => {
  const containers: FakeContainer[] = []

  const run = (args: readonly string[]) => {
    const container = {
      id: String(containers.length + 1).padStart(64, 'a'),
      name: flagValues(args, '--name')[0] ?? '',
      labels: flagValues(args, '--label'),
      cgroupParent: flagValues(args, '--cgroup-parent')[0] ?? 'system.slice'
    }

    containers.push(container)

    return container
  }

  const ps = (args: readonly string[]) => {
    const wanted = flagValues(args, '--filter').flatMap(filter =>
      filter.startsWith('label=') ? [filter.slice('label='.length)] : []
    )

    const shownId = (id: string) => (args.includes('--no-trunc') ? id : id.slice(0, 12))

    return containers
      .flatMap(({ id, name, labels }) =>
        wanted.every(label => labels.some(each => each === label || each.startsWith(`${label}=`)))
          ? [
              (flagValues(args, '--format')[0] ?? '{{.ID}}')
                .replaceAll('{{.ID}}', () => shownId(id))
                .replaceAll('{{.Names}}', () => name)
            ]
          : []
      )
      .join('\n')
  }

  const inspect = (args: readonly string[]) => {
    const format = flagValues(args, '--format')[0] ?? ''

    if (format.includes('.IPAddress')) return '172.30.0.2'

    return containers
      .flatMap(({ id, name, cgroupParent }) =>
        args.some(arg => arg === name || (arg.length >= 12 && id.startsWith(arg)))
          ? [format.replaceAll('{{.Id}}', () => id).replaceAll('{{.HostConfig.CgroupParent}}', () => cgroupParent)]
          : []
      )
      .join('\n')
  }

  const answer = (args: readonly string[]) => {
    switch (args[0]) {
      case 'run':
        return run(args).id
      case 'ps':
        return ps(args)
      case 'inspect':
        return inspect(args)
      case 'port':
        return '127.0.0.1:49153'
      default:
        return ''
    }
  }

  return {
    containers,
    run,
    answering: Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, spawner =>
      ChildProcessSpawner.make(command =>
        spawner.spawn(
          ChildProcess.isStandardCommand(command) && command.command === 'docker'
            ? ChildProcess.make('printf', ['%s\n', answer(command.args.map(String))])
            : command
        )
      )
    )
  }
}

describe('kitman runner start for a Runner with the role deploy', () => {
  const roleless = () =>
    fakeKitman(route => (route === 'POST /v1/runners/runner-1/heartbeat' ? Response.json(personalRunner) : undefined))

  const deployRunner = () =>
    fakeKitman(route =>
      route === 'POST /v1/runners/runner-1/heartbeat'
        ? Response.json({
            ...personalRunner,
            ownership: { kind: 'workspace', teamAccess: 'all' },
            role: 'deploy',
            settings: { ...defaultSettings, sandbox: 'vm' }
          })
        : undefined
    )

  it.effect('looks only for deploys, on a machine with no sandbox, Harness, KVM or herdr-core', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const kitman = deployRunner()
        const rpc = yield* fakeRunnerRpc(undefined)
        const claims: Parameters<RunnerRpcClient['claim']>[0][] = []

        const open: (typeof OpenRunnerRpc)['Service'] = () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            claim: input =>
              Effect.as(
                Effect.sync(() => claims.push(input)),
                {}
              )
          }))

        const untouched = (what: string) => Effect.die(new Error(`a deploy Runner used ${what}`))

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, open, () => Effect.succeed(false)).pipe(
            Effect.provideService(UpdateHerdrCore, () => untouched('herdr-core')),
            Effect.provideService(OpenRunnerEngine, () => untouched('the Engine'))
          )
        )

        for (let seconds = 0; seconds < 90; seconds += 1) {
          yield* settle
          yield* TestClock.adjust('1 second')
        }

        yield* Fiber.interrupt(runner)

        expect(claims.length).toBeGreaterThan(0)
        expect(claims.every(claim => claim.deployOnly === true && claim.capacitySlot === 'deploy-1')).toBe(true)
        const beats = kitman.calls.filter(call => call.route === 'POST /v1/runners/runner-1/heartbeat').slice(1)
        expect(beats.length).toBeGreaterThan(1)

        for (const beat of beats)
          expect(beat.body).toMatchObject({
            problems: [],
            capabilities: {
              harnesses: [],
              deploy: true,
              command: true,
              deployBesideSlots: true,
              unnamedDeployBesideSlots: true,
              deployUnderMemoryPressure: true,
              deployFromRelease: true,
              deploySecrets: true
            }
          })
      })
    )
  )

  it.live('takes the deploys of macOS projects on a Mac with neither srt nor a Harness', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const { platform } = process
        const setPlatform = (value: string) => Effect.sync(() => Object.defineProperty(process, 'platform', { value }))
        yield* Effect.acquireRelease(setPlatform('darwin'), () => setPlatform(platform))
        const kitman = deployRunner()

        yield* failureMessage(start(kitman.fetch, undefined, () => Effect.succeed(false)))

        expect(
          kitman.calls.filter(call => call.route === 'POST /v1/runners/runner-1/heartbeat')[1]?.body
        ).toMatchObject({
          capabilities: { harnesses: [], projectPlatforms: ['macos', 'linux'] }
        })
      })
    )
  )

  const repository = 'https://github.com/acme/platform.git'

  /** The deploy of acme/platform's tag v2, whose script writes `<home>/deployed`; `repository` clones from there. */
  const deployable = (home: string) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const seed = `${home}/seed`
      const origin = `${home}/origin.git`

      const git = (...args: string[]) =>
        spawner.string(
          ChildProcess.make('git', ['-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', ...args])
        )

      yield* makeDir(seed)
      yield* makeDir(`${seed}/.kitman`)
      yield* writeText(`${seed}/.kitman/deploy`, `#!/bin/sh\necho "$1" > "${home}/deployed"\n`, { mode: 0o755 })
      yield* writeText(
        `${seed}/kitman.config.ts`,
        "import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository({ commands: { deploy: '.kitman/deploy' } })\n"
      )
      yield* git('init', '-b', 'main', seed)
      yield* git('-C', seed, 'add', '--all')
      yield* git('-C', seed, 'commit', '-m', 'main')
      yield* git('-C', seed, 'tag', 'v2')
      yield* git('clone', '--bare', seed, origin)
      yield* writeText(`${home}/gitconfig`, `[url "${origin}"]\n\tinsteadOf = ${repository}\n`)
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.stubEnv('GIT_CONFIG_GLOBAL', `${home}/gitconfig`)),
        () => Effect.sync(() => vi.unstubAllEnvs())
      )

      return {
        ...verification('deploy', 'deploy-1'),
        resourceClass: 'exclusive',
        repoBinding: {
          id: 'repo-1',
          provider: 'github',
          host: 'github.com',
          owner: 'acme',
          name: 'platform',
          repositoryUrl: repository,
          defaultTargetBranch: 'main'
        },
        revision: 'origin/main',
        checks: [],
        deploy: { tag: 'v2', runsScript: true }
      } satisfies VerificationWorkUnit
    })

  /** Offers each of `offers`' work in turn once the one before is completed; what the Runner completed each with. */
  const outcomesOf = (
    kitman: ReturnType<typeof fakeKitman>,
    offers: readonly Effect.Effect<WorkUnit, Effect.Error<ReturnType<typeof runEffect>>, CliTestServices>[]
  ) =>
    Effect.gen(function* () {
      const rpc = yield* fakeRunnerRpc(undefined)
      const services = yield* Effect.context<CliTestServices>()
      const completions = yield* Queue.unbounded<Parameters<RunnerRpcClient['complete']>[0]>()
      const ready = yield* Queue.unbounded<WorkUnit>()

      const open: (typeof OpenRunnerRpc)['Service'] = () =>
        Effect.map(rpc.open(), client => ({
          ...client,
          holdConstraints: () => Effect.succeed({ added: [] }),
          createRunFile: () =>
            Effect.fail(new RunnerRpcError({ code: 'invalid_request', message: 'keeps no logs', status: 400 })),
          claim: () => Effect.map(Queue.take(ready), workUnit => ({ workUnit })),
          complete: completion => Effect.asVoid(Queue.offer(completions, completion))
        }))

      const runner = yield* Effect.forkChild(start(kitman.fetch, open, () => Effect.succeed(false)))

      const outcomes = yield* Effect.forEach(offers, offer =>
        Effect.gen(function* () {
          yield* Queue.offer(ready, yield* Effect.provide(offer, services))

          return (yield* Queue.take(completions)).outcome
        })
      )

      yield* Fiber.interrupt(runner)

      return outcomes
    })

  const accept = (action: 'accept' | 'revoke', target = 'production', ...allow: readonly string[]) =>
    runEffect(['runner', 'deploys', action, 'github.com/acme/platform', target, ...allow])

  it.live('runs the deploy its machine accepts on its host, though it is shared and has no sandbox', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const deploy = yield* deployable(home)
        yield* accept('accept')

        const [outcome] = yield* outcomesOf(deployRunner(), [Effect.succeed(deploy)])

        expect(outcome).toMatchObject({ evidence: { deployed: { status: 'deployed' } } })
        expect((yield* readText(`${home}/deployed`)).trim()).toBe('v2')
      })
    )
  )

  it.live('runs nothing for a target its machine did not accept, and reports the refusal', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const deploy = yield* deployable(home)
        yield* accept('accept', 'staging')

        const [outcome] = yield* outcomesOf(deployRunner(), [Effect.succeed(deploy)])

        expect(outcome).toEqual({
          status: 'failed',
          failureSummary:
            'This machine does not accept deploys of github.com/acme/platform to production. To accept them, run `kitman runner deploys accept github.com/acme/platform production` on it.'
        })
        expect(yield* exists(`${home}/deployed`)).toBe(false)
      })
    )
  )

  it.live('runs nothing for the accepted target when the work clones from another address', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const deploy = yield* deployable(home)
        yield* accept('accept')

        const elsewhere = {
          ...deploy,
          repoBinding: { ...deploy.repoBinding, repositoryUrl: `${home}/origin.git` }
        }

        const [outcome] = yield* outcomesOf(deployRunner(), [Effect.succeed(elsewhere)])

        expect(outcome).toMatchObject({
          status: 'failed',
          failureSummary: expect.stringContaining('but this one clones from another address')
        })
        expect(yield* exists(`${home}/deployed`)).toBe(false)
      })
    )
  )

  it.live('runs nothing for the accepted target with a variable or Secret its machine did not accept', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const { deploy: _script, ...work } = yield* deployable(home)
        yield* accept('accept')

        const setting = (id: string, command: Partial<CommandWork>) => ({
          ...work,
          id,
          lease: { ...work.lease, leaseId: `lease-${id}` },
          command: { run: 'deploy', args: ['v2'], ...command }
        })

        const region = { env: { KITMAN_DEPLOY_TARGET: 'production', REGION: 'eu' } }
        const token = { secrets: ['NPM_TOKEN'], secretValues: { NPM_TOKEN: 'npm-value' } }
        let ranBeforeAccepted = true

        const outcomes = yield* outcomesOf(deployRunner(), [
          Effect.succeed(setting('variable', region)),
          Effect.succeed(setting('secret', token)),
          Effect.gen(function* () {
            ranBeforeAccepted = yield* exists(`${home}/deployed`)
            yield* accept('accept', 'production', '--allow', 'REGION')

            return setting('accepted', region)
          })
        ])

        const refusedWithout = (name: string) => ({
          status: 'failed',
          failureSummary: expect.stringContaining(
            `not with ${name} set. To accept that too, run \`kitman runner deploys accept github.com/acme/platform production --allow ${name}\` on it.`
          )
        })

        expect(outcomes).toMatchObject([
          refusedWithout('REGION'),
          refusedWithout('NPM_TOKEN'),
          { evidence: { commanded: { status: 'exited', exitCode: 0 } } }
        ])
        expect(ranBeforeAccepted).toBe(false)
        expect((yield* readText(`${home}/deployed`)).trim()).toBe('v2')
      })
    )
  )

  it.live('says when it starts that Docker makes its user root, wherever its credential was written', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const rootDocker = Effect.provideService(RootDockerSocket, Effect.succeed('/var/run/docker.sock'))
        const warning = 'can reach the Docker socket /var/run/docker.sock, so it is root on this machine'

        yield* failureMessage(start(fakeKitman().fetch)).pipe(rootDocker)
        expect(yield* loggedErrors).not.toContain(warning)

        yield* failureMessage(start(deployRunner().fetch)).pipe(rootDocker)
        expect(yield* loggedErrors).toContain(warning)
      })
    )
  )

  it.live('refuses an agent Step and a check, also once Kitman no longer says it only deploys', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const agentWork = Effect.succeed(agentStep)
        const refused = { status: 'failed', failureSummary: expect.stringContaining('refused an agent Step') }

        expect(
          yield* outcomesOf(deployRunner(), [agentWork, Effect.succeed(verification('check', 'deploy-1'))])
        ).toMatchObject([
          { ...refused, harnessStarted: false },
          { status: 'failed', failureSummary: expect.stringContaining('a check or command that is no deploy') }
        ])

        expect(yield* outcomesOf(roleless(), [agentWork])).toMatchObject([refused])
        expect(yield* exists(`${home}/deployed`)).toBe(false)
      })
    )
  )

  it.live('asks its machine before each deploy, so accepting and revoking need no restart', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const deploy = yield* deployable(home)
        const next = (id: string) => ({ ...deploy, id, lease: { ...deploy.lease, leaseId: `lease-${id}` } })

        const outcomes = yield* outcomesOf(deployRunner(), [
          Effect.succeed(next('one')),
          Effect.as(accept('accept'), next('two')),
          Effect.as(accept('revoke'), next('three'))
        ])

        expect(outcomes).toMatchObject([
          { status: 'failed' },
          { evidence: { deployed: { status: 'deployed' } } },
          { status: 'failed' }
        ])
      })
    )
  )

  it.live('reports the deploys its machine accepts, and no sandbox', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        yield* accept('accept')
        const kitman = deployRunner()

        yield* failureMessage(start(kitman.fetch))

        expect(
          kitman.calls.filter(call => call.route === 'POST /v1/runners/runner-1/heartbeat')[1]?.body
        ).toMatchObject({
          capabilities: {
            acceptedDeploys: [{ host: 'github.com', path: 'acme/platform', target: 'production' }],
            sandboxBackends: []
          }
        })
      })
    )
  )
})

describe('kitman runner start under host memory pressure', () => {
  it.effect('claims a waiting deploy to a target that names it, and nothing else until memory recovers', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const kitman = fakeKitman()
        const rpc = yield* fakeRunnerRpc(undefined)
        const waiting = new Set(['deploy-1', 'unnamed-deploy-1', 'io-1', 'compute-1'])
        const claimed: string[] = []
        let availableGib = 2

        const open: (typeof OpenRunnerRpc)['Service'] = () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            claim: ({ capacitySlot }) =>
              Effect.suspend(() => {
                if (waiting.delete(capacitySlot)) claimed.push(capacitySlot)

                return Effect.never
              })
          }))

        const pressured = () => ({
          ...idleHost(),
          memory: { ...idleHost().memory, availableBytes: availableGib * 1024 ** 3 }
        })

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, open).pipe(Effect.provideService(RunnerHostPressureReader, pressured))
        )

        const advance = (seconds: number, until: () => boolean = () => false) =>
          Effect.gen(function* () {
            for (let second = 0; second < seconds && !until(); second += 1) {
              yield* settle
              yield* TestClock.adjust('1 second')
            }
          })

        yield* advance(60, () => claimed.length > 0)
        yield* advance(30)

        const underPressure = [...claimed]
        const beats = kitman.calls.filter(call => call.route === replicaHeartbeatRoute)

        availableGib = 40
        yield* advance(90, () => waiting.size === 0)
        yield* Fiber.interrupt(runner)

        expect(underPressure).toEqual(['deploy-1'])
        // Kitman holds everything else back from a replica that says so.
        expect(beats.at(-1)?.body).toMatchObject({ healthStatus: 'degraded', drainState: 'draining' })
        expect(claimed.toSorted()).toEqual(['compute-1', 'deploy-1', 'io-1', 'unnamed-deploy-1'])
      })
    )
  )
})

describe('kitman runner start under host CPU pressure', () => {
  it.effect('claims resolveRevisions Steps beside its slots while other processes contend for the host CPU', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const kitman = fakeKitman()
        const rpc = yield* fakeRunnerRpc(undefined)
        const claims: Parameters<RunnerRpcClient['claim']>[0][] = []

        const open: (typeof OpenRunnerRpc)['Service'] = () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            claim: input =>
              Effect.andThen(
                Effect.sync(() => claims.push(input)),
                Effect.never
              )
          }))

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, open).pipe(Effect.provideService(RunnerHostPressureReader, cpuContendedByOthers()))
        )

        const resolving = () => claims.filter(claim => claim.resolveOnly === true)

        for (let seconds = 0; seconds < 60 && (claims.length < 5 || resolving().length === 0); seconds += 1) {
          yield* settle
          yield* TestClock.adjust('1 second')
        }

        yield* Fiber.interrupt(runner)

        expect(resolving()).toMatchObject([{ capacitySlot: 'resolve-1' }])
        expect(claims.flatMap(claim => (claim.resolveOnly === true ? [] : [claim.capacitySlot])).toSorted()).toEqual([
          'compute-1',
          'deploy-1',
          'io-1',
          'unnamed-deploy-1'
        ])
      })
    )
  )

  it.effect('still claims a new agent Step while other processes contend for the host CPU', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const kitman = fakeKitman()
        const rpc = yield* fakeRunnerRpc(undefined)
        let claim: Parameters<RunnerRpcClient['claim']>[0] | undefined

        const open: (typeof OpenRunnerRpc)['Service'] = () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            claim: input =>
              Effect.andThen(
                Effect.sync(() => {
                  if (input.pool === 'io' && input.resolveOnly !== true) claim ??= input
                }),
                Effect.never
              )
          }))

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, open).pipe(Effect.provideService(RunnerHostPressureReader, cpuContendedByOthers()))
        )

        // The replica's heartbeats after the one it starts with, which reports it healthy before it reads the host.
        const replicaHeartbeats = () =>
          kitman.calls.filter(call => call.route === replicaHeartbeatRoute && call.body).slice(1)

        const reportsContention = () =>
          kitman.calls.some(
            call =>
              call.route === 'POST /v1/runners/runner-1/heartbeat' &&
              JSON.stringify(call.body).includes('"code":"host_overloaded"')
          )

        for (
          let seconds = 0;
          seconds < 60 && (claim === undefined || replicaHeartbeats().length === 0 || !reportsContention());
          seconds += 1
        ) {
          yield* settle
          yield* TestClock.adjust('1 second')
        }

        yield* Fiber.interrupt(runner)

        expect(claim).toBeDefined()
        expect(claim?.heldOnly).toBeUndefined()

        // Kitman offers a degraded or draining replica no Verification: a contended CPU leaves it healthy and accepting.
        expect(replicaHeartbeats()[0]?.body).toMatchObject({ healthStatus: 'healthy', drainState: 'accepting' })
        expect(kitman.calls.filter(call => call.route === 'POST /v1/runners/runner-1/heartbeat')).toContainEqual(
          expect.objectContaining({
            body: expect.objectContaining({
              problems: expect.arrayContaining([
                expect.objectContaining({
                  code: 'host_overloaded',
                  reading: 'other processes use 100% of the host CPU, CPU PSI some=60.0%'
                })
              ])
            })
          })
        )
      })
    )
  )

  it.effect('holds back checks for CPU other processes use, not for one Docker-backed check at full CPU', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const host = contendedHost()
        const docker = fakeRootDocker()

        yield* writeText(`${home}/cgroup`, host.read('/proc/self/cgroup') ?? '')
        yield* storeRunnerCredential
        const kitman = fakeKitman()
        const rpc = yield* fakeRunnerRpc(undefined)
        const placed = yield* Deferred.make<RunnerContainers>()

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, rpc.open).pipe(
            Effect.provideService(RunnerHostPressureReader, runnerId =>
              readHostPressureSample({ platform: 'linux', read: host.read, runnerId })
            ),
            Effect.provideService(RunnerProcCgroupFile, `${home}/cgroup`),
            Effect.provideService(RunnerMachine, Effect.succeed(scopedMachine())),
            Effect.provideService(RunnerDockerDaemon, {
              kind: 'daemon',
              daemon: { cgroupDriver: 'systemd', cgroupVersion: '2', rootless: false, name: hostname() },
              socket: '/run/docker.sock',
              socketOwner: 0
            }),
            Effect.provideService(RunnerStepContainers, placement =>
              Effect.as(Deferred.succeed(placed, placement), {
                environment: () => Effect.succeed({}),
                checkEnvironment: () => Effect.succeed({}),
                remove: () => Effect.succeed(true)
              })
            ),
            docker.answering
          )
        )

        const { cgroupParent } = yield* Deferred.await(placed)

        const check = yield* dockerCheckDaemon({
          runnerId: 'runner-1',
          replicaId: 'replica-1',
          image: 'docker:dind-rootless',
          registryImage: 'registry:3',
          cgroupParent
        })({ id: 'check-1', network: 'open' }).pipe(docker.answering)

        const checkContainer = docker.containers.find(({ name }) => name === check.container)
        const othersContainer = docker.run(['run', '--name', 'someone-elses'])

        const heartbeatProblems = () =>
          kitman.calls.flatMap(({ route, body }) =>
            route === 'POST /v1/runners/runner-1/heartbeat'
              ? Option.toArray(Schema.decodeUnknownOption(ReportedCodes)(body)).map(({ problems }) =>
                  problems.map(({ code }) => code)
                )
              : []
          )

        const holdsBackChecksFor = (container: FakeContainer) =>
          Effect.gen(function* () {
            const readingsBefore = host.cpuReadings()
            let heartbeatsBefore: number | undefined

            for (let seconds = 0; seconds < 600; seconds += 1) {
              yield* settle
              const heartbeats = heartbeatProblems()

              // The first interval between readings may hold CPU time from before; the next ones are all `container`'s.
              if (host.cpuReadings() >= readingsBefore + 3) heartbeatsBefore ??= heartbeats.length

              // The first heartbeat after them may have been under way already.
              if (heartbeatsBefore !== undefined && heartbeats.length >= heartbeatsBefore + 2)
                return heartbeats.at(-1)?.includes('host_overloaded')

              host.keepBusy(containerCgroup(container))
              yield* TestClock.adjust('1 second')
            }

            return 'no heartbeat after its readings'
          })

        const heldBack = {
          forItsOwnCheck: checkContainer === undefined ? 'no container' : yield* holdsBackChecksFor(checkContainer),
          forOtherProcesses: yield* holdsBackChecksFor(othersContainer)
        }

        yield* Fiber.interrupt(runner)

        expect(heldBack).toEqual({ forItsOwnCheck: false, forOtherProcesses: true })
      })
    )
  )
})

describe('kitman runner start without HOME', () => {
  it.live('starts with KITMAN_HOME and XDG_CONFIG_HOME alone', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const rpc = yield* fakeRunnerRpc(undefined)
        const opened = yield* Deferred.make<void>()

        const runner = yield* Effect.forkChild(
          start(fakeKitman().fetch, () => Effect.andThen(Deferred.succeed(opened, undefined), rpc.open())).pipe(
            onCore(makeFakeHerdrCore()),
            Effect.provideService(ServiceManager, fakeServiceManager('linux').manager),
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnvRecord({ XDG_CONFIG_HOME: home, KITMAN_HOME: `${home}/.kitman` })
            )
          )
        )

        yield* Effect.raceFirst(Deferred.await(opened), Fiber.join(runner)).pipe(Effect.timeout('20 seconds'))
        yield* Fiber.interrupt(runner)
        expect(yield* Deferred.isDone(opened)).toBe(true)
      })
    )
  )
})

describe.skipIf(!unixSocketsAllowed)('kitman runner start with an installed Engine', () => {
  it.live('measures the Environments of its installed Engine, whoever made them, and sends Kitman each size', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const engine = `${home}/.kitman/runner/data/engines/runner-1`
        yield* storeRunnerCredential
        yield* makeDir(`${home}/.config/systemd/user`, { recursive: true })
        yield* makeDir(engine, { recursive: true })
        yield* writeText(
          `${home}/.config/systemd/user/kitman-engine-runner-1.service`,
          `[Service]\nWorkingDirectory=${engine}\n`
        )

        const machine = {
          name: 'env-1',
          state: 'running',
          labels: {
            'kitman.runner': 'runner-1',
            'kitman.kind': 'agent',
            'kitman.run': 'run-1',
            'kitman.work-unit': 'unit-1'
          }
        }

        let machines = [machine]

        yield* Effect.acquireRelease(
          Effect.sync(() =>
            createServer(({ url = '' }, response) => {
              response.setHeader('content-type', 'application/json')
              response.end(
                encodeJsonStringSync(
                  url.endsWith('/metrics')
                    ? { state: 'running', cpuMillis: 40, memoryMb: 321 }
                    : url.endsWith('/machines')
                      ? { machines }
                      : machine
                )
              )
            }).listen(`${engine}/engine.sock`)
          ),
          server => Effect.sync(() => server.close())
        )

        const rpc = yield* fakeRunnerRpc(undefined)
        const taken = yield* Deferred.make<Parameters<RunnerRpcClient['reportSizes']>[0]>()

        const taking = () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            reportSizes: (input: Parameters<RunnerRpcClient['reportSizes']>[0]) =>
              Effect.asVoid(Deferred.succeed(taken, input))
          }))

        const runner = yield* Effect.forkChild(
          start(fakeKitman().fetch, taking).pipe(
            onCore(makeFakeHerdrCore()),
            Effect.provideService(ServiceManager, fakeServiceManager('linux').manager)
          )
        )

        const kept = readText(`${home}/.kitman/runner/data/sizes/runner-1.json`).pipe(Effect.orElseSucceed(() => ''))

        const sizes = yield* kept.pipe(
          Effect.repeat({
            until: text => text.includes('"peakMemoryMib":321'),
            schedule: Schedule.spaced('100 millis'),
            times: 400
          })
        )

        machines = []

        const sent = yield* Effect.raceFirst(Deferred.await(taken), Fiber.join(runner)).pipe(
          Effect.timeout('20 seconds')
        )

        yield* Fiber.interrupt(runner)

        expect(sizes).toContain('"environment":"env-1"')
        expect(sizes).toContain('"peakMemoryMib":321')
        expect(sent).toMatchObject({
          sizes: [{ environment: 'env-1', workUnitId: 'unit-1', work: { kind: 'agent' }, peakMemoryMib: 321 }]
        })
      })
    )
  )
})

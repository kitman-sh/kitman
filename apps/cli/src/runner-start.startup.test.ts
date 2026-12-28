import { describe, expect, it, vi } from '@effect/vitest'
import { encodeJsonStringSync } from '@kitman/core/json'
import { type RunnerRpcClient } from '@kitman/live/rpc/runner-client'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Schema from 'effect/Schema'
import * as TestClock from 'effect/testing/TestClock'
import { readAuthStore, writeAuthStore } from './auth'
import { ContainerMarkers, OpenRunnerRpc, RunningKitmanVersion, runEffect, SandboxHostProbe } from './commands'
import { RunnerRpcError, UpdateAvailable } from '@kitman/live/rpc/runner'
import { CliError } from './errors'
import { ServiceManager } from './init'
import { generateAgentKeyPair } from './mcp-auth'
import {
  apiUrl,
  type Call,
  fakeKitman,
  personalRunner,
  prependToPath,
  setPath,
  srtHost,
  storeRunnerCredential,
  withSettings,
  createRunnerStartWork,
  fakeRunnerRpc,
  heartbeatProblems
} from './runner-start.test-support'
import {
  cliTest,
  failureMessage,
  fakeServiceManager,
  loggedErrors,
  makeDir,
  readText,
  runnerRelease,
  withFetch,
  withUnreadable,
  writeText
} from './test-support'

const ownerSession = writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'owner-token' } } })

const protocolRefused = new RunnerRpcError({
  code: 'client_protocol_outdated',
  message: 'Install the Kitman that speaks protocol 6.',
  status: 426
})

const ReportedVersion = Schema.Struct({ version: Schema.String })

const { work, start, settle, runAdvancing } = createRunnerStartWork()

const importKey = crypto.subtle.importKey.bind(crypto.subtle)

const sign = crypto.subtle.sign.bind(crypto.subtle)

vi.spyOn(crypto.subtle, 'importKey').mockImplementation((...args: Parameters<typeof importKey>) =>
  work.during(importKey(...args))
)

vi.spyOn(crypto.subtle, 'sign').mockImplementation((...args) => work.during(sign(...args)))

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

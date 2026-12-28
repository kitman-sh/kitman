import { describe, expect, it, vi } from '@effect/vitest'
// The CLI loads it on first use, which would run while the test clock moves.
import { hostname } from 'node:os'
import { dockerStepContainers, runnerSliceName } from '@kitman/agent-runtime'
import {
  HerdrCore,
  HerdrCoreIncompatible,
  HerdrCoreMissing,
  type HerdrCoreValue
} from '@kitman/agent-runtime/herdr-core-connection'
import { makeFakeHerdrCore } from '@kitman/agent-runtime/herdr-core-connection.test-support'
import { type RunnerPriority } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as PlatformError from 'effect/PlatformError'
import * as Schema from 'effect/Schema'
import * as TestClock from 'effect/testing/TestClock'
import { readAuthStore, writeAuthStore } from './auth'
import {
  OpenRunnerRpc,
  RunnerDockerDaemon,
  RunnerProcCgroupFile,
  RunnerMachine,
  type RunnerMachineValue,
  RunnerStepContainers,
  runEffect,
  SandboxHostProbe
} from './commands'
import { CliError } from './errors'
import { ServiceManager } from './init'
import { generateAgentKeyPair } from './mcp-auth'
import {
  apiUrl,
  type Call,
  type defaultSettings,
  fakeKitman,
  prependToPath,
  setPath,
  srtHost,
  storeRunnerCredential,
  stubCommands,
  withSettings,
  createRunnerStartWork,
  replicaCapacities,
  scopedMachine,
  onCore,
  type FakeCore,
  asShared,
  agentStep,
  fakeRunnerRpc
} from './runner-start.test-support'
import {
  cliTest,
  failureMessage,
  fakeServiceManager,
  loggedErrors,
  makeDir,
  plainMachine,
  readText,
  unconnectable,
  withFetch,
  writeText
} from './test-support'

const onConnection = <A, E>(
  core: FakeCore,
  use: (connection: Effect.Success<HerdrCoreValue['connect']>) => Effect.Effect<A, E>
) =>
  Effect.gen(function* () {
    return yield* use(yield* (yield* HerdrCore).connect)
  }).pipe(Effect.scoped, Effect.provide(core.layer))

const terminalsOf = (core: FakeCore) => onConnection(core, connection => connection.list({ all: true }))

const AppliedConcurrency = Schema.Struct({ appliedSettings: Schema.Struct({ ioConcurrency: Schema.Finite }) })

const AppliedPriority = Schema.Struct({
  appliedSettings: Schema.Struct({
    priority: Schema.optionalKey(Schema.String),
    priorityNotApplied: Schema.optionalKey(Schema.String)
  })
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

const { work, start, settle } = createRunnerStartWork()

const importKey = crypto.subtle.importKey.bind(crypto.subtle)

const sign = crypto.subtle.sign.bind(crypto.subtle)

vi.spyOn(crypto.subtle, 'importKey').mockImplementation((...args: Parameters<typeof importKey>) =>
  work.during(importKey(...args))
)

vi.spyOn(crypto.subtle, 'sign').mockImplementation((...args) => work.during(sign(...args)))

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
        readonly probe?: (command: string, args: readonly string[]) => Effect.Effect<boolean>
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

import { describe, expect, it, vi } from '@effect/vitest'
// The CLI loads it on first use, which would run while the test clock moves.
import { dockerStepContainers } from '@kitman/agent-runtime'
import { processAlive, startDetachedGrandchild, stopProcess } from '@kitman/agent-runtime/detached-process.test-support'
import {
  HerdrCore,
  HerdrCoreIncompatible,
  HerdrCoreMissing,
  type HerdrCoreValue
} from '@kitman/agent-runtime/herdr-core-connection'
import { makeFakeHerdrCore } from '@kitman/agent-runtime/herdr-core-connection.test-support'
import { fakeSshAgent, noKeys, oneKey } from '@kitman/agent-runtime/ssh-agent.test-support'
import { unixSocketsAllowed } from '@kitman/agent-runtime/unix-sockets.test-support'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Fiber from 'effect/Fiber'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as TestClock from 'effect/testing/TestClock'
import { readAuthStore, writeAuthStore } from './auth'
import {
  OpenRunnerRpc,
  RunnerDockerDaemon,
  RunnerMachine,
  type RunnerMachineValue,
  RunnerStepContainers,
  runEffect,
  SandboxHostProbe
} from './commands'
import { CliError } from './errors'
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
  onCore,
  replicaCapacities,
  type FakeCore,
  asShared,
  agentStep,
  fakeRunnerRpc
} from './runner-start.test-support'
import {
  cliTest,
  failureMessage,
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

  const SshAgentReport = Schema.Struct({
    problems: Schema.Array(Schema.Struct({ code: Schema.String })),
    capabilities: Schema.Struct({ sshAgent: Schema.String })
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

  it.live('asks the Docker of the machine running the tests nothing until it takes work', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const machineBin = `${home}/machine-bin`
        yield* makeDir(machineBin)
        yield* writeText(`${machineBin}/docker`, `#!/bin/sh\necho "docker $*" >> "${home}/docker.log"\nexit 1\n`, {
          mode: 0o755
        })

        yield* Effect.acquireRelease(
          Effect.sync(() => prependToPath(machineBin)),
          previous => Effect.sync(() => setPath(previous))
        )

        yield* stubCommands(home)
        yield* storeRunnerCredential

        const rpc = yield* fakeRunnerRpc(undefined)
        const runner = yield* Effect.forkChild(start(fakeKitman().fetch, rpc.open).pipe(onCore(makeFakeHerdrCore())))
        yield* rpc.claimed
        yield* Fiber.interrupt(runner)

        expect(yield* readText(`${home}/docker.log`).pipe(Effect.orElseSucceed(() => ''))).toBe('')
      })
    )
  )

  const sshAgentReports = (calls: readonly Call[]) =>
    calls.flatMap(({ route, body }) =>
      route === 'POST /v1/runners/runner-1/heartbeat' && Schema.is(SshAgentReport)(body)
        ? [
            {
              sshAgent: body.capabilities.sshAgent,
              problems: body.problems.filter(({ code }) => code === 'ssh_agent_unusable').length
            }
          ]
        : []
    )

  describe.skipIf(!unixSocketsAllowed)('with an SSH agent that listens', () => {
    it.effect('reports ssh_agent_unusable while its agent holds no keys, and closes it once a key is loaded', () =>
      Effect.gen(function* () {
        const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
        const socket = `${directory}/agent.sock`
        let answer = noKeys
        yield* fakeSshAgent(socket, connection => void connection.write(answer))

        yield* cliTest(
          home =>
            Effect.gen(function* () {
              yield* stubCommands(home)
              yield* storeRunnerCredential
              const rpc = yield* fakeRunnerRpc(undefined)
              const kitman = fakeKitman()
              const runner = yield* Effect.forkChild(start(kitman.fetch, rpc.open).pipe(onCore(makeFakeHerdrCore())))
              const reports = () => sshAgentReports(kitman.calls)

              while (reports().length === 0 && runner.pollUnsafe() === undefined) yield* settle

              expect(reports()[0]).toEqual({ sshAgent: 'empty', problems: 1 })

              answer = oneKey

              for (let second = 0; second < 240 && reports().at(-1)?.sshAgent !== 'ready'; second += 1) {
                yield* settle
                yield* TestClock.adjust('1 second')
              }

              yield* Fiber.interrupt(runner)

              expect(reports().at(-1)).toEqual({ sshAgent: 'ready', problems: 0 })
            }),
          { SSH_AUTH_SOCK: socket }
        )
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  })

  for (const { agent, env, sshAgent, problems } of [
    {
      agent: 'names a socket nothing answers on',
      env: { SSH_AUTH_SOCK: '/nowhere/agent.sock' },
      sshAgent: 'unreachable',
      problems: 1
    },
    { agent: 'is not set', env: {}, sshAgent: 'not_set', problems: 0 }
  ])
    it.live(`reports ${problems === 0 ? 'no ' : ''}ssh_agent_unusable when SSH_AUTH_SOCK ${agent}`, () =>
      cliTest(
        () =>
          Effect.gen(function* () {
            yield* storeRunnerCredential
            const kitman = fakeKitman()
            yield* failureMessage(start(kitman.fetch).pipe(onCore(makeFakeHerdrCore())))

            expect(sshAgentReports(kitman.calls).at(-1)).toEqual({ sshAgent, problems })
          }),
        env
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

  it.live("leaves a process that another test's Runner of the same id started on this machine", () =>
    cliTest(() =>
      Effect.gen(function* () {
        // Names no attempt: tests of the Agent Backend stop what theirs left, in the real process table.
        const pid = yield* startDetachedGrandchild({ KITMAN_STEP_RUNNER: 'runner-1' })
        yield* Effect.addFinalizer(() => Effect.sync(() => stopProcess(pid)))
        yield* storeRunnerCredential

        const problem = yield* failureMessage(start(fakeKitman().fetch).pipe(onCore(makeFakeHerdrCore())))

        expect(problem).toContain('open the Runner RPC')
        expect(processAlive(pid)).toBe(true)
      })
    )
  )

  it.live('stops the processes its own Runner id left on the machine at startup', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const left = new Map([
          [101, 'runner-1'],
          [102, 'runner-2']
        ])

        const machine: RunnerMachineValue = {
          ...plainMachine,
          processTable: {
            ...plainMachine.processTable,
            marked: ({ value }) =>
              Effect.sync(() => [...left].flatMap(([pid, id]) => (id === value ? [{ pid, command: 'sleep' }] : []))),
            signal: pid => Effect.sync(() => void left.delete(pid)),
            alive: pid => Effect.sync(() => left.has(pid))
          }
        }

        yield* storeRunnerCredential

        yield* failureMessage(
          start(fakeKitman().fetch).pipe(
            onCore(makeFakeHerdrCore()),
            Effect.provideService(RunnerMachine, Effect.succeed(machine))
          )
        )

        expect([...left.values()]).toEqual(['runner-2'])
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
